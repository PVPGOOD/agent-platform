import { chatAgent, memoryAgent, type AgentDefinition } from "@agent-platform/domains";
import type { ModelRouter } from "@agent-platform/models";
import type { PlatformStore, ArchivedMessage } from "@agent-platform/store";
import { AgentRunner } from "../agents/runner.js";
import { formatLocalTime } from "../agents/context.js";
import {
  compactConversationIfNeeded,
  compactConversationNow,
  resolveContextBudget,
  type ManualCompactResult,
} from "../agents/compactor.js";
import { compactTaintedResearchTurns } from "../agents/research-compactor.js";
import type { MemoryBatchScheduler } from "./memory-scheduler.js";
interface CompactionDeps {
  store: PlatformStore;
  router: () => ModelRouter;
  runner: AgentRunner;
  signal: AbortSignal;
  agent: () => AgentDefinition;
  configure: (agent: AgentDefinition) => AgentDefinition;
  memoryScheduler: MemoryBatchScheduler;
  track: (job: Promise<void>) => void;
  onCompacted?: (info: {
    conversationKey: string;
    manual: boolean;
    compactedMessages?: number | undefined;
    summaries?: number | undefined;
  }) => void;
}

const SWITCH_COMPACT_ACTIVE_WINDOW_MS = 24 * 60 * 60 * 1000;
const SWITCH_COMPACT_MAX_CONVERSATIONS = 5;
const SWITCH_COMPACT_MIN_MESSAGES = 4;
const SWITCH_COMPACT_MIN_TOKENS = 2_000;
const SWITCH_COMPACT_KEEP_RECENT = 2;
export const SWITCH_COMPACT_DEBOUNCE_MS = 10_000;

/** Serialize explicit and automatic compaction per conversation. */
export class CompactionScheduler {
  private readonly compactJobs = new Map<string, Promise<void>>();
  private pendingSwitchCompact: {
    fromModelId: string;
    toModelId: string;
    previousRouter: ModelRouter;
    timer: ReturnType<typeof setTimeout>;
  } | null = null;
  constructor(private readonly deps: CompactionDeps) {
    this.deps.signal.addEventListener("abort", () => this.clearPendingSwitchCompact(), {
      once: true,
    });
  }
  private clearPendingSwitchCompact(): void {
    if (!this.pendingSwitchCompact) return;
    clearTimeout(this.pendingSwitchCompact.timer);
    this.pendingSwitchCompact = null;
  }
  private contextBudgetTokens(): number {
    const configured = this.deps.agent();
    const primary = this.deps.router().options(configured.purpose, configured.id)[0]?.model;
    return resolveContextBudget(primary?.contextWindow, configured.budget.maxContextTokens);
  }

  window(archived: ArchivedMessage) {
    const contextBudget = this.contextBudgetTokens();
    const historyTokenBudget = Math.max(8_000, Math.floor(contextBudget * 0.8));
    const compactedThroughId = this.deps.store.memory.compactedThrough(archived.conversationKey);
    const compactedThroughMsg = compactedThroughId
      ? this.deps.store.archive.messageById(archived.conversationKey, compactedThroughId)
      : undefined;
    const recent = this.deps.store.archive.historyThrough(
      archived.id,
      archived.conversationKey,
      compactedThroughId,
      historyTokenBudget,
    );
    const uncompacted = this.deps.store.archive.uncompactedStats(
      archived.conversationKey,
      compactedThroughId,
      archived.id,
    );

    return {
      contextBudget,
      compactedThroughId,
      compactedThroughMsg,
      recent,
      uncompacted,
    };
  }

  schedule(archived: ArchivedMessage): void {
    const signal = this.deps.signal;
    if (signal.aborted) return;
    const hasMemoryModel = this.deps.router().options("memory", memoryAgent.id).length > 0;
    const key = archived.conversationKey;
    const hasTaintedTurns = this.deps.store.research.listTaintedTurns(key, true).length > 0;
    if (!hasMemoryModel && !hasTaintedTurns) return;
    const budget = this.contextBudgetTokens();
    const measuredTokens = this.deps.store.executions.conversationUsage(
      key,
      chatAgent.id,
    )?.contextTokens;
    const job = (this.compactJobs.get(key) ?? Promise.resolve())
      .then(async () => {
        if (signal.aborted) return;
        const agent = hasMemoryModel ? this.deps.configure(memoryAgent) : null;
        const taintSignal = AbortSignal.any([signal, AbortSignal.timeout(25_000)]);
        const tainted = await compactTaintedResearchTurns(
          this.deps.store,
          this.deps.runner,
          agent,
          archived,
          taintSignal,
          false,
        );
        if (tainted.compactedTurns > 0) {
          this.deps.store.settings.audit("memory.research_turn_compacted", {
            messageId: archived.id,
            compactedTurns: tainted.compactedTurns,
          });
        }
        if (
          agent &&
          (await compactConversationIfNeeded(
            this.deps.store,
            this.deps.runner,
            agent,
            archived,
            signal,
            budget,
            measuredTokens,
            () => this.deps.memoryScheduler.flushPending(key),
          ))
        ) {
          this.deps.store.settings.audit("memory.compacted", { messageId: archived.id });
          this.deps.onCompacted?.({ conversationKey: key, manual: false });
        }
      })
      .catch(() => {
        if (!signal.aborted)
          this.deps.store.settings.audit("memory.compact_failed", { messageId: archived.id });
      })
      .finally(() => {
        if (this.compactJobs.get(key) === job) this.compactJobs.delete(key);
      });
    this.compactJobs.set(key, job);
    this.deps.track(job);
  }
  isCompacting(conversationKey: string): boolean {
    return this.compactJobs.has(conversationKey);
  }
  compactForModelSwitch(
    previousRouter: ModelRouter,
    meta: { fromModelId: string; toModelId: string; debounceMs?: number | undefined },
  ): void {
    const signal = this.deps.signal;
    if (signal.aborted) return;
    const debounceMs = meta.debounceMs ?? SWITCH_COMPACT_DEBOUNCE_MS;
    const pending = this.pendingSwitchCompact;
    // Keep the original warm-cache model when switching A -> B -> C rapidly;
    // cancel entirely if the user switches back A -> B -> A within the window.
    const effectiveFromModelId = pending ? pending.fromModelId : meta.fromModelId;
    const effectiveRouter = pending ? pending.previousRouter : previousRouter;
    this.clearPendingSwitchCompact();
    if (effectiveFromModelId === meta.toModelId) return;
    const oldTarget = effectiveRouter.options("synth", chatAgent.id)[0];
    if (!oldTarget || oldTarget.provider.simulated) return;

    const run = () => {
      this.pendingSwitchCompact = null;
      if (signal.aborted) return;
      const cutoffMs = Date.now() - SWITCH_COMPACT_ACTIVE_WINDOW_MS;
      const candidates: { conversationKey: string; messageId: string }[] = [];
      for (const conv of this.deps.store.archive
        .conversations()
        .slice(0, SWITCH_COMPACT_MAX_CONVERSATIONS)) {
        const messages = this.deps.store.archive.messages(conv.id);
        const latest = messages.at(-1);
        if (!latest) continue;
        const sentMs = Date.parse(latest.message.sentAt);
        if (Number.isFinite(sentMs) && sentMs < cutoffMs) continue;
        const cursor = this.deps.store.memory.compactedThrough(conv.id);
        const stats = this.deps.store.archive.uncompactedStats(conv.id, cursor, latest.id);
        const hasTaintedTurns = this.deps.store.research.listTaintedTurns(conv.id, true).length > 0;
        if (
          !hasTaintedTurns &&
          stats.count < SWITCH_COMPACT_MIN_MESSAGES &&
          stats.estimatedTokens < SWITCH_COMPACT_MIN_TOKENS
        ) {
          continue;
        }
        candidates.push({ conversationKey: conv.id, messageId: latest.id });
      }
      if (!candidates.length) return;
      this.deps.store.settings.audit("model.switch.compact_scheduled", {
        fromModelId: effectiveFromModelId,
        toModelId: meta.toModelId,
        conversations: candidates.length,
      });
      const job = (async () => {
        for (const candidate of candidates) {
          if (signal.aborted) break;
          try {
            const outcome = await this.compactConversation(
              candidate.conversationKey,
              candidate.messageId,
              signal,
              {
                keepRecent: SWITCH_COMPACT_KEEP_RECENT,
                router: effectiveRouter,
                useMainModel: true,
              },
            );
            this.deps.store.settings.audit("model.switch.compact_done", {
              conversationKey: candidate.conversationKey,
              fromModelId: effectiveFromModelId,
              toModelId: meta.toModelId,
              compacted: outcome.compacted,
              compactedMessages: outcome.compactedMessages,
              compactedResearchTurns: outcome.compactedResearchTurns ?? 0,
              remainingMessages: outcome.remainingMessages,
            });
          } catch {
            if (!signal.aborted) {
              this.deps.store.settings.audit("model.switch.compact_failed", {
                conversationKey: candidate.conversationKey,
                fromModelId: effectiveFromModelId,
                toModelId: meta.toModelId,
              });
            }
          }
        }
      })();
      this.deps.track(job);
    };

    if (debounceMs <= 0) {
      run();
      return;
    }
    const timer = setTimeout(run, debounceMs);
    timer.unref?.();
    this.pendingSwitchCompact = {
      fromModelId: effectiveFromModelId,
      toModelId: meta.toModelId,
      previousRouter: effectiveRouter,
      timer,
    };
  }
  async compactConversation(
    conversationKey: string,
    currentMessageId: string,
    signal: AbortSignal,
    options?: {
      keepRecent?: number | undefined;
      mode?: "all" | "research_only" | undefined;
      router?: ModelRouter | undefined;
      useMainModel?: boolean | undefined;
    },
  ): Promise<ManualCompactResult> {
    const archived = this.deps.store.archive.messageById(conversationKey, currentMessageId);
    if (!archived) {
      return {
        compacted: false,
        reason: "找不到当前会话消息",
        compactedMessages: 0,
        compactedResearchTurns: 0,
        remainingMessages: 0,
        compactedThroughAt: null,
        summaries: [],
      };
    }
    const mode = options?.mode ?? "all";
    const router = options?.router ?? this.deps.router();
    const runner = options?.router
      ? new AgentRunner(
          () => options.router!,
          (event) => this.deps.store.usage.record(event),
        )
      : this.deps.runner;
    const hasMemoryModel = router.options("memory", memoryAgent.id).length > 0;
    const hasMainModel = router.options("synth", chatAgent.id).length > 0;
    if (mode === "all" && !hasMemoryModel && !hasMainModel) {
      const compactedId = this.deps.store.memory.compactedThrough(conversationKey);
      const compactedMsg = compactedId
        ? this.deps.store.archive.messageById(conversationKey, compactedId)
        : undefined;
      const stats = this.deps.store.archive.uncompactedStats(
        conversationKey,
        compactedId,
        archived.id,
      );
      return {
        compacted: false,
        reason: "未配置可用于压缩上下文的模型",
        compactedMessages: 0,
        compactedResearchTurns: 0,
        remainingMessages: stats.count,
        compactedThroughAt: compactedMsg ? formatLocalTime(compactedMsg.message.sentAt) : null,
        summaries: [],
      };
    }
    const configuredMemory = this.deps.configure(memoryAgent);
    const mainFallbackAgent: AgentDefinition | null = hasMainModel
      ? { ...configuredMemory, id: chatAgent.id, purpose: "synth" }
      : null;
    const compactAgent: AgentDefinition | null =
      options?.useMainModel && mainFallbackAgent
        ? mainFallbackAgent
        : hasMemoryModel
          ? configuredMemory
          : mainFallbackAgent;
    const previousJob = this.compactJobs.get(conversationKey) ?? Promise.resolve();
    let result!: ManualCompactResult;
    const combinedSignal = AbortSignal.any([this.deps.signal, signal]);
    const waitPreviousWithCap = Promise.race([
      previousJob.catch(() => {}),
      new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 10_000);
        timer.unref?.();
      }),
    ]);
    const runJob = waitPreviousWithCap.then(async () => {
      combinedSignal.throwIfAborted();
      let tainted: { compactedTurns: number; summaries: { slot: string; content: string }[] } = {
        compactedTurns: 0,
        summaries: [],
      };
      try {
        const taintSignal = AbortSignal.any([combinedSignal, AbortSignal.timeout(20_000)]);
        tainted = await compactTaintedResearchTurns(
          this.deps.store,
          runner,
          compactAgent,
          archived,
          taintSignal,
          true,
        );
      } catch {
        // Never let a slow/failed research-turn pre-compaction block explicit full-history compaction.
        if (mode === "research_only" && mainFallbackAgent && compactAgent !== mainFallbackAgent) {
          tainted = await compactTaintedResearchTurns(
            this.deps.store,
            runner,
            mainFallbackAgent,
            archived,
            combinedSignal,
            true,
          );
        }
      }
      if (tainted.compactedTurns > 0) {
        this.deps.store.settings.audit("memory.research_turn_compacted", {
          messageId: archived.id,
          manual: true,
          compactedTurns: tainted.compactedTurns,
        });
      }
      if (mode === "research_only") {
        const compactedId = this.deps.store.memory.compactedThrough(conversationKey);
        const compactedMsg = compactedId
          ? this.deps.store.archive.messageById(conversationKey, compactedId)
          : undefined;
        const stats = this.deps.store.archive.uncompactedStats(
          conversationKey,
          compactedId,
          archived.id,
        );
        result = {
          compacted: tainted.compactedTurns > 0,
          ...(tainted.compactedTurns === 0
            ? { reason: "当前活跃窗口内没有待压缩的外部研究污染回合" }
            : {}),
          compactedMessages: 0,
          compactedResearchTurns: tainted.compactedTurns,
          remainingMessages: stats.count,
          compactedThroughAt: compactedMsg ? formatLocalTime(compactedMsg.message.sentAt) : null,
          summaries: tainted.summaries,
        };
        return;
      }
      await this.deps.memoryScheduler.flushPending(conversationKey);
      let historyResult: ManualCompactResult;
      const canFailoverToMain = Boolean(mainFallbackAgent && compactAgent !== mainFallbackAgent);
      try {
        const primarySignal = canFailoverToMain
          ? AbortSignal.any([combinedSignal, AbortSignal.timeout(25_000)])
          : combinedSignal;
        historyResult = await compactConversationNow(
          this.deps.store,
          runner,
          compactAgent!,
          archived,
          primarySignal,
          options,
        );
      } catch (err) {
        if (!canFailoverToMain || combinedSignal.aborted) throw err;
        this.deps.store.settings.audit("memory.compact_fallback_main", {
          messageId: archived.id,
          reason: err instanceof Error ? err.message.slice(0, 160) : String(err).slice(0, 160),
        });
        historyResult = await compactConversationNow(
          this.deps.store,
          runner,
          mainFallbackAgent!,
          archived,
          combinedSignal,
          options,
        );
      }
      const { reason, ...restHistory } = historyResult;
      const compactedAny = historyResult.compacted || tainted.compactedTurns > 0;
      result = {
        ...restHistory,
        compacted: compactedAny,
        compactedResearchTurns: tainted.compactedTurns,
        summaries: [...tainted.summaries, ...historyResult.summaries],
        ...(!compactedAny && reason ? { reason } : {}),
      };
      if (historyResult.compacted) {
        this.deps.store.settings.audit("memory.compacted", {
          messageId: archived.id,
          manual: true,
          compactedMessages: historyResult.compactedMessages,
          summaries: historyResult.summaries.length,
        });
        this.deps.onCompacted?.({
          conversationKey,
          manual: true,
          compactedMessages: historyResult.compactedMessages,
          summaries: historyResult.summaries.length,
        });
      }
    });
    const tracked = runJob.finally(() => {
      if (this.compactJobs.get(conversationKey) === tracked)
        this.compactJobs.delete(conversationKey);
    });
    this.compactJobs.set(conversationKey, tracked);
    await tracked;
    return result;
  }
}
