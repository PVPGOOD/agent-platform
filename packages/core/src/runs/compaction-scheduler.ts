import {
  chatAgent,
  memoryAgent,
  computePromptContractVersion,
  delegationTemplates,
  type AgentDefinition,
} from "@agent-platform/domains";
import type { ModelRouter } from "@agent-platform/models";
import type { PlatformStore, ArchivedMessage, RunRecord } from "@agent-platform/store";
import type { ToolCatalogEntry } from "@agent-platform/tools";
import type { AgentRunner, TraceSink } from "../agents/runner.js";
import { subagentToolCatalog } from "../agents/execution.js";
import { formatLocalTime } from "../agents/context.js";
import {
  compactConversationIfNeeded,
  compactConversationNow,
  compactTaintedResearchTurns,
  resolveContextBudget,
  type ManualCompactResult,
} from "../agents/memory.js";
import type { MemoryBatchScheduler } from "./memory-scheduler.js";
interface CompactionDeps {
  store: PlatformStore;
  router: () => ModelRouter;
  runner: AgentRunner;
  signal: AbortSignal;
  agent: () => AgentDefinition;
  configure: (agent: AgentDefinition) => AgentDefinition;
  tools: (id: string) => readonly ToolCatalogEntry[];
  memoryScheduler: MemoryBatchScheduler;
  track: (job: Promise<void>) => void;
}

/** Serialize explicit, automatic and contract-upgrade compaction per conversation. */
export class CompactionScheduler {
  private readonly compactJobs = new Map<string, Promise<void>>();
  constructor(private readonly deps: CompactionDeps) {}
  private contextBudgetTokens(): number {
    const configured = this.deps.agent();
    const primary = this.deps.router().options(configured.purpose, configured.id)[0]?.model;
    return resolveContextBudget(primary?.contextWindow, configured.budget.maxContextTokens);
  }

  async window({
    archived,
    run,
    configured,
    mainCatalog,
    recoveryReply,
    trace,
  }: {
    archived: ArchivedMessage;
    run: RunRecord;
    configured: AgentDefinition;
    mainCatalog: ToolCatalogEntry[];
    recoveryReply: boolean;
    trace: TraceSink;
  }) {
    const contextBudget = this.contextBudgetTokens();
    const historyTokenBudget = Math.max(8_000, Math.floor(contextBudget * 0.8));
    let compactedThroughId = this.deps.store.memory.compactedThrough(archived.conversationKey);
    if (!recoveryReply) {
      const contractKey = `prompt.contractVersion:${archived.conversationKey}`;
      const toolContracts = (catalog: readonly ToolCatalogEntry[]) =>
        catalog.map(({ contract, inputSchema }) => ({ contract, inputSchema }));
      const specialists = configured.allowedTools.includes("agent_delegate")
        ? delegationTemplates(configured.id).map(({ template, agent, policy }) => ({
            template,
            instruction: agent.instruction,
            policy,
            tools: toolContracts(subagentToolCatalog(agent, policy, this.deps.tools(agent.id))),
          }))
        : [];
      const currentContractVersion = computePromptContractVersion(
        configured.instruction,
        JSON.stringify({ tools: toolContracts(mainCatalog), specialists }),
      );
      const previousContractVersion = this.deps.store.settings.get<string>(contractKey);
      if (previousContractVersion !== currentContractVersion) {
        const pendingStats = this.deps.store.archive.uncompactedStats(
          archived.conversationKey,
          compactedThroughId,
          archived.id,
        );
        const hasPriorRuns =
          previousContractVersion !== undefined ||
          this.deps.store.runs.hasCompletedForConversation(archived.conversationKey, run.id);
        let synchronized = pendingStats.count <= 1 || !hasPriorRuns;
        if (!synchronized) {
          try {
            const upgraded = await this.compactConversation(
              archived.conversationKey,
              archived.id,
              this.deps.signal,
              { keepRecent: 0, mode: "all" },
            );
            synchronized = upgraded.remainingMessages <= 1;
            if (upgraded.compactedMessages > 0) {
              trace(
                "contract.upgraded",
                `检测到指令、Skills 或工具契约更新（${previousContractVersion ?? "legacy"} → ${currentContractVersion}），已自动压缩 ${upgraded.compactedMessages} 条旧对话`,
              );
              this.deps.store.settings.audit("prompt.contract_upgraded", {
                conversationKey: archived.conversationKey,
                previousVersion: previousContractVersion ?? "legacy",
                currentVersion: currentContractVersion,
                compactedMessages: upgraded.compactedMessages,
              });
            }
          } catch {
            // Fail-open: never block answering if upgrade compaction fails.
          }
          compactedThroughId = this.deps.store.memory.compactedThrough(archived.conversationKey);
          if (!synchronized)
            trace("contract.pending", "已加载最新契约，旧对话将在后续回合继续压缩");
        }
        if (synchronized) this.deps.store.settings.set(contractKey, currentContractVersion);
      }
    }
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

    return { contextBudget, compactedThroughId, compactedThroughMsg, recent, uncompacted };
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
        const tainted = await compactTaintedResearchTurns(
          this.deps.store,
          this.deps.runner,
          agent,
          archived,
          signal,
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
  async compactConversation(
    conversationKey: string,
    currentMessageId: string,
    signal: AbortSignal,
    options?: { keepRecent?: number | undefined; mode?: "all" | "research_only" | undefined },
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
    const router = this.deps.router();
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
    const compactAgent: AgentDefinition | null = hasMemoryModel
      ? configuredMemory
      : hasMainModel
        ? { ...configuredMemory, id: chatAgent.id, purpose: "synth" }
        : null;
    const previousJob = this.compactJobs.get(conversationKey) ?? Promise.resolve();
    let result!: ManualCompactResult;
    const combinedSignal = AbortSignal.any([this.deps.signal, signal]);
    const runJob = previousJob
      .catch(() => {})
      .then(async () => {
        combinedSignal.throwIfAborted();
        const tainted = await compactTaintedResearchTurns(
          this.deps.store,
          this.deps.runner,
          compactAgent,
          archived,
          combinedSignal,
          true,
        );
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
              ? { reason: "当前活跃窗口内没有待压缩的联网调研污染回合" }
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
        const historyResult = await compactConversationNow(
          this.deps.store,
          this.deps.runner,
          compactAgent!,
          archived,
          combinedSignal,
          options,
        );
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
