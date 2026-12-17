import type { ModelRouter } from "@agent-platform/models";
import { now, type UserRef } from "@agent-platform/protocol";
import type { ArchivedMessage, PlatformStore, RunRecord } from "@agent-platform/store";
import { contextualMessageText } from "../agents/context.js";
import { decideScene } from "../scene/decide.js";
import {
  classifyBystanderJoin,
  classifySameUserFollowUp,
  formatMidRunUpdates,
  type ActiveRunTopicSnapshot,
  type MidRunEvent,
} from "./midrun.js";

export interface ActiveRunState {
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

export interface ExecuteOptions {
  forceQuote?: boolean;
  followUpHint?: string;
}

export interface RunCoordinatorDeps {
  store: PlatformStore;
  router: () => ModelRouter;
  botUserId: string;
  signal: AbortSignal;
  quotesFor: (archived: ArchivedMessage) => ArchivedMessage[];
  trace: (run: RunRecord, stage: string, detail: string) => void;
  enqueueMessage: (message: ArchivedMessage, options?: ExecuteOptions) => void;
  scheduleMemory: (archived: ArchivedMessage) => void;
}

/**
 * Coordinates concurrent incoming messages against in-flight runs in the same conversation
 * (same-user follow-up coalescing/deferral and group bystander join detection).
 */
export class RunCoordinator {
  private readonly activeRuns = new Map<string, ActiveRunState>();
  private readonly deferredByActor = new Map<
    string,
    { message: ArchivedMessage; options: ExecuteOptions }[]
  >();
  private readonly executeOptions = new Map<string, ExecuteOptions>();
  private readonly latestHumanMessageByConv = new Map<string, string>();

  constructor(private readonly deps: RunCoordinatorDeps) {}

  recordHumanMessage(conversationKey: string, messageId: string): void {
    this.latestHumanMessageByConv.set(conversationKey, messageId);
  }

  latestHumanMessageId(conversationKey: string): string | undefined {
    return this.latestHumanMessageByConv.get(conversationKey);
  }

  activeInConversation(conversationKey: string): ActiveRunState[] {
    return [...this.activeRuns.values()].filter(
      (entry) => entry.conversationKey === conversationKey && !entry.finished,
    );
  }

  setExecuteOptions(messageId: string, options: ExecuteOptions): void {
    this.executeOptions.set(messageId, options);
  }

  consumeExecuteOptions(messageId: string): ExecuteOptions | undefined {
    const options = this.executeOptions.get(messageId);
    this.executeOptions.delete(messageId);
    return options;
  }

  register(
    run: RunRecord,
    archived: ArchivedMessage,
    isGroup: boolean,
    startedAtMs: number,
    forceQuote: boolean,
  ): ActiveRunState {
    const state: ActiveRunState = {
      run,
      conversationKey: archived.conversationKey,
      actorId: run.actorId,
      speakerName: archived.message.sender.nickname?.trim() || archived.message.sender.userId,
      triggerMessage: archived,
      latestTargetMessage: archived,
      isGroup,
      originalText: contextualMessageText(archived.message, this.deps.botUserId).trim(),
      appendedTexts: [],
      absorbedCount: 0,
      pendingEvents: [],
      pendingClassifications: new Set(),
      joinedMembers: [],
      outputDelivered: false,
      forceQuote,
      finished: false,
      startedAtMs,
    };
    this.activeRuns.set(run.id, state);
    return state;
  }

  finish(activeRun: ActiveRunState): void {
    activeRun.finished = true;
    this.activeRuns.delete(activeRun.run.id);
    const queueKey = this.actorQueueKey(activeRun.conversationKey, activeRun.actorId);
    const deferred = this.deferredByActor.get(queueKey);
    if (deferred?.length) {
      const next = deferred.shift()!;
      if (!deferred.length) this.deferredByActor.delete(queueKey);
      this.deps.enqueueMessage(next.message, next.options);
    }
  }

  createMidRunHooks(activeRun: ActiveRunState) {
    return {
      hasPendingMidRunUpdates: () =>
        activeRun.pendingEvents.length > 0 || activeRun.pendingClassifications.size > 0,
      drainMidRunUpdates: async () => {
        while (activeRun.pendingClassifications.size > 0) {
          await Promise.all([...activeRun.pendingClassifications]);
        }
        if (!activeRun.pendingEvents.length) return null;
        const drained = activeRun.pendingEvents.splice(0, activeRun.pendingEvents.length);
        return { content: formatMidRunUpdates(drained, this.deps.botUserId) };
      },
    };
  }

  async coordinateIncoming(
    archived: ArchivedMessage,
    activeInConv: ActiveRunState[],
  ): Promise<void> {
    const quoted = this.deps.quotesFor(archived);
    const scene = decideScene(
      archived.message,
      this.deps.botUserId,
      quoted.some((m) => m.self),
    );
    const actorId = this.deps.store.users.resolveMessageUserId(archived);
    const sameActorRun = activeInConv.find((entry) => entry.actorId === actorId && !entry.finished);

    // Case 1: Same user sent an additional @bot / reply-to-bot follow-up while their run is active.
    if (sameActorRun && scene.respond) {
      let resolveDone!: () => void;
      const pending = new Promise<void>((resolve) => {
        resolveDone = resolve;
      });
      sameActorRun.pendingClassifications.add(pending);
      try {
        const decision = await classifySameUserFollowUp(
          this.deps.router(),
          this.snapshotOf(sameActorRun),
          archived,
          this.deps.botUserId,
          this.deps.signal,
          (event) => this.deps.store.usage.record(event),
        );
        if (
          !sameActorRun.finished &&
          !sameActorRun.outputDelivered &&
          decision.action === "merge_latest"
        ) {
          const absorbedRun = this.deps.store.runs.create(archived);
          absorbedRun.state = "done";
          absorbedRun.trace.push({
            stage: "coalesce.absorbed",
            at: now(),
            detail: `已并入进行中的 Run ${sameActorRun.run.id}（${decision.intent} -> merge_latest）：${decision.reason}`,
          });
          this.deps.store.runs.save(absorbedRun);
          sameActorRun.latestTargetMessage = archived;
          sameActorRun.absorbedCount++;
          sameActorRun.appendedTexts.push(
            contextualMessageText(archived.message, this.deps.botUserId).trim(),
          );
          sameActorRun.pendingEvents.push({
            kind: "same_user_append",
            message: archived,
            intent: decision.intent,
            action: decision.action,
            reason: decision.reason,
          });
          this.deps.trace(
            sameActorRun.run,
            "midrun.append_merged",
            `吸收同用户追加消息（${decision.intent} -> merge_latest）：${decision.reason}`,
          );
          this.deps.scheduleMemory(archived);
          return;
        }
        if (!sameActorRun.finished) {
          if (decision.action === "reply_each" && !sameActorRun.outputDelivered) {
            sameActorRun.forceQuote = true;
            this.deps.trace(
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
        this.deps.enqueueMessage(archived, { forceQuote: true });
        return;
      } finally {
        sameActorRun.pendingClassifications.delete(pending);
        resolveDone();
      }
    }

    // Case 2: Another group member spoke without @bot (and without @other-human) during an active run.
    const mentions = archived.message.segments.filter((s) => s.type === "mention");
    const mentionsOtherHuman = mentions.some((s) => s.user.userId !== this.deps.botUserId);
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
          this.deps.router(),
          this.snapshotOf(targetRun),
          archived,
          this.deps.botUserId,
          this.deps.signal,
          (event) => this.deps.store.usage.record(event),
        );
        const bystanderName =
          archived.message.sender.nickname?.trim() || archived.message.sender.userId;
        if (
          decision.relevant &&
          decision.wantsToJoin &&
          !targetRun.finished &&
          !targetRun.outputDelivered
        ) {
          const bystanderRole = this.deps.store.settings.role(archived.message);
          const joinRun = this.deps.store.runs.create(archived);
          joinRun.state = "done";
          joinRun.trace.push({
            stage: "midrun.bystander_join",
            at: now(),
            detail: `与进行中的 Run ${targetRun.run.id} 话题相关且有加入意向（${decision.reason}），已并入一并回应`,
          });
          this.deps.store.runs.save(joinRun);
          targetRun.joinedMembers.push(archived.message.sender);
          targetRun.pendingEvents.push({
            kind: "bystander_join",
            message: archived,
            role: bystanderRole,
            reason: decision.reason,
          });
          this.deps.trace(
            targetRun.run,
            "midrun.bystander_join",
            `群友 ${bystanderName} 加入当前话题：${decision.reason}`,
          );
          this.deps.scheduleMemory(archived);
          return;
        }
        if (!targetRun.finished && decision.usedModel) {
          this.deps.trace(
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
    this.deps.enqueueMessage(archived);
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
}
