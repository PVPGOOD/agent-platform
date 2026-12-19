import { messageText, now, type MessageEvent, type UserRef } from "@agent-platform/protocol";
import {
  chatAgent,
  computePromptContractVersion,
  delegationTemplates,
  finalizeSegments,
  memoryAgent,
  skillsForAgent,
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
import { LazyToolRuntime, type ToolCatalogEntry } from "@agent-platform/tools";
import { researchSession } from "../agents/research-session.js";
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
  resolveContextBudget,
  type ManualCompactResult,
} from "../agents/memory.js";
import { MemoryService, type UserConsolidationResult } from "../agents/memory-service.js";
import { agentToolCatalog } from "../agents/tool-catalog.js";
import { decideScene } from "../scene/decide.js";
import { buildOutboundSegments, shouldAttachQuote } from "../delivery/mentions.js";
import { DeliveryQueue, type Transport } from "../delivery/queue.js";
import { MemoryBatchScheduler } from "./memory-scheduler.js";
import { RunCoordinator, type ActiveRunState } from "./run-coordinator.js";
import {
  analyzeTurnIntent,
  formatTurnIntentGuidance,
  type TurnIntentAnalysis,
  type TurnReference,
} from "./turn-intent.js";

export class AgentPlatform {
  private readonly active = new Set<Promise<void>>();
  private readonly backgroundTasks = new Set<Promise<void>>();
  private readonly compactJobs = new Map<string, Promise<void>>();
  private readonly waiting = new Set<string>();
  private readonly ready = new Map<string, () => void>();
  private readonly queued = new Map<string, ArchivedMessage>();
  private readonly abort = new AbortController();
  private readonly runner: AgentRunner;
  private readonly delivery: DeliveryQueue;
  private readonly memoryScheduler: MemoryBatchScheduler;
  private readonly coordinator: RunCoordinator;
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
    this.memoryScheduler = new MemoryBatchScheduler({
      store,
      runner: this.runner,
      memory: this.memory,
      router,
      configure,
      signal: this.abort.signal,
      trackBackgroundTask: (task) => {
        this.backgroundTasks.add(task);
        void task.finally(() => this.backgroundTasks.delete(task));
      },
    });
    this.coordinator = new RunCoordinator({
      store,
      router,
      botUserId,
      signal: this.abort.signal,
      quotesFor: (archived) => this.quotesFor(archived),
      trace: (run, stage, detail) => this.trace(run, stage, detail),
      enqueueMessage: (message, options) => {
        if (options) this.coordinator.setExecuteOptions(message.id, options);
        this.queued.set(message.id, message);
        this.pump();
      },
      scheduleMemory: (archived) => this.memoryScheduler.schedule(archived),
    });
  }
  receive(connectorId: string, event: MessageEvent, replay = false): number {
    const message = this.store.archive.ingest(connectorId, event, replay);
    if (message && !message.self && !replay) {
      this.coordinator.recordHumanMessage(message.conversationKey, message.id);
      const activeInConv = this.coordinator.activeInConversation(message.conversationKey);
      if (activeInConv.length > 0) {
        const task = this.coordinator
          .coordinateIncoming(message, activeInConv)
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
    const flushMemory = options?.flushMemory !== false && this.memoryScheduler.isEnabled();
    while (
      this.active.size ||
      this.backgroundTasks.size ||
      (flushMemory && this.memoryScheduler.hasPendingTimers())
    ) {
      if (flushMemory) {
        this.memoryScheduler.flushAllTimers();
      }
      await Promise.all([...this.active, ...this.backgroundTasks]);
    }
    await this.delivery.idle();
  }
  setMemoryOrganizationEnabled(enabled: boolean): void {
    this.memoryScheduler.setEnabled(enabled);
  }
  discardPendingMemory(conversationKey: string): void {
    this.memoryScheduler.discardPending(conversationKey);
  }
  isIdle(): boolean {
    return (
      !this.queued.size && !this.active.size && !this.backgroundTasks.size && this.delivery.isIdle()
    );
  }
  isOrganizingMemory(messageId: string): boolean {
    return this.memoryScheduler.isOrganizing(messageId);
  }
  resumePendingMemory(): void {
    this.memoryScheduler.resumePending();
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
            () => this.memoryScheduler.flushPending(key),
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
        await this.memoryScheduler.flushPending(conversationKey);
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
    this.memoryScheduler.clearTimers();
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
    const execOptions = this.coordinator.consumeExecuteOptions(archived.id);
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
        activeRun = this.coordinator.register(
          run,
          archived,
          isGroup,
          runStartedAtMs,
          Boolean(execOptions?.forceQuote),
        );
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
        const latestHumanId = this.coordinator.latestHumanMessageId(archived.conversationKey);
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
      const quotedIds = new Set(quoted.map(({ id }) => id));
      const toReference = (item: ArchivedMessage): TurnReference => ({
        source: quotedIds.has(item.id) ? "quote" : item.self ? "assistant" : "speaker",
        text: contextualMessageText(item.message, this.botUserId),
      });
      const recentReferences = [
        ...partitioned.direct
          .filter(({ id }) => !quotedIds.has(id))
          .slice(-5)
          .map((item) => ({ ...toReference(item), at: Date.parse(item.message.sentAt) })),
        ...partitioned.activeThread
          .slice(-3)
          .map(({ at, sentAt, role, text }): TurnReference & { at: number } => ({
            at: Date.parse(sentAt ?? at),
            source: role === "assistant" ? "assistant" : "speaker",
            text,
          })),
      ].sort((a, b) => b.at - a.at);
      const references = [...quoted.map(toReference), ...recentReferences]
        .map(({ source, text }) => ({ source, text: text.trim().slice(0, 480) }))
        .filter(({ text }) => text)
        .slice(0, 6);
      const parsedContext = JSON.parse(fullContext) as {
        memory?: { scope?: string; activation?: string; slot?: string; content?: string }[];
        memoryIndex?: { slot: string; tags: string[] }[];
      };
      const userHabits = (parsedContext.memory ?? [])
        .filter((item) => item.scope === "speaker" && item.activation === "global" && item.content)
        .slice(0, 6)
        .map((item) => `[${item.slot ?? "习惯"}] ${item.content!.slice(0, 140)}`);
      const memoryHints = (parsedContext.memoryIndex ?? []).map(({ slot, tags }) => ({
        slot,
        tags,
      }));
      const skillHints = skillsForAgent(chatAgent.id).map(({ name, whenToUse }) => ({
        name,
        description: whenToUse,
      }));
      const quotedReply = quoted.find(({ self }) => self);
      const quotedResearchRun = quotedReply
        ? this.store.deliveries.runForMessage(
            quotedReply.connectorId,
            quotedReply.message.conversation.platform,
            quotedReply.message.conversation.conversationId,
            quotedReply.message.messageId,
          )
        : undefined;
      const researchThreads =
        !recoveryReply && agent.allowedTools.includes("agent_delegate")
          ? this.store.runs.recentDeliveredResearch(archived, run.actorId, quotedResearchRun)
          : [];
      const researchThreadHints = researchThreads.map(({ id, messageId, createdAt }) => {
        const original = this.store.archive.messageById(archived.conversationKey, messageId);
        return {
          id,
          askedAt: createdAt,
          question: original
            ? contextualMessageText(original.message, this.botUserId).slice(0, 200)
            : "",
          ...(id === quotedResearchRun ? { quoted: true as const } : {}),
        };
      });
      const pendingTurnIntent =
        !recoveryReply &&
        !execOptions?.followUpHint &&
        contextualInput.length > 0 &&
        archived.message.segments.every(
          ({ type }) => type === "text" || type === "mention" || type === "quote",
        )
          ? analyzeTurnIntent(
              this.router(),
              {
                text: contextualInput,
                references,
                userHabits,
                memoryIndex: memoryHints,
                availableSkills: skillHints,
                researchThreads: researchThreadHints.map(({ question, quoted }) => ({
                  question,
                  ...(quoted ? { quoted } : {}),
                })),
              },
              this.abort.signal,
              (event) => this.store.usage.record({ ...event, runId: run.id }),
              {
                conversationKey: archived.conversationKey,
                connectorId: archived.connectorId,
                platform: archived.message.conversation.platform,
                source: "turn.router",
              },
            )
          : null;
      let turnIntent: TurnIntentAnalysis | undefined =
        (pendingTurnIntent ? await pendingTurnIntent : null) ?? undefined;
      if (turnIntent) {
        this.trace(
          run,
          "turn.intent",
          JSON.stringify({
            relation: turnIntent.relation,
            confidence: turnIntent.confidence,
            ...(researchThreads.length ? { researchCandidates: researchThreads.length } : {}),
            ...(turnIntent.researchThreadIndex !== undefined
              ? { researchThread: turnIntent.researchThreadIndex }
              : {}),
            ...(turnIntent.suggestedSkills?.length ? { skills: turnIntent.suggestedSkills } : {}),
            ...(turnIntent.memorySlots?.length ? { memorySlots: turnIntent.memorySlots } : {}),
          }),
        );
      }
      const mainLazyRuntime = new LazyToolRuntime(mainCatalog);
      const visibleResearchThreads =
        turnIntent?.relation === "new_topic" ? [] : researchThreadHints;
      const match =
        turnIntent?.researchThreadIndex === undefined
          ? visibleResearchThreads.findIndex((thread) => thread.quoted)
          : turnIntent.researchThreadIndex;
      const selectedResearch = visibleResearchThreads.length ? researchThreads[match] : undefined;
      const reuseAllowed =
        !recoveryReply &&
        agent.allowedTools.includes("agent_delegate") &&
        turnIntent?.relation !== "new_topic";
      const active = reuseAllowed
        ? this.store.subagents
            .recent(archived, run.actorId, quotedResearchRun)
            .filter((s) => s.role === role)
        : [];
      const sessions = new Map(active.map((s) => [s.sessionId, s]));
      const excerpts = reuseAllowed
        ? this.store.executions.recentExcerpts(
            archived.conversationKey,
            run.actorId,
            archived.message.sentAt,
          )
        : [];
      const selected = active.find(
        (s) => s.template === "research" && s.runId === selectedResearch?.id,
      );
      const session = selected
        ? { id: selected.runId, untrusted: true, rounds: selected.rounds }
        : selectedResearch && !this.store.subagents.managed(selectedResearch.id)
          ? researchSession(this.store, selectedResearch)
          : undefined;
      const subagents = active.map(({ sessionId, template, rounds }) => {
        const latest = rounds[0]!;
        const sources = latest.recordIds.flatMap((recordId) => {
          const record = this.store.research.get(recordId);
          return record ? [{ recordId, tool: record.tool, title: record.title.slice(0, 70) }] : [];
        });
        return {
          sessionId,
          template,
          task: latest.task,
          ...(latest.evidenceScope?.excerpts ? { excerpts: latest.evidenceScope.excerpts } : {}),
          untrusted: true,
          ...(sources.length ? { sources } : {}),
          ...(selected?.sessionId === sessionId
            ? {}
            : { finding: latest.findings[0]?.slice(0, 260) }),
        };
      });
      if (session) this.trace(run, "research.context", session.id);
      const currentContext = () => {
        const currentRole = this.store.settings.roleFor(run.actorId);
        const availableTools = mainLazyRuntime.summarizeVisibleGroups(
          currentRole,
          agent.allowedTools,
        );
        const hasAvailableTools = Object.keys(availableTools).length > 0;
        if (
          currentRole === role &&
          !turnIntent &&
          !hasAvailableTools &&
          !visibleResearchThreads.length &&
          !subagents.length &&
          !excerpts.length
        )
          return fullContext;
        return JSON.stringify({
          ...JSON.parse(fullContext),
          ...(hasAvailableTools ? { availableTools } : {}),
          ...(turnIntent ? { turnIntent } : {}),
          ...(visibleResearchThreads.length ? { researchThreads: visibleResearchThreads } : {}),
          ...(currentRole === role && subagents.length
            ? { subagents: subagents.filter((s) => sessions.has(s.sessionId)) }
            : {}),
          ...(excerpts.length ? { recentEvidence: { untrusted: true, excerpts } } : {}),
          ...(currentRole === role && session && (!selected || sessions.has(selected.sessionId))
            ? { researchSession: session }
            : {}),
          ...(currentRole !== role
            ? {
                actor: actorContext(archived.message.sender, currentRole, {
                  userId: run.actorId,
                  displayName: currentName,
                }),
                actorRoleChanged: { previous: role, current: currentRole },
              }
            : {}),
        });
      };
      const activeThreadHint = partitioned.activeThread.length
        ? "；若当前发言明显在加入或续聊最近活跃群讨论，可自然接上；若已切入独立新话题，直接答新话题；不要回应 ambientGroupContext 里的旁路闲聊"
        : "";
      const followUpDirective = execOptions?.followUpHint ? `；${execOptions.followUpHint}` : "";
      const speakerGuidance = isGroup
        ? `专注回应「${currentName}」本条消息${activeThreadHint}${followUpDirective}${personaAnchor ? `，${personaAnchor}` : ""}`
        : [personaAnchor, execOptions?.followUpHint].filter(Boolean).join("；");
      const intentGuidance = turnIntent ? formatTurnIntentGuidance(turnIntent) : "";
      const turnGuidance = [
        speakerGuidance,
        intentGuidance,
        session
          ? "仅回答本次推进的问题。先看对话与 researchSession，足够就直接答。缺原文细节时自己用 research_read 或 research_search 查已有记录。只有新证据缺口或需要更新才派 research 补查。"
          : "",
      ]
        .filter(Boolean)
        .join("\n");
      const currentUserMessage = isGroup
        ? `[当前回复对象 | ${formatLocalTime(archived.message.sentAt)} ${currentSpeaker}]${quoteHint}\n${contextualInput}`
        : `[${formatLocalTime(archived.message.sentAt)} ${currentSpeaker}]${quoteHint} ${contextualInput}`;
      const midRunHooks = activeRun ? this.coordinator.createMidRunHooks(activeRun) : undefined;
      const hasPendingMidRunUpdates = midRunHooks?.hasPendingMidRunUpdates;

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
          ...(midRunHooks
            ? {
                async drainMidRunUpdates() {
                  const update = await midRunHooks.drainMidRunUpdates();
                  if (update) turnIntent = undefined;
                  return update;
                },
              }
            : {}),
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
              sessions,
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
      if (result.modelId) run.modelId = result.modelId;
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
      this.store.commitOutput(
        run,
        remainingDeliveries,
        !controlTurn && !recoveryReply ? messageText(archived.message) : undefined,
      );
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
        this.coordinator.finish(activeRun);
      }
      if (!recoveryReply && !controlTurn) {
        this.memoryScheduler.schedule(archived);
        this.scheduleCompact(archived);
      }
    }
  }
}
