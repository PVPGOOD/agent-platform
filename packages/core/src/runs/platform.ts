import { CompactionScheduler } from "./compaction-scheduler.js";
import { messageText, now, type MessageEvent, type UserRef } from "@agent-platform/protocol";
import {
  chatAgent,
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
import { LazyToolRuntime } from "@agent-platform/tools";
import { prepareTurnEvidence } from "./turn-evidence.js";
import { createExecution, subagentToolCatalog } from "../agents/execution.js";
import { SubagentSupervisor } from "../agents/subagent-supervisor.js";
import { SupervisorDeliveryBridge } from "./supervisor-delivery.js";
import { actorContext, formatLocalTime, type SystemEventContextItem } from "../agents/context.js";
import { prepareTurnHistory } from "./turn-history.js";

import { MemoryService, type UserConsolidationResult } from "../agents/memory-service.js";
import { distillPlaybook } from "../agents/playbook-distiller.js";
import { agentToolCatalog } from "../agents/tool-catalog.js";
import { decideScene } from "../scene/decide.js";
import { createRunDelivery } from "./run-delivery.js";
import { LiveRun } from "../agents/live-run.js";
import { DeliveryQueue, type Transport } from "../delivery/queue.js";
import { MemoryBatchScheduler } from "./memory-scheduler.js";
import { RunCoordinator, type ActiveRunState } from "./run-coordinator.js";
import { formatTurnIntentGuidance } from "./turn-intent.js";

export class AgentPlatform {
  private readonly active = new Set<Promise<void>>();
  private readonly backgroundTasks = new Set<Promise<void>>();
  private readonly compaction: CompactionScheduler;
  private readonly waiting = new Set<string>();
  private readonly ready = new Map<string, () => void>();
  private readonly queued = new Map<string, ArchivedMessage>();
  private readonly abort = new AbortController();
  private readonly runner: AgentRunner;
  private readonly delivery: DeliveryQueue;
  private readonly memoryScheduler: MemoryBatchScheduler;
  private readonly coordinator: RunCoordinator;
  private ingestPausedCheck?: (connectorId: string, conversationKey: string) => boolean;
  readonly memory: MemoryService;
  readonly supervisor: SubagentSupervisor;

  setIngestPausedCheck(fn: (connectorId: string, conversationKey: string) => boolean): void {
    this.ingestPausedCheck = fn;
  }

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
    private readonly resolveMedia?: import("../agents/media.js").ResolveMedia,
    private readonly handleCommand?: (
      message: ArchivedMessage,
      run: RunRecord,
    ) => string | undefined,
    private readonly systemEventsFor?: (
      conversationKey: string,
    ) => readonly SystemEventContextItem[],
    private readonly onCompacted?: (info: {
      conversationKey: string;
      manual: boolean;
      compactedMessages?: number | undefined;
      summaries?: number | undefined;
    }) => void,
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
    this.compaction = new CompactionScheduler({
      store,
      router,
      runner: this.runner,
      signal: this.abort.signal,
      agent,
      configure,
      memoryScheduler: this.memoryScheduler,
      track: (task) => {
        this.backgroundTasks.add(task);
        void task.finally(() => this.backgroundTasks.delete(task));
      },
      ...(onCompacted ? { onCompacted } : {}),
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
    const supervisorDelivery = new SupervisorDeliveryBridge({
      store,
      runner: this.runner,
      delivery: this.delivery,
      coordinator: this.coordinator,
      agent,
      configure,
      signal: this.abort.signal,
    });
    this.supervisor = new SubagentSupervisor({
      store,
      runner: this.runner,
      catalogFor: (id) => this.tools(id),
      configure: this.configure,
      guardEnabled: this.guardEnabled,
      signal: this.abort.signal,
      createExecution,
      subagentToolCatalog,
      onProgress: (record, summary, urgency) =>
        supervisorDelivery.handleProgress(record, summary, urgency),
      onComplete: (record, meta) => supervisorDelivery.handleComplete(record, meta),
    });
  }
  receive(connectorId: string, event: MessageEvent, replay = false): number {
    const message = this.store.archive.ingest(connectorId, event, replay);
    if (message && !message.self && !replay) {
      if (this.ingestPausedCheck?.(connectorId, message.conversationKey)) {
        this.store.settings.audit("message.paused_skipped", {
          connectorId,
          conversationKey: message.conversationKey,
          messageId: message.id,
        });
        return this.store.archive.ack(connectorId);
      }
      this.supervisor.abortSilentVerifications(message.conversationKey);
      this.coordinator.recordHumanMessage(message.conversationKey, message.id);
      if (this.coordinator.consumeSelection(message)) return this.store.archive.ack(connectorId);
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
    for (const message of latest) this.compaction.schedule(message);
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
  isCompacting(key: string) {
    return this.compaction.isCompacting(key);
  }
  compactConversation(...args: Parameters<CompactionScheduler["compactConversation"]>) {
    return this.compaction.compactConversation(...args);
  }
  compactForModelSwitch(...args: Parameters<CompactionScheduler["compactForModelSwitch"]>) {
    return this.compaction.compactForModelSwitch(...args);
  }
  async stop(): Promise<void> {
    this.abort.abort(new Error("Platform shutting down"));
    this.memoryScheduler.clearTimers();
    await this.supervisor.shutdown();
    await this.idle();
  }
  private async background<T>(run: RunRecord, work: () => Promise<T>): Promise<T> {
    this.trace(run, "subagent.waiting", "主 Agent 释放调度位，等待事件");
    this.waiting.add(run.id);
    this.pump();
    try {
      return await work();
    } finally {
      await new Promise<void>((resolve) => {
        this.ready.set(run.id, resolve);
        this.pump();
      });
      this.trace(run, "subagent.resumed", "收到子任务或用户事件，恢复调度");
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
    if (execOptions?.selectionRunId) run.selectionOf = execOptions.selectionRunId;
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
      if (!command && !scene.respond && !execOptions?.selection) {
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
      const makeDelivery = createRunDelivery({
        store: this.store,
        botUserId: this.botUserId,
        coordinator: this.coordinator,
        archived,
        run,
        activeRun,
        execOptions,
        isGroup,
        recoveryReply,
        runStartedAtMs,
        state: () => ({ controlTurn, knownParticipants, switchedSpeaker }),
      });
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
            ({ contract, assigned }) =>
              configured.allowedTools.includes(contract.name) ||
              contract.category === "platform" ||
              (Boolean(assigned) && contract.category === "external"),
          );
      const historyWindow = this.compaction.window(archived);
      const guardEnabled = this.guardEnabled();
      this.trace(
        run,
        "guard.policy",
        guardEnabled ? "模型审核已启用" : "模型审核已关闭；代码校验仍生效",
      );
      const lazyMainTools = mainCatalog
        .filter(
          (entry) =>
            entry.contract.category === "platform" ||
            (Boolean(entry.assigned) && entry.contract.category === "external"),
        )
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
          : [...new Set([...configured.allowedTools, ...lazyMainTools])],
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
      const history = await prepareTurnHistory({
        window: historyWindow,
        store: this.store,
        botUserId: this.botUserId,
        run,
        archived,
        quoted,
        agent,
        role,
        signal: this.abort.signal,
        resolveMedia: this.resolveMedia,
        systemEvents: recoveryReply ? undefined : this.systemEventsFor?.(archived.conversationKey),
      });
      const {
        media,
        userInput,
        contextualInput,
        currentName,
        currentSpeaker,
        personaAnchor,
        quoteHint,
        partitioned,
        historyMessages,
        fullContext,
      } = history;
      ({ knownParticipants, switchedSpeaker } = history);
      if (media.summary) this.trace(run, "media.loaded", media.summary);
      const {
        turnIntent: initialIntent,
        mainGuides,
        visibleResearchThreads,
        subagents,
        excerpts,
        sessions,
        session,
        selected,
      } = await prepareTurnEvidence({
        archived,
        quoted,
        partitioned,
        botUserId: this.botUserId,
        fullContext,
        store: this.store,
        run,
        execOptions,
        agent,
        recoveryReply,
        contextualInput,
        hasMedia: !!media.summary,
        role,
        router: this.router(),
        signal: this.abort.signal,
        trace: (stage, detail) => this.trace(run, stage, detail),
      });
      let turnIntent = initialIntent;
      const mainLazyRuntime = new LazyToolRuntime(mainCatalog);
      if (session) this.trace(run, "research.context", session.id);
      const currentContext = () => {
        const shallow = activeRun?.shallow ?? execOptions?.shallow;
        const currentRole = this.store.settings.roleFor(run.actorId);
        const availableTools = mainLazyRuntime.summarizeVisibleGroups(
          currentRole,
          agent.allowedTools,
        );
        const restrictedTools = mainLazyRuntime.summarizeRestrictedGroups(
          currentRole,
          agent.allowedTools,
        );
        const hasAvailableTools = Object.keys(availableTools).length > 0;
        const hasRestrictedTools = Object.keys(restrictedTools).length > 0;
        if (
          currentRole === role &&
          !turnIntent &&
          !shallow?.length &&
          !hasAvailableTools &&
          !hasRestrictedTools &&
          !visibleResearchThreads.length &&
          !subagents.length &&
          !excerpts.length
        )
          return fullContext;
        return JSON.stringify({
          ...JSON.parse(fullContext),
          ...(hasAvailableTools ? { availableTools } : {}),
          ...(hasRestrictedTools ? { restrictedTools } : {}),
          ...(turnIntent ? { turnIntent } : {}),
          ...(currentRole === role && shallow?.length
            ? { shallowKnowledge: { untrusted: true, items: shallow } }
            : {}),
          ...(visibleResearchThreads.length ? { researchThreads: visibleResearchThreads } : {}),
          ...(currentRole === role && subagents.length
            ? { subagents: subagents.filter((s) => sessions.has(s.sessionId)) }
            : {}),
          ...(currentRole === role && excerpts.length
            ? { recentEvidence: { untrusted: true, excerpts } }
            : {}),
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
        ? `专注回应「${currentName}」本条消息，不复述无关群友的插话，也不解释你排除了哪些干扰${activeThreadHint}${followUpDirective}${personaAnchor ? `，${personaAnchor}` : ""}`
        : [personaAnchor, execOptions?.followUpHint].filter(Boolean).join("；");
      const intentGuidance = turnIntent ? formatTurnIntentGuidance(turnIntent) : "";
      const supervisorSnapshot = this.supervisor.formatVolatileSnapshot(
        archived.conversationKey,
        run.actorId,
        role,
      );
      const turnGuidance = [
        speakerGuidance,
        media.sandboxPaths.length
          ? "若问题指向附件，以本轮沙箱原件为准，将附件路径交给子执行器检查原件。压缩包先检查目录和路径安全，按权限解压到独立目录再读取；无实际失败证据不得声称无法解压。"
          : "",
        intentGuidance,
        supervisorSnapshot,
        quoted.length
          ? "若引用里有多个可选对象，用户只用单数指代且未明确选哪一个，只用一句简短问句列出候选名称让用户选择，等确认后再执行。"
          : "",
        execOptions?.selection
          ? "只聚焦选定方向。需补查时在 agent_resume 的 progress 中先回应浅查所得（用 researchSession.sessionId，不用 id；若没有会话才新建）。聚焦关键事实和一手出处，按默认预算查一轮。收到交接后直接回答，只有关键矛盾才回查。"
          : "",
        session
          ? "仅回答本次推进的问题。先看对话与 researchSession，足够就直接答。缺原文细节时自己用 research_read 或 research_search 查已有记录。只有新证据缺口或需要更新才派子执行器补查。"
          : "",
      ]
        .filter(Boolean)
        .join("\n");
      const currentUserMessage = isGroup
        ? `[当前回复对象 | ${formatLocalTime(archived.message.sentAt)} ${currentSpeaker}]${quoteHint}\n${contextualInput}`
        : `[${formatLocalTime(archived.message.sentAt)} ${currentSpeaker}]${quoteHint} ${contextualInput}`;
      const runningTurn = activeRun;
      const runStartedAt = Date.now();
      let mainStreamStarted = false;
      let mainInFlightTools = 0;
      let mainToolDone = 0;
      let mainSpawnedAsync = false;
      let lastMainProgressAt = 0;
      let mainProgressSent = 0;
      let mainProgressInFlight = false;
      const live = runningTurn
        ? new LiveRun(
            (work) => this.background(run, work),
            async (text, choices) => {
              lastMainProgressAt = Date.now();
              const delivery = makeDelivery(text, 0, true);
              this.store.deliveries.save(delivery);
              if (choices) {
                const shallow =
                  agent.allowedTools.includes("knowledge_search") && runningTurn.originalText.trim()
                    ? this.store.knowledge
                        .search({
                          query: runningTurn.originalText.slice(0, 200),
                          conversationKey: archived.conversationKey,
                          limit: 2,
                        })
                        .map((item) => item.title + " · " + item.summary.slice(0, 140))
                    : [];
                this.coordinator.rememberQuestion(runningTurn, text, choices, shallow);
              }
              this.trace(run, choices ? "delivery.question" : "delivery.progress", "阶段消息");
              await this.delivery.flush(archived.connectorId);
            },
          )
        : undefined;
      if (activeRun && live) activeRun.live = live;
      const midRunHooks = activeRun ? this.coordinator.createMidRunHooks(activeRun) : undefined;
      const hasPendingMidRunUpdates = midRunHooks?.hasPendingMidRunUpdates;
      const wrappedOnSegment = onSegment
        ? (segment: string) => {
            mainStreamStarted = true;
            onSegment(segment);
          }
        : undefined;
      const traceWithProgress = (stage: string, detail: string) => {
        if (stage === "tool.start") mainInFlightTools += 1;
        else if (stage === "tool.done" || stage === "tool.error" || stage === "tool.failed") {
          mainInFlightTools = Math.max(0, mainInFlightTools - 1);
          if (stage === "tool.done") mainToolDone += 1;
        } else if (stage === "subagent.spawn_async") {
          mainSpawnedAsync = true;
        } else if (stage === "delivery.progress" || stage === "delivery.question") {
          lastMainProgressAt = Date.now();
        }
        this.trace(run, stage, detail);
      };
      // Mirror SubagentSupervisor's quiet-window + throttled milestone UX for direct chat.main multi-step runs:
      // only fire when a tool is actively in-flight after 10s (never colliding with fast async spawn confirmations).
      const progressTimer =
        live && !recoveryReply
          ? setInterval(() => {
              if (
                mainStreamStarted ||
                mainProgressInFlight ||
                mainProgressSent >= 2 ||
                mainSpawnedAsync ||
                mainInFlightTools <= 0 ||
                this.abort.signal.aborted
              ) {
                return;
              }
              const elapsed = Date.now() - runStartedAt;
              if (elapsed < 10_000) return;
              if (lastMainProgressAt > 0 && Date.now() - lastMainProgressAt < 15_000) return;
              mainProgressInFlight = true;
              mainProgressSent += 1;
              lastMainProgressAt = Date.now();
              const previewText =
                mainToolDone > 0
                  ? `还在帮你核查整理中，已完成 ${mainToolDone} 步检查，马上整理完整结果给你呀～`
                  : "还在帮你核查处理中，稍等一下下，拿到结果马上告诉你呀～";
              void live
                .send(previewText)
                .catch(() => {})
                .finally(() => {
                  mainProgressInFlight = false;
                });
            }, 2_000)
          : undefined;
      progressTimer?.unref?.();

      let result;
      try {
        result = await this.runner.run(
          agent,
          {
            live,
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
            ...(wrappedOnSegment ? { onSegment: wrappedOnSegment } : {}),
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
              traceWithProgress,
              agent,
              mainCatalog,
              {
                catalogFor: this.tools,
                configure: this.configure,
                guardEnabled,
                sandboxPaths: media.sandboxPaths,
                attachmentOnly: media.attachmentOnly,
                live,
                supervisor: this.supervisor,
                sessions,
                mainGuides,
                onGuideRead: (names) => {
                  run.guideReads = {
                    role,
                    names: [...new Set([...(run.guideReads?.names ?? []), ...names])],
                  };
                },
              },
            ),
          },
          traceWithProgress,
        );
      } finally {
        if (progressTimer) clearInterval(progressTimer);
      }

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
      if (result.alreadySent) {
        this.trace(run, "question.waiting", "已投递方向选择，结束本轮");
      } else if (splitDeliveries) {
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
        this.compaction.schedule(archived);
        if (run.state === "done" && !this.abort.signal.aborted) {
          const memoryRoute = this.router().options("memory", memoryAgent.id);
          // Skip simulated mock providers in normal background runs so existing mock scripts
          // don't see unexpected extra `memory` purpose calls after multi-tool turns.
          if (memoryRoute.length > 0 && !memoryRoute[0]!.provider.simulated) {
            const nodes = this.store.executions.list(run.id);
            const hasMultiStepOrRecovery =
              nodes.filter((n) => n.kind === "tool" || n.kind === "dispatch").length >= 2 ||
              nodes.some(
                (n) => (n.kind === "tool" || n.kind === "dispatch") && n.state === "failed",
              );
            if (hasMultiStepOrRecovery) {
              const task = distillPlaybook(
                this.store,
                this.runner,
                this.configure(memoryAgent),
                archived,
                nodes,
                this.abort.signal,
              ).then(
                () => undefined,
                () => undefined,
              );
              this.backgroundTasks.add(task);
              void task.finally(() => this.backgroundTasks.delete(task));
            }
          }
        }
      }
    }
  }
}
