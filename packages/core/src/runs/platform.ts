import { messageText, now, type MessageEvent } from "@agent-platform/protocol";
import {
  chatAgent,
  finalizeSegments,
  memoryAgent,
  wrapHistoryAssistantSegments,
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
import { createExecution } from "../agents/execution.js";
import {
  assembleContext,
  contextualMessageText,
  formatLocalTime,
  mentionLabel,
  partitionGroupHistory,
} from "../agents/context.js";
import { loadConversationMedia } from "../agents/media.js";
import {
  AUTO_COMPACT_RATIO,
  compactConversationIfNeeded,
  compactConversationNow,
  compactTaintedResearchTurns,
  organizeMemory,
  resolveContextBudget,
  type ManualCompactResult,
} from "../agents/memory.js";
import { agentToolCatalog } from "../agents/tool-catalog.js";
import { decideScene } from "../scene/decide.js";
import { DeliveryQueue, type Transport } from "../delivery/queue.js";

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
  ) {
    this.runner = new AgentRunner(router);
    this.delivery = new DeliveryQueue(store, transport);
  }
  receive(connectorId: string, event: MessageEvent, replay = false): number {
    const message = this.store.archive.ingest(connectorId, event, replay);
    if (message && !message.self && !replay) {
      this.queued.set(message.id, message);
      this.pump();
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
  async idle(): Promise<void> {
    while (this.active.size || this.backgroundTasks.size)
      await Promise.all([...this.active, ...this.backgroundTasks]);
    await this.delivery.idle();
  }
  isIdle(): boolean {
    return (
      !this.queued.size && !this.active.size && !this.backgroundTasks.size && this.delivery.isIdle()
    );
  }
  private scheduleMemoryJob(archived: ArchivedMessage, assistantReply?: string): void {
    if (this.abort.signal.aborted) return;
    if (!this.router().options("memory", memoryAgent.id).length) return;
    const job = (async () => {
      try {
        const configuredMemory = this.configure(memoryAgent);
        const accepted = await organizeMemory(
          this.store,
          this.runner,
          configuredMemory,
          archived,
          this.abort.signal,
          assistantReply,
        );
        this.store.settings.audit("memory.organized", {
          messageId: archived.id,
          accepted,
        });
      } catch {
        if (!this.abort.signal.aborted)
          this.store.settings.audit("memory.organize_failed", { messageId: archived.id });
      }
    })().finally(() => {
      this.backgroundTasks.delete(job);
    });
    this.backgroundTasks.add(job);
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
    const run = this.store.runs.create(archived);
    const recoveryReply = archived.replay === "reply";
    let controlTurn = false;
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
      const makeDelivery = (text: string, withQuote: boolean): DeliveryRecord => {
        const id = crypto.randomUUID();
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
                  ? [{ type: "quote" as const, messageId: archived.message.messageId }]
                  : []),
                { type: "text" as const, text },
              ],
            },
          },
        };
      };
      if (command) {
        run.output = command;
        this.store.commitOutput(run, makeDelivery(command, true));
        await this.delivery.flush(archived.connectorId);
        return;
      }
      const contextBudget = this.contextBudgetTokens();
      const historyTokenBudget = Math.max(8_000, Math.floor(contextBudget * 0.8));
      const compactedThroughId = this.store.memory.compactedThrough(archived.conversationKey);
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
      const configured = this.agent();
      const guardEnabled = this.guardEnabled();
      this.trace(
        run,
        "guard.policy",
        guardEnabled ? "模型审核已启用" : "模型审核已关闭；代码校验仍生效",
      );
      // Main agent stays focused on 256k conversation, memory, local research lookup, platform controls & subagent dispatch.
      const fullCatalog = recoveryReply ? [] : this.tools(configured.id);
      const mainCatalog = fullCatalog.filter(
        (entry) =>
          configured.allowedTools.includes(entry.contract.name) ||
          entry.contract.category === "platform",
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
            const delivery = makeDelivery(segment, totalDelivered === 0);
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
      const formatSpeaker = (sender: ArchivedMessage["message"]["sender"]) => {
        const name = sender.nickname?.trim();
        const uid = sender.userId.trim();
        if (!name || name === uid) return uid;
        return `${name} (uid:${uid.slice(0, 8)})`;
      };
      const isGroup = archived.message.conversation.kind !== "private";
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
      const currentSpeaker = formatSpeaker(archived.message.sender);
      const currentName =
        archived.message.sender.nickname?.trim() || archived.message.sender.userId;
      const personaAnchor = agent.personaName
        ? `以 ${agent.personaName} 自己的口吻回应，遵循互动原则，先完成邀请，再自然发挥。`
        : "";
      const quoteHint = quoted[0]
        ? `\n（引用 ${quoted[0].self ? "你" : formatSpeaker(quoted[0].message.sender)}：「${contextualMessageText(quoted[0].message, this.botUserId).replace(/\s+/g, " ").trim().slice(0, 120)}」）`
        : "";
      const recalledMemory = recoveryReply ? [] : this.store.memory.recall(archived);
      const partitioned = partitionGroupHistory(recent, archived, quoted, this.botUserId);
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
              content: wrapHistoryAssistantSegments(
                `[已压缩联网调研回复${refs}] ${compacted.summary}（如需细节请用 research_read / research_search 回查本地原文）`,
                segmentConfig,
              ),
            });
            continue;
          }
          historyMessages.push({
            role: "assistant",
            content: wrapHistoryAssistantSegments(
              contextualMessageText(item.message, this.botUserId),
              segmentConfig,
            ),
          });
        } else {
          historyMessages.push({
            role: "user",
            content: `[${formatLocalTime(item.message.sentAt)} ${formatSpeaker(item.message.sender)}${formatHistoryTag(item.message)}] ${messageText(item.message)}`,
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
      );
      const activeThreadHint = partitioned.activeThread.length
        ? "；若对方明显是在加入或接续 activeGroupThread 中你刚和群友聊着的话题，自然无缝接上，但绝不回应或插嘴 ambientGroupContext 里的旁路闲聊"
        : "";
      const currentUserMessage = isGroup
        ? `[当前回复对象 | ${formatLocalTime(archived.message.sentAt)} ${currentSpeaker}]${quoteHint}\n（专注回应「${currentName}」本条消息${activeThreadHint}${personaAnchor ? `，${personaAnchor}` : ""}）\n${contextualInput}`
        : `[${formatLocalTime(archived.message.sentAt)} ${currentSpeaker}]${quoteHint}${personaAnchor ? `\n（${personaAnchor}）\n` : " "}${contextualInput}`;

      const result = await this.runner.run(
        agent,
        {
          input: userInput,
          userMessage: recoveryReply
            ? `[离线期间的最后一次呼叫 | ${formatLocalTime(archived.message.sentAt)} ${currentSpeaker}]${quoteHint}\n${contextualInput}\n\n[平台恢复在线] 现在只发一条简短的上线回应。若接话，只呼应当时在聊什么；不要提出问题、给建议或承诺接手。`
            : currentUserMessage,
          ...(media.attachments.length ? { attachments: media.attachments } : {}),
          context: fullContext,
          signal: this.abort.signal,
          toolUseLimits: new Map([["agent_delegate", 2]]),
          ...(onSegment ? { onSegment } : {}),
          messages: historyMessages,
          execution: createExecution(
            this.store,
            this.runner,
            archived,
            run.id,
            run.actorId,
            role,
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
          remainingDeliveries.push(makeDelivery(segment, totalDelivered === 0));
          totalDelivered++;
        }
      } else {
        remainingDeliveries.push(makeDelivery(cleanOutput, true));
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
      if (!recoveryReply && !controlTurn) {
        this.scheduleMemoryJob(archived, run.output);
        this.scheduleCompact(archived);
      }
    }
  }
}
