import { messageText, now, type MessageEvent, type UserRef } from "@agent-platform/protocol";
import {
  chatAgent,
  computePromptContractVersion,
  delegationTemplates,
  finalizeSegments,
  memoryAgent,
  type AgentDefinition,
} from "@agent-platform/domains";
import type { ModelRouter } from "@agent-platform/models";
import type {
  PlatformStore,
  ArchivedMessage,
  DeliveryRecord,
  RunRecord,
} from "@agent-platform/store";
import { AgentRunner } from "../agents/runner.js";
import type { ToolCatalogEntry } from "@agent-platform/tools";
import { createExecution, subagentToolCatalog } from "../agents/execution.js";
import {
  actorContext,
  assembleContext,
  contextualMessageText,
  formatLocalTime,
  mentionLabel,
  partitionGroupHistory,
  type SystemEventContextItem,
} from "../agents/context.js";
import { loadConversationMedia } from "../agents/media.js";
import {
  AUTO_COMPACT_RATIO,
  compactConversationIfNeeded,
  compactConversationNow,
  compactTaintedResearchTurns,
  estimateMemoryMessageTokens,
  MEMORY_BATCH_DEBOUNCE_MS,
  MEMORY_BATCH_MAX_WAIT_MS,
  MEMORY_BATCH_MESSAGES,
  MEMORY_BATCH_TOKENS,
  resolveContextBudget,
  type ManualCompactResult,
} from "../agents/memory.js";
import { MemoryService, type UserConsolidationResult } from "../agents/memory-service.js";
import { agentToolCatalog } from "../agents/tool-catalog.js";
import { decideScene } from "../scene/decide.js";
import { buildOutboundSegments, shouldAttachQuote } from "../delivery/mentions.js";
import { DeliveryQueue, type Transport } from "../delivery/queue.js";
import {
  classifyBystanderJoin,
  classifySameUserFollowUp,
  formatMidRunUpdates,
  type ActiveRunTopicSnapshot,
  type MidRunEvent,
} from "./midrun.js";

interface ActiveRunState {
  run: RunRecord;
  conversationKey: string;
  actorId: string;
  speakerName: string;
  triggerMessage: ArchivedMessage;
  latestTargetMessage: ArchivedMessage;
  isGroup: boolean;
  originalText: string;
  appendedTexts: string[];
  absorbedCount: number;
  pendingEvents: MidRunEvent[];
  pendingClassifications: Set<Promise<void>>;
  joinedMembers: UserRef[];
  outputDelivered: boolean;
  forceQuote: boolean;
  finished: boolean;
  startedAtMs: number;
}

interface ExecuteOptions {
  forceQuote?: boolean;
  followUpHint?: string;
}

export class AgentPlatform {
  private readonly active = new Set<Promise<void>>();
  private readonly backgroundTasks = new Set<Promise<void>>();
  private readonly memoryJobs = new Map<string, Promise<void>>();
  private readonly memoryTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly memoryBatchFirstSeen = new Map<string, number>();
  private readonly organizingMemoryIds = new Set<string>();
  private readonly compactJobs = new Map<string, Promise<void>>();
  private readonly activeRuns = new Map<string, ActiveRunState>();
  private readonly deferredByActor = new Map<
    string,
    { message: ArchivedMessage; options: ExecuteOptions }[]
  >();
  private readonly executeOptions = new Map<string, ExecuteOptions>();
  private readonly latestHumanMessageByConv = new Map<string, string>();
  private readonly waiting = new Set<string>();
  private readonly ready = new Map<string, () => void>();
  private readonly queued = new Map<string, ArchivedMessage>();
  private readonly abort = new AbortController();
  private readonly runner: AgentRunner;
  private readonly delivery: DeliveryQueue;
  private memoryOrganizationEnabled = true;
  readonly memory: MemoryService;

  constructor(
    readonly store: PlatformStore,
    private readonly router: () => ModelRouter,
    transport: Transport,
    private readonly botUserId = "bot",
    private readonly agent: () => AgentDefinition = () => chatAgent,
    private readonly tools = agentToolCatalog,
    private readonly configure: (definition: AgentDefinition) => AgentDefinition = (definition) =>
      definition,
    private readonly guardEnabled: () => boolean = () => true,
    private readonly mediaToken?: (connectorId: string, url: string) => string | undefined,
    private readonly handleCommand?: (
      message: ArchivedMessage,
      run: RunRecord,
    ) => string | undefined,
    private readonly systemEventsFor?: (
      conversationKey: string,
    ) => readonly SystemEventContextItem[],
  ) {
    this.runner = new AgentRunner(router, (event) => this.store.usage.record(event));
    this.delivery = new DeliveryQueue(store, transport);
    this.memory = new MemoryService(store);
  }
  receive(connectorId: string, event: MessageEvent, replay = false): number {
    const message = this.store.archive.ingest(connectorId, event, replay);
    if (message && !message.self && !replay) {
      this.latestHumanMessageByConv.set(message.conversationKey, message.id);
      const activeInConv = [...this.activeRuns.values()].filter(
        (entry) => entry.conversationKey === message.conversationKey && !entry.finished,
      );
      if (activeInConv.length > 0) {
        const task = this.coordinateWithActiveRuns(message, activeInConv)
          .catch((error) =>
            this.store.settings.audit("runtime.error", {
              messageId: message.id,
              error: String(error),
            }),
          )
          .finally(() => {
            this.active.delete(task);
            this.pump();
          });
        this.active.add(task);
      } else {
        this.queued.set(message.id, message);
        this.pump();
      }
    }
    return this.store.archive.ack(connectorId);
  }
  private snapshotOf(active: ActiveRunState): ActiveRunTopicSnapshot {
    return {
      runId: active.run.id,
      speakerName: active.speakerName,
      actorId: active.actorId,
      originalText: active.originalText,
      appendedTexts: [...active.appendedTexts],
      outputDelivered: active.outputDelivered,
    };
  }
  private actorQueueKey(conversationKey: string, actorId: string): string {
    return `${conversationKey}::${actorId}`;
  }
  private enqueueDeferred(
    conversationKey: string,
    actorId: string,
    message: ArchivedMessage,
    options: ExecuteOptions,
  ): void {
    const key = this.actorQueueKey(conversationKey, actorId);
    const list = this.deferredByActor.get(key) ?? [];
    list.push({ message, options });
    this.deferredByActor.set(key, list);
  }
  private async coordinateWithActiveRuns(
    archived: ArchivedMessage,
    activeInConv: ActiveRunState[],
  ): Promise<void> {
    const quoted = this.quotesFor(archived);
    const scene = decideScene(
      archived.message,
      this.botUserId,
      quoted.some((m) => m.self),
    );
    const actorId = this.store.users.resolveMessageUserId(archived);
    const sameActorRun = activeInConv.find((entry) => entry.actorId === actorId && !entry.finished);

    // Case 2: Same user sent an additional @bot / reply-to-bot follow-up while their run is active.
    if (sameActorRun && scene.respond) {
      let resolveDone!: () => void;
      const pending = new Promise<void>((resolve) => {
        resolveDone = resolve;
      });
      sameActorRun.pendingClassifications.add(pending);
      try {
        const decision = await classifySameUserFollowUp(
          this.router(),
          this.snapshotOf(sameActorRun),
          archived,
          this.botUserId,
          this.abort.signal,
          (event) => this.store.usage.record(event),
        );
        if (
          !sameActorRun.finished &&
          !sameActorRun.outputDelivered &&
          decision.action === "merge_latest"
        ) {
          const absorbedRun = this.store.runs.create(archived);
          absorbedRun.state = "done";
          absorbedRun.trace.push({
            stage: "coalesce.absorbed",
            at: now(),
            detail: `已并入进行中的 Run ${sameActorRun.run.id}（${decision.intent} -> merge_latest）：${decision.reason}`,
          });
          this.store.runs.save(absorbedRun);
          sameActorRun.latestTargetMessage = archived;
          sameActorRun.absorbedCount++;
          sameActorRun.appendedTexts.push(
            contextualMessageText(archived.message, this.botUserId).trim(),
          );
          sameActorRun.pendingEvents.push({
            kind: "same_user_append",
            message: archived,
            intent: decision.intent,
            action: decision.action,
            reason: decision.reason,
          });
          this.trace(
            sameActorRun.run,
            "midrun.append_merged",
            `吸收同用户追加消息（${decision.intent} -> merge_latest）：${decision.reason}`,
          );
          this.scheduleMemoryJob(archived);
          return;
        }
        if (!sameActorRun.finished) {
          if (decision.action === "reply_each" && !sameActorRun.outputDelivered) {
            sameActorRun.forceQuote = true;
            this.trace(
              sameActorRun.run,
              "midrun.append_separate",
              `同用户发出独立新提问（${decision.reason}），将逐条对应回复`,
            );
          }
          const followUpHint =
            sameActorRun.outputDelivered && decision.action === "merge_latest"
              ? `这是同用户在你刚发出的上一条回复基础上追加的补充要求（${decision.reason}），请直接聚焦回应新补充的重点，不要重复刚刚已经说过的内容。`
              : undefined;
          this.enqueueDeferred(archived.conversationKey, actorId, archived, {
            forceQuote: true,
            ...(followUpHint ? { followUpHint } : {}),
          });
          return;
        }
        this.executeOptions.set(archived.id, { forceQuote: true });
        this.queued.set(archived.id, archived);
        this.pump();
        return;
      } finally {
        sameActorRun.pendingClassifications.delete(pending);
        resolveDone();
      }
    }

    // Case 1: Another group member spoke without @bot (and without @other-human) during an active run.
    const mentions = archived.message.segments.filter((s) => s.type === "mention");
    const mentionsOtherHuman = mentions.some((s) => s.user.userId !== this.botUserId);
    const targetRun = activeInConv.filter((entry) => !entry.finished).at(-1);
    if (
      archived.message.conversation.kind !== "private" &&
      !scene.respond &&
      !mentionsOtherHuman &&
      targetRun &&
      targetRun.actorId !== actorId
    ) {
      let resolveDone!: () => void;
      const pending = new Promise<void>((resolve) => {
        resolveDone = resolve;
      });
      targetRun.pendingClassifications.add(pending);
      try {
        const decision = await classifyBystanderJoin(
          this.router(),
          this.snapshotOf(targetRun),
          archived,
          this.botUserId,
          this.abort.signal,
          (event) => this.store.usage.record(event),
        );
        const bystanderName =
          archived.message.sender.nickname?.trim() || archived.message.sender.userId;
        if (
          decision.relevant &&
          decision.wantsToJoin &&
          !targetRun.finished &&
          !targetRun.outputDelivered
        ) {
          const bystanderRole = this.store.settings.role(archived.message);
          const joinRun = this.store.runs.create(archived);
          joinRun.state = "done";
          joinRun.trace.push({
            stage: "midrun.bystander_join",
            at: now(),
            detail: `与进行中的 Run ${targetRun.run.id} 话题相关且有加入意向（${decision.reason}），已并入一并回应`,
          });
          this.store.runs.save(joinRun);
          targetRun.joinedMembers.push(archived.message.sender);
          targetRun.pendingEvents.push({
            kind: "bystander_join",
            message: archived,
            role: bystanderRole,
            reason: decision.reason,
          });
          this.trace(
            targetRun.run,
            "midrun.bystander_join",
            `群友 ${bystanderName} 加入当前话题：${decision.reason}`,
          );
          this.scheduleMemoryJob(archived);
          return;
        }
        if (!targetRun.finished && decision.usedModel) {
          this.trace(
            targetRun.run,
            "midrun.bystander_ignored",
            `群友 ${bystanderName} 发言与当前话题无关，保持专注：${decision.reason}`,
          );
        }
      } finally {
        targetRun.pendingClassifications.delete(pending);
        resolveDone();
      }
    }

    // Different user explicitly @bot (concurrent run) or unrelated bystander (normal silent archive).
    this.queued.set(archived.id, archived);
    this.pump();
  }
  completeReplay(connectorId: string): void {
    const { replies, latest } = this.store.archive.completeReplay(
      connectorId,
      (message) =>
        decideScene(
          message.message,
          this.botUserId,
          this.quotesFor(message).some((item) => item.self),
        ).respond,
    );
    for (const message of replies) this.queued.set(message.id, message);
    this.pump();
    for (const message of latest) this.scheduleCompact(message);
  }
  private contextBudgetTokens(): number {
    const configured = this.agent();
    const primary = this.router().options(configured.purpose, configured.id)[0]?.model;
    return resolveContextBudget(primary?.contextWindow, configured.budget.maxContextTokens);
  }
  private pump(): void {
    while (this.active.size - this.waiting.size < 8 && this.ready.size) {
      const [id, resume] = this.ready.entries().next().value!;
      this.ready.delete(id);
      this.waiting.delete(id);
      resume();
    }
    while (
      !this.abort.signal.aborted &&
      this.active.size < 12 &&
      this.active.size - this.waiting.size < 8 &&
      this.queued.size
    ) {
      const message = this.queued.values().next().value;
      if (!message) return;
      this.queued.delete(message.id);
      const task = this.execute(message)
        .catch((error) =>
          this.store.settings.audit("runtime.error", {
            messageId: message.id,
            error: String(error),
          }),
        )
        .finally(() => {
          this.active.delete(task);
          this.pump();
        });
      this.active.add(task);
    }
  }
  async idle(options?: { flushMemory?: boolean }): Promise<void> {
    const flushMemory = options?.flushMemory !== false && this.memoryOrganizationEnabled;
    while (
      this.active.size ||
      this.backgroundTasks.size ||
      (flushMemory && this.memoryTimers.size)
    ) {
      if (flushMemory) {
        for (const key of this.memoryTimers.keys()) this.flushMemoryBatch(key);
      }
      await Promise.all([...this.active, ...this.backgroundTasks]);
    }
    await this.delivery.idle();
  }
  setMemoryOrganizationEnabled(enabled: boolean): void {
    this.memoryOrganizationEnabled = enabled;
    if (!enabled) {
      for (const timer of this.memoryTimers.values()) clearTimeout(timer);
      this.memoryTimers.clear();
      this.memoryBatchFirstSeen.clear();
    }
  }
  discardPendingMemory(conversationKey: string): void {
    const key = `memory.pending:${conversationKey}`;
    clearTimeout(this.memoryTimers.get(key));
    this.memoryTimers.delete(key);
    this.memoryBatchFirstSeen.delete(key);
    const pending = this.store.settings.get<string[]>(key) ?? [];
    for (const id of pending) this.organizingMemoryIds.delete(id);
    this.store.settings.delete(key);
  }
  isIdle(): boolean {
    return (
      !this.queued.size && !this.active.size && !this.backgroundTasks.size && this.delivery.isIdle()
    );
  }
  isOrganizingMemory(messageId: string): boolean {
    return this.organizingMemoryIds.has(messageId);
  }
  private scheduleMemoryJob(archived: ArchivedMessage): void {
    if (this.abort.signal.aborted || !this.memoryOrganizationEnabled) return;
    if (archived.self || !messageText(archived.message).trim()) return;
    if (!this.router().options("memory", memoryAgent.id).length) return;
    const key = `memory.pending:${archived.conversationKey}`;
    const pending = this.store.settings.get<string[]>(key) ?? [];
    if (!pending.includes(archived.id)) {
      this.store.settings.set(key, [...pending, archived.id]);
    }
    this.armMemoryBatch(key);
  }
  resumePendingMemory(): void {
    if (!this.memoryOrganizationEnabled) return;
    for (const key of this.store.settings.keys("memory.pending:")) this.armMemoryBatch(key);
  }
  private armMemoryBatch(key: string): void {
    if (this.abort.signal.aborted || !this.memoryOrganizationEnabled) return;
    const pending = this.store.settings.get<string[]>(key) ?? [];
    if (!pending.length || !this.router().options("memory", memoryAgent.id).length) {
      this.memoryBatchFirstSeen.delete(key);
      return;
    }
    const nowMs = Date.now();
    const firstSeen = this.memoryBatchFirstSeen.get(key) ?? nowMs;
    if (!this.memoryBatchFirstSeen.has(key)) this.memoryBatchFirstSeen.set(key, firstSeen);
    for (const id of pending) this.organizingMemoryIds.add(id);
    if (this.memoryJobs.has(key)) return;
    const candidates = this.store.archive.messagesByRawIds(pending.slice(0, MEMORY_BATCH_MESSAGES));
    const tokens = [...candidates.values()].reduce(
      (total, message) => total + estimateMemoryMessageTokens(message),
      0,
    );
    const remainingMaxWait = Math.max(0, MEMORY_BATCH_MAX_WAIT_MS - (nowMs - firstSeen));
    if (
      pending.length >= MEMORY_BATCH_MESSAGES ||
      tokens >= MEMORY_BATCH_TOKENS ||
      remainingMaxWait === 0
    ) {
      this.flushMemoryBatch(key);
    } else {
      clearTimeout(this.memoryTimers.get(key));
      const delay = Math.min(MEMORY_BATCH_DEBOUNCE_MS, remainingMaxWait);
      const timer = setTimeout(() => this.flushMemoryBatch(key), delay);
      timer.unref();
      this.memoryTimers.set(key, timer);
    }
  }
  private async flushPendingMemory(conversationKey: string): Promise<void> {
    if (!this.memoryOrganizationEnabled) return;
    const key = `memory.pending:${conversationKey}`;
    if (!this.router().options("memory", memoryAgent.id).length) return;
    for (let attempt = 0; attempt < 8; attempt++) {
      if (this.abort.signal.aborted) return;
      const hasPending =
        this.memoryTimers.has(key) || (this.store.settings.get<string[]>(key)?.length ?? 0) > 0;
      if (!hasPending && !this.memoryJobs.has(key)) return;
      if (!this.memoryJobs.has(key)) this.flushMemoryBatch(key);
      const job = this.memoryJobs.get(key);
      if (!job) return;
      await job.catch(() => {});
    }
  }
  private flushMemoryBatch(key: string): void {
    clearTimeout(this.memoryTimers.get(key));
    this.memoryTimers.delete(key);
    if (this.abort.signal.aborted || this.memoryJobs.has(key)) return;
    if (!this.router().options("memory", memoryAgent.id).length) return;
    const pending = this.store.settings.get<string[]>(key) ?? [];
    const candidates = pending.slice(0, MEMORY_BATCH_MESSAGES);
    const archivedMessages = this.store.archive.messagesByRawIds(candidates);
    const batch: ArchivedMessage[] = [];
    let tokens = 0;
    for (const archived of archivedMessages.values()) {
      const cost = estimateMemoryMessageTokens(archived);
      if (batch.length && tokens + cost > MEMORY_BATCH_TOKENS) break;
      batch.push(archived);
      tokens += cost;
    }
    const completed = new Set([
      ...batch.map(({ id }) => id),
      ...candidates.filter((id) => !archivedMessages.has(id)),
    ]);
    const removeCompleted = () => {
      const outstanding = (this.store.settings.get<string[]>(key) ?? []).filter(
        (id) => !completed.has(id),
      );
      if (outstanding.length) this.store.settings.set(key, outstanding);
      else this.store.settings.delete(key);
      for (const id of completed) this.organizingMemoryIds.delete(id);
    };
    const current = batch.at(-1);
    if (!current) {
      removeCompleted();
      this.armMemoryBatch(key);
      return;
    }
    const startedAt = now();
    const started = performance.now();
    const job = Promise.resolve()
      .then(async () => {
        this.abort.signal.throwIfAborted();
        const configuredMemory = this.configure(memoryAgent);
        const result = await this.memory.organize(
          this.runner,
          configuredMemory,
          current,
          this.abort.signal,
          batch,
        );
        const { accepted, ...metrics } = result;
        for (const { id } of batch)
          this.store.settings.audit("memory.organized", {
            messageId: id,
            batchId: current.id,
            batchSize: batch.length,
            startedAt,
            durationMs: Math.round(performance.now() - started),
            accepted: accepted.get(id) ?? 0,
            ...metrics,
          });
      })
      .catch((error) => {
        if (!this.abort.signal.aborted) {
          const reason = (error instanceof Error ? error.message : String(error))
            .replace(/(?:Bearer|token|key|secret|password)\s*[:=]?\s*\S+/gi, "[REDACTED]")
            .slice(0, 200);
          for (const { id } of batch)
            this.store.settings.audit("memory.organize_failed", {
              messageId: id,
              batchId: current.id,
              batchSize: batch.length,
              startedAt,
              durationMs: Math.round(performance.now() - started),
              error: reason,
            });
        }
      })
      .finally(() => {
        if (!this.abort.signal.aborted) removeCompleted();
        this.memoryBatchFirstSeen.delete(key);
        this.memoryJobs.delete(key);
        this.backgroundTasks.delete(job);
        this.armMemoryBatch(key);
      });
    this.memoryJobs.set(key, job);
    this.backgroundTasks.add(job);
  }
  async consolidateUserMemories(
    userId: string,
    signal?: AbortSignal,
    mergeId?: string | null,
  ): Promise<UserConsolidationResult> {
    const hasMemoryModel = this.router().options("memory", memoryAgent.id).length > 0;
    const configuredMemory = hasMemoryModel ? this.configure(memoryAgent) : null;
    const combined = signal ? AbortSignal.any([this.abort.signal, signal]) : this.abort.signal;
    return this.memory.consolidateUser(this.runner, configuredMemory, userId, combined, mergeId);
  }
  private scheduleCompact(archived: ArchivedMessage): void {
    const signal = this.abort.signal;
    if (signal.aborted) return;
    const hasMemoryModel = this.router().options("memory", memoryAgent.id).length > 0;
    const key = archived.conversationKey;
    const hasTaintedTurns = this.store.research.listTaintedTurns(key, true).length > 0;
    if (!hasMemoryModel && !hasTaintedTurns) return;
    const budget = this.contextBudgetTokens();
    const measuredTokens = this.store.executions.conversationUsage(
      key,
      chatAgent.id,
    )?.contextTokens;
    const job = (this.compactJobs.get(key) ?? Promise.resolve())
      .then(async () => {
        if (signal.aborted) return;
        const agent = hasMemoryModel ? this.configure(memoryAgent) : null;
        const tainted = await compactTaintedResearchTurns(
          this.store,
          this.runner,
          agent,
          archived,
          signal,
          false,
        );
        if (tainted.compactedTurns > 0) {
          this.store.settings.audit("memory.research_turn_compacted", {
            messageId: archived.id,
            compactedTurns: tainted.compactedTurns,
          });
        }
        if (
          agent &&
          (await compactConversationIfNeeded(
            this.store,
            this.runner,
            agent,
            archived,
            signal,
            budget,
            measuredTokens,
            () => this.flushPendingMemory(key),
          ))
        ) {
          this.store.settings.audit("memory.compacted", { messageId: archived.id });
        }
      })
      .catch(() => {
        if (!signal.aborted)
          this.store.settings.audit("memory.compact_failed", { messageId: archived.id });
      })
      .finally(() => {
        if (this.compactJobs.get(key) === job) this.compactJobs.delete(key);
        this.backgroundTasks.delete(job);
      });
    this.compactJobs.set(key, job);
    this.backgroundTasks.add(job);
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
    const archived = this.store.archive.messageById(conversationKey, currentMessageId);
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
    const router = this.router();
    const hasMemoryModel = router.options("memory", memoryAgent.id).length > 0;
    const hasMainModel = router.options("synth", chatAgent.id).length > 0;
    if (mode === "all" && !hasMemoryModel && !hasMainModel) {
      const compactedId = this.store.memory.compactedThrough(conversationKey);
      const compactedMsg = compactedId
        ? this.store.archive.messageById(conversationKey, compactedId)
        : undefined;
      const stats = this.store.archive.uncompactedStats(conversationKey, compactedId, archived.id);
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
    const configuredMemory = this.configure(memoryAgent);
    const compactAgent: AgentDefinition | null = hasMemoryModel
      ? configuredMemory
      : hasMainModel
        ? { ...configuredMemory, id: chatAgent.id, purpose: "synth" }
        : null;
    const previousJob = this.compactJobs.get(conversationKey) ?? Promise.resolve();
    let result!: ManualCompactResult;
    const combinedSignal = AbortSignal.any([this.abort.signal, signal]);
    const runJob = previousJob
      .catch(() => {})
      .then(async () => {
        combinedSignal.throwIfAborted();
        const tainted = await compactTaintedResearchTurns(
          this.store,
          this.runner,
          compactAgent,
          archived,
          combinedSignal,
          true,
        );
        if (tainted.compactedTurns > 0) {
          this.store.settings.audit("memory.research_turn_compacted", {
            messageId: archived.id,
            manual: true,
            compactedTurns: tainted.compactedTurns,
          });
        }
        if (mode === "research_only") {
          const compactedId = this.store.memory.compactedThrough(conversationKey);
          const compactedMsg = compactedId
            ? this.store.archive.messageById(conversationKey, compactedId)
            : undefined;
          const stats = this.store.archive.uncompactedStats(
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
        await this.flushPendingMemory(conversationKey);
        const historyResult = await compactConversationNow(
          this.store,
          this.runner,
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
          this.store.settings.audit("memory.compacted", {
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
  async stop(): Promise<void> {
    this.abort.abort(new Error("Platform shutting down"));
    for (const timer of this.memoryTimers.values()) clearTimeout(timer);
    this.memoryTimers.clear();
    this.memoryBatchFirstSeen.clear();
    await this.idle();
  }
  private async background<T>(run: RunRecord, work: () => Promise<T>): Promise<T> {
    this.trace(run, "subagent.waiting", "主 Agent 等待子任务批次");
    this.waiting.add(run.id);
    this.pump();
    try {
      return await work();
    } finally {
      await new Promise<void>((resolve) => {
        this.ready.set(run.id, resolve);
        this.pump();
      });
      this.trace(run, "subagent.resumed", "子任务批次已结束，原 Run 继续");
    }
  }
  recover(): void {
    this.delivery.recover();
    for (const run of this.store.runs.unfinished()) {
      if (this.delivery.hasPending(run)) continue;
      run.state = "failed";
      this.store.executions.interrupt(run.id);
      run.error = "进程中断；基础版尚未实现节点检查点恢复";
      this.store.runs.save(run);
    }
    this.store.archive.deferUnprocessed();
  }
  flush(connectorId: string): Promise<void> {
    return this.delivery.flush(connectorId);
  }
  private trace(run: RunRecord, stage: string, detail: string): void {
    run.trace.push({ stage, at: now(), detail });
    this.store.runs.save(run);
  }
  private quotesFor(archived: ArchivedMessage): ArchivedMessage[] {
    const quoteIds = archived.message.segments.flatMap((segment) =>
      segment.type === "quote" ? [segment.messageId] : [],
    );
    return this.store.archive.quotedBefore(archived, quoteIds);
  }
  private async execute(archived: ArchivedMessage): Promise<void> {
    const execOptions = this.executeOptions.get(archived.id);
    this.executeOptions.delete(archived.id);
    const run = this.store.runs.create(archived);
    const runStartedAtMs = Date.now();
    const recoveryReply = archived.replay === "reply";
    let controlTurn = false;
    let activeRun: ActiveRunState | undefined;
    try {
      run.state = "running";
      const role = this.store.settings.role(archived.message);
      this.trace(run, "identity", `连接器身份映射，角色=${role}`);
      const command = !archived.replay && this.handleCommand?.(archived, run);
      controlTurn = !!command;
      const quoted = this.quotesFor(archived);
      const scene = decideScene(
        archived.message,
        this.botUserId,
        quoted.some((m) => m.self),
      );
      this.trace(run, "scene", command ? "平台操作确认" : scene.reason);
      if (!command && !scene.respond) {
        run.state = "done";
        this.store.runs.save(run);
        return;
      }
      if (recoveryReply)
        this.trace(run, "connector.replay", "合并离线消息，只发送一次恢复在线回复");
      const isGroup = archived.message.conversation.kind !== "private";
      if (!command && !recoveryReply) {
        activeRun = {
          run,
          conversationKey: archived.conversationKey,
          actorId: run.actorId,
          speakerName: archived.message.sender.nickname?.trim() || archived.message.sender.userId,
          triggerMessage: archived,
          latestTargetMessage: archived,
          isGroup,
          originalText: contextualMessageText(archived.message, this.botUserId).trim(),
          appendedTexts: [],
          absorbedCount: 0,
          pendingEvents: [],
          pendingClassifications: new Set(),
          joinedMembers: [],
          outputDelivered: false,
          forceQuote: Boolean(execOptions?.forceQuote),
          finished: false,
          startedAtMs: runStartedAtMs,
        };
        this.activeRuns.set(run.id, activeRun);
      }
      let knownParticipants: UserRef[] = [archived.message.sender];
      let switchedSpeaker = false;
      const makeDelivery = (text: string, bubbleIndex: number): DeliveryRecord => {
        const id = crypto.randomUUID();
        const targetMsg = activeRun?.latestTargetMessage ?? archived;
        const participants = activeRun?.joinedMembers.length
          ? [...knownParticipants, ...activeRun.joinedMembers]
          : knownParticipants;
        const built = buildOutboundSegments(text, participants, {
          isGroup,
          botUserId: this.botUserId,
        });
        const latestHumanId = this.latestHumanMessageByConv.get(archived.conversationKey);
        const hasInterveningMessages = Boolean(latestHumanId && latestHumanId !== targetMsg.id);
        const hadToolCalls = this.store.executions
          .list(run.id)
          .some((node) => node.kind === "tool" || node.kind === "dispatch");
        const withQuote = shouldAttachQuote({
          isGroup,
          bubbleIndex,
          recoveryReply,
          controlTurn,
          forceQuote: execOptions?.forceQuote || activeRun?.forceQuote,
          mergedAppendCount: activeRun?.absorbedCount ?? 0,
          hasInterveningMessages,
          hadToolCalls,
          elapsedMs: Date.now() - runStartedAtMs,
          switchedSpeaker,
          startsWithMentionOfTarget: built.startsWithMentionOf(targetMsg.message.sender.userId),
        });
        if (activeRun) activeRun.outputDelivered = true;
        return {
          id,
          connectorId: archived.connectorId,
          runId: run.id,
          state: "pending",
          action: {
            v: 1,
            kind: "action",
            id,
            ts: now(),
            payload: {
              type: "message.send",
              conversation: archived.message.conversation,
              segments: [
                ...(withQuote
                  ? [{ type: "quote" as const, messageId: targetMsg.message.messageId }]
                  : []),
                ...built.segments,
              ],
            },
          },
        };
      };
      if (command) {
        run.output = command;
        this.store.commitOutput(run, makeDelivery(command, 0));
        await this.delivery.flush(archived.connectorId);
        return;
      }
      const configured = this.agent();
      // Main agent stays focused on conversation, memory, platform controls and delegation.
      const mainCatalog = recoveryReply
        ? []
        : this.tools(configured.id).filter(
            ({ contract }) =>
              configured.allowedTools.includes(contract.name) || contract.category === "platform",
          );
      const contextBudget = this.contextBudgetTokens();
      const historyTokenBudget = Math.max(8_000, Math.floor(contextBudget * 0.8));
      let compactedThroughId = this.store.memory.compactedThrough(archived.conversationKey);
      if (!recoveryReply) {
        const contractKey = `prompt.contractVersion:${archived.conversationKey}`;
        const toolContracts = (catalog: readonly ToolCatalogEntry[]) =>
          catalog.map(({ contract, inputSchema }) => ({ contract, inputSchema }));
        const specialists = configured.allowedTools.includes("agent_delegate")
          ? delegationTemplates(configured.id).map(({ template, agent, policy }) => ({
              template,
              instruction: agent.instruction,
              policy,
              tools: toolContracts(subagentToolCatalog(agent, policy, this.tools(agent.id))),
            }))
          : [];
        const currentContractVersion = computePromptContractVersion(
          configured.instruction,
          JSON.stringify({ tools: toolContracts(mainCatalog), specialists }),
        );
        const previousContractVersion = this.store.settings.get<string>(contractKey);
        if (previousContractVersion !== currentContractVersion) {
          const pendingStats = this.store.archive.uncompactedStats(
            archived.conversationKey,
            compactedThroughId,
            archived.id,
          );
          const hasPriorRuns =
            previousContractVersion !== undefined ||
            this.store.runs.hasCompletedForConversation(archived.conversationKey, run.id);
          let synchronized = pendingStats.count <= 1 || !hasPriorRuns;
          if (!synchronized) {
            try {
              const upgraded = await this.compactConversation(
                archived.conversationKey,
                archived.id,
                this.abort.signal,
                { keepRecent: 0, mode: "all" },
              );
              synchronized = upgraded.remainingMessages <= 1;
              if (upgraded.compactedMessages > 0) {
                this.trace(
                  run,
                  "contract.upgraded",
                  `检测到指令、Skills 或工具契约更新（${previousContractVersion ?? "legacy"} → ${currentContractVersion}），已自动压缩 ${upgraded.compactedMessages} 条旧对话`,
                );
                this.store.settings.audit("prompt.contract_upgraded", {
                  conversationKey: archived.conversationKey,
                  previousVersion: previousContractVersion ?? "legacy",
                  currentVersion: currentContractVersion,
                  compactedMessages: upgraded.compactedMessages,
                });
              }
            } catch {
              // Fail-open: never block answering if upgrade compaction fails.
            }
            compactedThroughId = this.store.memory.compactedThrough(archived.conversationKey);
            if (!synchronized)
              this.trace(run, "contract.pending", "已加载最新契约，旧对话将在后续回合继续压缩");
          }
          if (synchronized) this.store.settings.set(contractKey, currentContractVersion);
        }
      }
      const compactedThroughMsg = compactedThroughId
        ? this.store.archive.messageById(archived.conversationKey, compactedThroughId)
        : undefined;
      const recent = this.store.archive.historyThrough(
        archived.id,
        archived.conversationKey,
        compactedThroughId,
        historyTokenBudget,
      );
      const uncompacted = this.store.archive.uncompactedStats(
        archived.conversationKey,
        compactedThroughId,
        archived.id,
      );
      const guardEnabled = this.guardEnabled();
      this.trace(
        run,
        "guard.policy",
        guardEnabled ? "模型审核已启用" : "模型审核已关闭；代码校验仍生效",
      );
      const platformTools = mainCatalog
        .filter((entry) => entry.contract.category === "platform")
        .map((entry) => entry.contract.name);
      const extraInstruction = recoveryReply
        ? "连接刚恢复。用自己平时的口吻，简短告诉最后呼叫你的人你刚上线；有必要时顺带接一下当前话题。整条回复最多两句。离线消息仅作背景，不追问、不补做旧任务、不声称记下了什么，也不猜测掉线原因或时长。"
        : "";
      const agent: AgentDefinition = {
        ...configured,
        budget: {
          ...configured.budget,
          wallMs: Math.max(configured.budget.wallMs, 300_000),
        },
        ...(extraInstruction
          ? { instruction: `${configured.instruction}\n${extraInstruction}` }
          : {}),
        allowedTools: recoveryReply
          ? []
          : [...new Set([...configured.allowedTools, ...platformTools])],
      };
      const segmentConfig = configured.responseSegment?.enabled
        ? configured.responseSegment
        : undefined;
      const splitDeliveries = segmentConfig?.splitDeliveries && !recoveryReply;
      let totalDelivered = 0;
      let deliveryChain = Promise.resolve();
      const onSegment = splitDeliveries
        ? (segment: string) => {
            const delivery = makeDelivery(segment, totalDelivered);
            totalDelivered++;
            this.store.deliveries.save(delivery);
            this.trace(run, "delivery.segment", `已实时投递第 ${totalDelivered} 段`);
            deliveryChain = deliveryChain
              .then(() => this.delivery.flush(archived.connectorId))
              .catch(() => {});
          }
        : undefined;
      const media = recoveryReply
        ? { textBlocks: [], attachments: [], summary: null }
        : await loadConversationMedia(archived, quoted, recent, this.abort.signal, this.mediaToken);
      if (media.summary) this.trace(run, "media.loaded", media.summary);
      const platformIdentity = {
        userIdFor: (msg: ArchivedMessage) => this.store.users.resolveMessageUserId(msg),
        displayNameFor: (userId: string) => this.store.users.displayNameFor(userId),
        groupNameFor: (conversationKey: string) => this.store.groups.nameFor(conversationKey),
      };
      const formatSpeaker = (msg: ArchivedMessage) => {
        const userId = platformIdentity.userIdFor(msg);
        return (
          platformIdentity.displayNameFor(userId) || msg.message.sender.nickname?.trim() || userId
        );
      };
      const formatHistoryTag = (msg: ArchivedMessage["message"]) => {
        if (!isGroup) return "";
        const mentions = msg.segments.flatMap((seg) => (seg.type === "mention" ? [seg.user] : []));
        if (!mentions.length) return " [群内闲聊]";
        if (mentions.every((user) => user.userId === this.botUserId)) return "";
        return ` -> ${mentions.map((user) => mentionLabel(user, this.botUserId)).join(" ")}`;
      };
      const userInput = [messageText(archived.message), ...media.textBlocks]
        .filter(Boolean)
        .join("\n\n");
      const contextualInput = [
        contextualMessageText(archived.message, this.botUserId),
        ...media.textBlocks,
      ]
        .filter(Boolean)
        .join("\n\n")
        .trim();
      const currentName =
        this.store.users.displayNameFor(run.actorId) ||
        archived.message.sender.nickname?.trim() ||
        run.actorId;
      const currentSpeaker = currentName;
      const personaAnchor = agent.personaName
        ? `以 ${agent.personaName} 自己的活人熟人口吻自然回应（若对方在 memory 或本轮有明确风格偏好或雷点，优先顺着对方调整）。`
        : "";
      const quoteHint = quoted[0]
        ? `\n（引用 ${quoted[0].self ? "你" : formatSpeaker(quoted[0])}：「${contextualMessageText(quoted[0].message, this.botUserId).replace(/\s+/g, " ").trim().slice(0, 120)}」）`
        : "";
      const recalledMemory = recoveryReply ? [] : this.store.memory.recall(archived);
      const partitioned = partitionGroupHistory(
        recent,
        archived,
        quoted,
        this.botUserId,
        platformIdentity,
      );
      knownParticipants = [
        ...recent.filter((item) => !item.self).map((item) => item.message.sender),
        archived.message.sender,
      ];
      const previousBeforeCurrent = recent.length >= 2 ? recent[recent.length - 2] : undefined;
      switchedSpeaker = Boolean(
        isGroup &&
        previousBeforeCurrent &&
        (previousBeforeCurrent.self
          ? partitioned.direct.at(-1)?.id !== previousBeforeCurrent.id
          : this.store.users.resolveMessageUserId(previousBeforeCurrent) !== run.actorId),
      );
      const compactedReplies = this.store.research.compactedReplyMap(archived.conversationKey);
      const historyMessages: { role: "user" | "assistant"; content: string }[] = [];
      for (const item of partitioned.direct) {
        if (item.self) {
          const compacted = compactedReplies.get(item.message.messageId);
          if (compacted) {
            if (compacted.primaryExternalId !== item.message.messageId) continue;
            const refs = compacted.recordIds.length
              ? ` | 原文已落盘: ${compacted.recordIds.join(", ")}`
              : "";
            historyMessages.push({
              role: "assistant",
              content: `[已压缩联网调研回复${refs}] ${compacted.summary}（如需细节请用 research_read / research_search 回查本地原文）`,
            });
            continue;
          }
          historyMessages.push({
            role: "assistant",
            content: contextualMessageText(item.message, this.botUserId),
          });
        } else {
          historyMessages.push({
            role: "user",
            content: `[${formatLocalTime(item.message.sentAt)} ${formatSpeaker(item)}${formatHistoryTag(item.message)}] ${messageText(item.message)}`,
          });
        }
      }
      const activeSummaryCount = recalledMemory.filter(
        (item) => item.subject === "group" && item.kind === "summary",
      ).length;
      const pollutedResearchTurns = this.store.research.listTaintedTurns(
        archived.conversationKey,
        true,
      ).length;
      const contextWindowSummary = {
        uncompactedMessages: uncompacted.count,
        loadedHistoryMessages: recent.length,
        estimatedActiveTokens: uncompacted.estimatedTokens,
        contextBudgetTokens: contextBudget,
        autoCompactThresholdPercent: Math.round(AUTO_COMPACT_RATIO * 100),
        pollutedResearchTurns,
        hasCompacted: Boolean(compactedThroughId),
        compactedThroughAt: compactedThroughMsg
          ? formatLocalTime(compactedThroughMsg.message.sentAt)
          : null,
        activeSummaryCount,
      };
      const systemEvents = recoveryReply
        ? undefined
        : this.systemEventsFor?.(archived.conversationKey);
      const fullContext = assembleContext(
        archived,
        recent,
        role,
        quoted,
        recalledMemory,
        segmentConfig
          ? { start: segmentConfig.startDelimiter, end: segmentConfig.endDelimiter }
          : undefined,
        this.botUserId,
        partitioned.ambient,
        contextWindowSummary,
        partitioned.activeThread,
        undefined,
        platformIdentity,
        systemEvents,
      );
      const currentContext = () => {
        const currentRole = this.store.settings.roleFor(run.actorId);
        return currentRole === role
          ? fullContext
          : JSON.stringify({
              ...JSON.parse(fullContext),
              actor: actorContext(archived.message.sender, currentRole, {
                userId: run.actorId,
                displayName: currentName,
              }),
              actorRoleChanged: { previous: role, current: currentRole },
            });
      };
      const activeThreadHint = partitioned.activeThread.length
        ? "；若对方明显是在加入或接续 activeGroupThread 中你刚和群友聊着的话题，自然无缝接上，但绝不回应或插嘴 ambientGroupContext 里的旁路闲聊"
        : "";
      const followUpDirective = execOptions?.followUpHint ? `；${execOptions.followUpHint}` : "";
      const turnGuidance = isGroup
        ? `专注回应「${currentName}」本条消息${activeThreadHint}${followUpDirective}${personaAnchor ? `，${personaAnchor}` : ""}`
        : [personaAnchor, execOptions?.followUpHint].filter(Boolean).join("；");
      const currentUserMessage = isGroup
        ? `[当前回复对象 | ${formatLocalTime(archived.message.sentAt)} ${currentSpeaker}]${quoteHint}\n${contextualInput}`
        : `[${formatLocalTime(archived.message.sentAt)} ${currentSpeaker}]${quoteHint} ${contextualInput}`;

      const hasPendingMidRunUpdates = activeRun
        ? () => activeRun!.pendingEvents.length > 0 || activeRun!.pendingClassifications.size > 0
        : undefined;
      const drainMidRunUpdates = activeRun
        ? async () => {
            while (activeRun!.pendingClassifications.size > 0) {
              await Promise.all([...activeRun!.pendingClassifications]);
            }
            if (!activeRun!.pendingEvents.length) return null;
            const drained = activeRun!.pendingEvents.splice(0, activeRun!.pendingEvents.length);
            return { content: formatMidRunUpdates(drained, this.botUserId) };
          }
        : undefined;

      const result = await this.runner.run(
        agent,
        {
          input: userInput,
          userMessage: recoveryReply
            ? `[离线期间的最后一次呼叫 | ${formatLocalTime(archived.message.sentAt)} ${currentSpeaker}]${quoteHint}\n${contextualInput}\n\n[平台恢复在线] 现在只发一条简短的上线回应。若接话，只呼应当时在聊什么；不要提出问题、给建议或承诺接手。`
            : currentUserMessage,
          ...(media.attachments.length ? { attachments: media.attachments } : {}),
          get context() {
            return currentContext();
          },
          ...(!recoveryReply && turnGuidance ? { volatileTail: turnGuidance } : {}),
          signal: this.abort.signal,
          toolUseLimits: new Map([["agent_delegate", 2]]),
          ...(onSegment ? { onSegment } : {}),
          ...(hasPendingMidRunUpdates ? { hasPendingMidRunUpdates } : {}),
          ...(drainMidRunUpdates ? { drainMidRunUpdates } : {}),
          messages: historyMessages,
          execution: createExecution(
            this.store,
            this.runner,
            archived,
            run.id,
            run.actorId,
            this.abort.signal,
            (stage, detail) => this.trace(run, stage, detail),
            agent,
            mainCatalog,
            {
              catalogFor: this.tools,
              configure: this.configure,
              guardEnabled,
              background: (work) => this.background(run, work),
            },
          ),
        },
        (stage, detail) => this.trace(run, stage, detail),
      );

      await deliveryChain;
      controlTurn = !!result.reply;
      const finalized = controlTurn
        ? [result.output]
        : finalizeSegments(result.output, segmentConfig);
      if (segmentConfig) {
        this.trace(run, "delivery.segments", `共拆分 ${finalized.length} 段`);
      }
      const cleanOutput = finalized.length ? finalized.join("\n\n") : result.output;
      run.modelId = result.modelId;
      run.output = cleanOutput;
      const deliveredInFinalTurn = result.deliveredSegments ?? 0;
      const remainingDeliveries: DeliveryRecord[] = [];
      if (splitDeliveries) {
        const remaining = finalized.slice(deliveredInFinalTurn);
        for (const segment of remaining) {
          remainingDeliveries.push(makeDelivery(segment, totalDelivered));
          totalDelivered++;
        }
      } else {
        remainingDeliveries.push(makeDelivery(cleanOutput, 0));
      }
      if (remainingDeliveries.length === 0) {
        const failed = this.store.deliveries
          .list()
          .find((d) => d.runId === run.id && d.state !== "sent");
        run.state = failed ? "failed" : "done";
        if (failed?.error) run.error = failed.error;
      }
      this.store.commitOutput(run, remainingDeliveries);
      if (remainingDeliveries.length > 0) await this.delivery.flush(archived.connectorId);
      const researchRecordIds = this.store.research.recordIdsForRun(run.id);
      if (researchRecordIds.length > 0) {
        const replyExternalIds = this.store.deliveries
          .list()
          .filter((d) => d.runId === run.id && typeof d.messageId === "string")
          .map((d) => d.messageId!);
        this.store.research.markTaintedTurn({
          runId: run.id,
          conversationKey: archived.conversationKey,
          triggerMessageId: archived.id,
          replyExternalIds,
          recordIds: researchRecordIds,
        });
      }
    } catch (error) {
      run.state = "failed";
      run.error = String(error);
      this.store.runs.save(run);
      this.store.settings.audit("run.failed", { runId: run.id, error: run.error });
    } finally {
      if (activeRun) {
        activeRun.finished = true;
        this.activeRuns.delete(run.id);
        const queueKey = this.actorQueueKey(archived.conversationKey, run.actorId);
        const deferred = this.deferredByActor.get(queueKey);
        if (deferred?.length) {
          const next = deferred.shift()!;
          if (!deferred.length) this.deferredByActor.delete(queueKey);
          this.executeOptions.set(next.message.id, next.options);
          this.queued.set(next.message.id, next.message);
          this.pump();
        }
      }
      if (!recoveryReply && !controlTurn) {
        this.scheduleMemoryJob(archived);
        this.scheduleCompact(archived);
      }
    }
  }
}
