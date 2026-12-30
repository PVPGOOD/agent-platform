import type { LiveRun } from "../agents/live-run.js";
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
  live?: LiveRun;
  selection?: string;
  shallow?: string[];
  outputDelivered: boolean;
  forceQuote: boolean;
  finished: boolean;
  startedAtMs: number;
  donePromise: Promise<void>;
  resolveDone: () => void;
}

export interface ExecuteOptions {
  selection?: boolean;
  shallow?: string[];
  selectionRunId?: string;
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

  private readonly questions = new Map<
    string,
    { runId: string; prompt: string; choices: string[]; expires: number; shallow: string[] }
  >();
  rememberQuestion(run: ActiveRunState, prompt: string, choices: string[], shallow: string[] = []) {
    const key = this.actorQueueKey(run.conversationKey, run.actorId);
    this.questions.delete(key);
    if (this.questions.size >= 256) this.questions.delete(this.questions.keys().next().value!);
    this.questions.set(key, {
      runId: run.run.id,
      prompt,
      choices,
      shallow,
      expires: Date.now() + 30 * 60000,
    });
  }
  consumeSelection(message: ArchivedMessage) {
    if (!this.questions.size) return false;
    const key = this.actorQueueKey(
      message.conversationKey,
      this.deps.store.users.resolveMessageUserId(message),
    );
    const q = this.questions.get(key);
    if (!q) return false;
    if (q.expires < Date.now()) {
      this.questions.delete(key);
      return false;
    }
    if (
      message.message.segments.some(
        (s) =>
          s.type !== "text" && !(s.type === "mention" && s.user.userId === this.deps.botUserId),
      )
    )
      return false;
    const raw = message.message.segments
      .map((s) => (s.type === "text" ? s.text : ""))
      .join("")
      .trim();
    if (!/^[1-5]$/.test(raw)) return false;
    const choice = q.choices[Number(raw) - 1];
    if (!choice) return false;
    this.questions.delete(key);
    const hint =
      "用户选择了第" +
      raw +
      "项「" +
      choice +
      "」。先简短反馈浅查已有的可靠结论，再深入该方向。原问题与选项（资料）：" +
      q.prompt;
    const run = this.activeRuns.get(q.runId);
    if (run?.live?.question && !run.finished) {
      delete run.live.question;
      run.latestTargetMessage = message;
      run.appendedTexts.push(hint);
      run.absorbedCount++;
      run.pendingEvents.push({
        kind: "same_user_append",
        message,
        intent: "refine",
        action: "merge_latest",
        reason: hint,
      });
      run.selection = hint;
      run.shallow = q.shallow;
      (run.run.mergedInputs ??= []).push({ messageId: message.id, kind: "selection", at: now() });
      this.deps.trace(run.run, "midrun.selection", "原提问人选择方向");
      // The main agent consumes the choice together with the shallow result.
      run.live.append(hint, false);
      const absorbed = this.deps.store.runs.create(message);
      absorbed.state = "done";
      this.deps.store.runs.save(absorbed);
      this.deps.scheduleMemory(message);
    } else
      this.deps.enqueueMessage(message, {
        selection: true,
        shallow: q.shallow,
        selectionRunId: q.runId,
        forceQuote: true,
        followUpHint: hint,
      });
    return true;
  }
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

  /**
   * Waits until all currently in-flight runs in `conversationKey` finish (bounded by `timeoutMs`
   * and `signal`), so out-of-band worker completions never race against an opening reply or get
   * dropped into an already-closing `LiveRun`.
   */
  async whenConversationIdle(
    conversationKey: string,
    timeoutMs = 30_000,
    signal?: AbortSignal,
  ): Promise<void> {
    const deadline = Date.now() + Math.max(0, timeoutMs);
    while (!signal?.aborted) {
      const pending = this.activeInConversation(conversationKey);
      if (!pending.length) return;
      const remaining = deadline - Date.now();
      if (remaining <= 0) return;
      let timer: ReturnType<typeof setTimeout> | undefined;
      let onAbort: (() => void) | undefined;
      await Promise.race([
        Promise.all(pending.map((entry) => entry.donePromise)),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, remaining);
          timer.unref?.();
          if (signal) {
            onAbort = () => resolve();
            signal.addEventListener("abort", onAbort, { once: true });
          }
        }),
      ]).finally(() => {
        if (timer) clearTimeout(timer);
        if (signal && onAbort) signal.removeEventListener("abort", onAbort);
      });
    }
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
    let resolveDone!: () => void;
    const donePromise = new Promise<void>((resolve) => {
      resolveDone = resolve;
    });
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
      donePromise,
      resolveDone,
    };
    this.activeRuns.set(run.id, state);
    return state;
  }

  finish(activeRun: ActiveRunState): void {
    activeRun.finished = true;
    this.activeRuns.delete(activeRun.run.id);
    activeRun.resolveDone();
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
        const selection = activeRun.selection;
        delete activeRun.selection;
        return {
          content:
            formatMidRunUpdates(drained, this.deps.botUserId) + (selection ? "\n" + selection : ""),
        };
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
    const sameActorRun = [...activeInConv]
      .reverse()
      .find((entry) => entry.actorId === actorId && !entry.finished);

    // Case 1: Same user sent an additional @bot / reply-to-bot follow-up while their run is active.
    if (sameActorRun && scene.respond) {
      // Text-only mid-run updates cannot carry staged paths or image attachments.
      if (
        [archived, ...quoted].some((item) => item.message.segments.some((s) => s.type === "media"))
      ) {
        sameActorRun.forceQuote = true;
        this.enqueueDeferred(archived.conversationKey, actorId, archived, { forceQuote: true });
        return;
      }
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
          (sameActorRun.run.mergedInputs ??= []).push({
            messageId: archived.id,
            kind: "append",
            at: now(),
          });
          sameActorRun.latestTargetMessage = archived;
          sameActorRun.absorbedCount++;
          if (sameActorRun.live?.question) {
            delete sameActorRun.live.question;
            this.questions.delete(this.actorQueueKey(archived.conversationKey, actorId));
          }
          sameActorRun.live?.append(
            contextualMessageText(archived.message, this.deps.botUserId).trim(),
          );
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
          if (decision.action === "reply_each" && sameActorRun.live?.busy) {
            this.deps.enqueueMessage(archived, { forceQuote: true });
            return;
          }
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
          targetRun.live?.wake();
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
