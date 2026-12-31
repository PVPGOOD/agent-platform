import { hasRole, now, type Role } from "@agent-platform/protocol";
import {
  delegationTemplates,
  resolveTemplateAlias,
  type AgentDefinition,
} from "@agent-platform/domains";
import type { ModelMessage } from "@agent-platform/models";
import type {
  ArchivedMessage,
  SupervisedWorkerMilestone,
  SupervisedWorkerRecord,
} from "@agent-platform/store";
import { ToolPolicyError } from "@agent-platform/tools";
import type { ProgressTriggerReason } from "../runs/progress-state-machine.js";
import type { SteeringUrgency } from "../runs/steering.js";
import { WorkerControl, type LiveRun } from "./live-run.js";
import { MemoryService } from "./memory-service.js";
import {
  executeSupervisorControl,
  type SupervisorControlContext,
} from "./supervisor-control.js";
import {
  SUPERVISOR_LIMITS,
  SubagentResultStatus,
  WorkerMode,
  WorkerStatus,
  WorkerTier,
  ProgressTriggerReasonEnum,
} from "./supervisor-enums.js";
import { executeSoftSyncSpawn, formatInlineWorkerResult } from "./supervisor-soft-sync.js";
import {
  canManageRecord,
  DEFAULT_MAX_ACTIVE_ASYNC_PER_CONVERSATION,
  DEFAULT_PROGRESS_THROTTLE_MS,
  DEFAULT_SHORT_TASK_QUIET_MS,
  DEFAULT_SOFT_SYNC_GRACE_MS,
  isTerminalStatus,
  summarizeRecord,
  VOLATILE_RECENT_WINDOW_MS,
  type ActiveWorkerEntry,
  type LaunchWorkerOptions,
  type SpawnExecutionContext,
  type SubagentControlRequest,
  type SubagentSpawnRequest,
  type SubagentSupervisorDeps,
} from "./supervisor-types.js";
import { executeSupervisedWorker } from "./supervisor-worker-executor.js";
import { TaskEvidence } from "./task-evidence.js";

export {
  DEFAULT_MAX_ACTIVE_ASYNC_PER_CONVERSATION,
  DEFAULT_PROGRESS_THROTTLE_MS,
  DEFAULT_SHORT_TASK_QUIET_MS,
  DEFAULT_SOFT_SYNC_GRACE_MS,
  type SpawnExecutionContext,
  type SubagentControlRequest,
  type SubagentSpawnRequest,
  type SubagentSupervisorDeps,
} from "./supervisor-types.js";

interface AsyncBatchState {
  workerIds: string[];
  outcomes: Map<string, { record: SupervisedWorkerRecord; deliverable: boolean }>;
  delivered: boolean;
}

/**
 * Conversation-scoped cross-run Subagent supervisor.
 * Coordinates async worker lifecycles, SQLite persistence, throttled progress,
 * declarative `dependsOn` fan-out -> join, `fast -> heavy` relays, and NL control.
 */
export class SubagentSupervisor {
  private readonly active = new Map<string, ActiveWorkerEntry>();
  private readonly batches = new Map<string, AsyncBatchState>();
  private readonly warmTranscripts = new Map<
    string,
    { messages: ModelMessage[]; updatedAt: number }
  >();
  private readonly supervisorAbort = new AbortController();
  private readonly rootSignal: AbortSignal;
  private readonly memoryService: MemoryService;
  private readonly maxActiveAsync: number;
  private readonly progressThrottleMs: number;
  private readonly shortTaskQuietMs: number;
  private readonly softSyncGraceMs: number;

  constructor(private readonly deps: SubagentSupervisorDeps) {
    this.rootSignal = AbortSignal.any([deps.signal, this.supervisorAbort.signal]);
    this.memoryService = new MemoryService(deps.store);
    this.maxActiveAsync =
      deps.maxActiveAsyncPerConversation ?? DEFAULT_MAX_ACTIVE_ASYNC_PER_CONVERSATION;
    this.progressThrottleMs = deps.progressThrottleMs ?? DEFAULT_PROGRESS_THROTTLE_MS;
    this.shortTaskQuietMs = deps.shortTaskQuietMs ?? DEFAULT_SHORT_TASK_QUIET_MS;
    this.softSyncGraceMs = deps.softSyncGraceMs ?? DEFAULT_SOFT_SYNC_GRACE_MS;
    deps.store.subagents.markOrphanedInterrupted(now());
  }

  activeAsyncCount(conversationKey: string): number {
    let count = 0;
    for (const entry of this.active.values()) {
      if (
        entry.record.conversationKey === conversationKey &&
        entry.record.mode === WorkerMode.Async &&
        !isTerminalStatus(entry.record.status)
      ) {
        count++;
      }
    }
    return count;
  }

  spawnAsync(request: SubagentSpawnRequest, ctx: SpawnExecutionContext) {
    const canonicalTier =
      resolveTemplateAlias(request.tier) === WorkerTier.Heavy ? WorkerTier.Heavy : WorkerTier.Fast;
    const template = delegationTemplates(ctx.parentAgent.id).find(
      (entry) => entry.template === canonicalTier,
    );
    if (!template) throw new ToolPolicyError("Subagent tier not authorized");

    const tasks = this.deduplicateTasks(request.tasks);
    const activeCount = this.activeAsyncCount(ctx.archived.conversationKey);
    if (activeCount + tasks.length > this.maxActiveAsync) {
      return {
        status: SubagentResultStatus.LimitReached,
        activeCount,
        maxActive: this.maxActiveAsync,
        gap: `当前会话活跃异步子任务已达上限（${activeCount}/${this.maxActiveAsync}），请等待完成或先通过 subagent_control 取消/收尾旧任务。`,
      };
    }

    const dependsOn = [...new Set(request.dependsOn ?? [])];
    for (const depId of dependsOn) {
      const dep = this.lookupRecord(depId);
      if (!dep || !canManageRecord(dep, ctx.archived.conversationKey, ctx.actorId, ctx.role)) {
        return {
          status: SubagentResultStatus.Unavailable,
          gap: `上游依赖任务 ${depId} 不存在或无权引用`,
        };
      }
    }
    if (request.handoffFrom) {
      const fromTask = this.lookupRecord(request.handoffFrom);
      const fromSession = ctx.sessions?.get(request.handoffFrom);
      const authorizedTask =
        fromTask && canManageRecord(fromTask, ctx.archived.conversationKey, ctx.actorId, ctx.role);
      const authorizedSession = fromSession && fromSession.role === ctx.role;
      if (!authorizedTask && !authorizedSession) {
        return {
          status: SubagentResultStatus.Unavailable,
          gap: `前序交接任务 ${request.handoffFrom} 不存在或无权引用`,
        };
      }
    }

    const batchId =
      request.mode === WorkerMode.Async && tasks.length > 1 ? crypto.randomUUID() : undefined;
    // Multi-target parallel fan-out gathers objective facts per target and delivers them together
    // to the global main agent; never multiply N targets into 2N per-branch fast->heavy relays.
    const effectivePipeline = tasks.length > 1 ? undefined : request.pipeline;
    if (batchId) this.createBatch(batchId);

    const spawned: ReturnType<typeof summarizeRecord>[] = [];
    for (const [taskIndex, task] of tasks.entries()) {
      const workerId = crypto.randomUUID();
      if (batchId) this.addBatchMember(batchId, workerId);
      const timestamp = now();
      const initialStatus = dependsOn.length > 0 ? WorkerStatus.Queued : WorkerStatus.Running;
      const record: SupervisedWorkerRecord = {
        workerId,
        conversationKey: ctx.archived.conversationKey,
        connectorId: ctx.archived.connectorId,
        actorId: ctx.actorId,
        role: ctx.role,
        runId: ctx.runId,
        tier: canonicalTier,
        mode: request.mode,
        status: initialStatus,
        task,
        toolGroups: request.toolGroups ?? [],
        skills: request.skills ?? [],
        dependsOn,
        ...(request.handoffFrom ? { handoffFrom: request.handoffFrom } : {}),
        ...(effectivePipeline ? { pipeline: effectivePipeline } : {}),
        milestones: [],
        startedAt: timestamp,
        updatedAt: timestamp,
      };
      this.deps.store.subagents.upsertTask(record);
      const entry = this.launchWorker(record, {
        archived: ctx.archived,
        parentAgent: ctx.parentAgent,
        parentNodeId: ctx.toolContext.traceParentId ?? null,
        sandboxPaths: ctx.sandboxPaths,
        sessions: ctx.sessions,
        initialReply: request.initialReply,
        batchId,
        batchTasks: tasks,
        taskIndex,
        budget: request.budget,
      });
      ctx.trace?.(
        "subagent.spawn_async",
        JSON.stringify({
          workerId,
          tier: canonicalTier,
          mode: request.mode,
          status: initialStatus,
          ...(dependsOn.length ? { dependsOn } : {}),
          ...(effectivePipeline ? { pipeline: effectivePipeline } : {}),
        }),
      );
      spawned.push(summarizeRecord(record, entry));
    }

    return { status: SubagentResultStatus.Accepted, mode: request.mode, workers: spawned };
  }

  async spawnSoftSync(
    request: SubagentSpawnRequest,
    ctx: SpawnExecutionContext,
    graceMs = this.softSyncGraceMs,
  ) {
    return executeSoftSyncSpawn(
      {
        deps: this.deps,
        deduplicateTasks: (tasks) => this.deduplicateTasks(tasks),
        lookupRecord: (id) => this.lookupRecord(id),
        createBatch: (batchId) => this.createBatch(batchId),
        addBatchMember: (batchId, workerId) => this.addBatchMember(batchId, workerId),
        recordBatchOutcome: (batchId, workerId, record, deliverable) => {
          this.batches.get(batchId)?.outcomes.set(workerId, { record, deliverable });
        },
        deleteBatch: (batchId) => {
          this.batches.delete(batchId);
        },
        launchWorker: (record, opts) => this.launchWorker(record, opts),
      },
      request,
      ctx,
      graceMs,
    );
  }

  private createBatch(batchId: string): void {
    this.batches.set(batchId, {
      workerIds: [],
      outcomes: new Map(),
      delivered: false,
    });
  }

  private addBatchMember(batchId: string, workerId: string): void {
    this.batches.get(batchId)?.workerIds.push(workerId);
  }

  control(request: SubagentControlRequest, ctx: SupervisorControlContext) {
    return executeSupervisorControl(
      {
        store: this.deps.store,
        active: this.active,
        maxActiveAsync: this.maxActiveAsync,
        activeAsyncCount: (key) => this.activeAsyncCount(key),
        visibleRecords: (key, actorId, role, limit) =>
          this.visibleRecords(key, actorId, role, limit),
        appendMilestone: (entry, summary, urgency, notify) =>
          this.appendMilestone(entry, summary, urgency, notify),
        launchWorker: (rec, opts) => this.launchWorker(rec, opts),
        getWarmTranscript: (workerId) => this.getWarmTranscript(workerId),
        clearWarmTranscript: (workerId) => this.warmTranscripts.delete(workerId),
        registerResumeBatch: (runId, workerId, completedSiblings) =>
          this.registerResumeBatch(runId, workerId, completedSiblings),
      },
      request,
      ctx,
    );
  }

  /**
   * Soft-sync wrapper for `subagent_control(action="resume")` invoked from an active `chat.main`
   * turn: returns inline when a warm resumed task finishes within `softSyncGraceMs`, or promotes
   * to `async` background delivery past `softSyncGraceMs`.
   */
  async awaitSoftSyncResume(
    workerId: string,
    signal: AbortSignal,
    live?: LiveRun,
    graceMs = this.softSyncGraceMs,
  ) {
    const entry = this.active.get(workerId);
    if (!entry) {
      const rec = this.lookupRecord(workerId);
      if (rec) {
        return {
          ...formatInlineWorkerResult(rec, SUPERVISOR_LIMITS.singleOutputClipChars),
          mode: WorkerMode.Sync,
        };
      }
      return { status: SubagentResultStatus.NotFound, gap: `未找到子任务 ${workerId}` };
    }

    live?.register(entry.control);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const outcome = await new Promise<
      { kind: "done"; rec: SupervisedWorkerRecord } | { kind: "timeout" } | { kind: "abort" }
    >((resolve) => {
      let settled = false;
      const finish = (
        val:
          | { kind: "done"; rec: SupervisedWorkerRecord }
          | { kind: "timeout" }
          | { kind: "abort" },
      ) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        signal.removeEventListener("abort", onAbort);
        resolve(val);
      };
      const onAbort = () => finish({ kind: "abort" });
      if (signal.aborted) {
        finish({ kind: "abort" });
        return;
      }
      signal.addEventListener("abort", onAbort, { once: true });
      timer = setTimeout(() => finish({ kind: "timeout" }), Math.max(0, graceMs));
      timer.unref?.();
      void entry.donePromise.then((rec) => finish({ kind: "done", rec }));
    });

    live?.remove(entry.control);

    if (outcome.kind === "abort") {
      entry.inlineConsumed = true;
      this.removeFromResumeBatch(entry.batchId, workerId);
      entry.control.stop("destroy");
      signal.throwIfAborted();
    }

    if (outcome.kind === "done") {
      entry.inlineConsumed = true;
      this.removeFromResumeBatch(entry.batchId, workerId);
      return {
        ...formatInlineWorkerResult(outcome.rec, SUPERVISOR_LIMITS.singleOutputClipChars, entry),
        mode: WorkerMode.Sync,
      };
    }

    // Past graceMs: promote to detached async (and attach to resume:<runId> batch if not already)
    if (entry.record.mode !== WorkerMode.Async) {
      entry.record.mode = WorkerMode.Async;
      entry.record.updatedAt = now();
      this.deps.store.subagents.upsertTask(entry.record);
      if (!entry.batchId && entry.record.runId) {
        entry.batchId = this.registerResumeBatch(entry.record.runId, workerId);
      }
    }
    return {
      status: SubagentResultStatus.Resumed,
      mode: WorkerMode.Async,
      worker: summarizeRecord(entry.record, entry),
    };
  }

  private removeFromResumeBatch(batchId: string | undefined, workerId: string): void {
    if (!batchId) return;
    const batch = this.batches.get(batchId);
    if (!batch || batch.delivered) return;
    batch.workerIds = batch.workerIds.filter((id) => id !== workerId);
    batch.outcomes.delete(workerId);
    if (batch.workerIds.length === 0) {
      this.batches.delete(batchId);
    }
  }

  private registerResumeBatch(
    runId: string,
    workerId: string,
    completedSiblings?: readonly SupervisedWorkerRecord[],
  ): string {
    const batchId = `resume:${runId}`;
    let batch = this.batches.get(batchId);
    if (!batch || batch.delivered) {
      batch = {
        workerIds: [],
        outcomes: new Map(),
        delivered: false,
      };
      this.batches.set(batchId, batch);
    }
    for (const sib of completedSiblings ?? []) {
      if (sib.workerId === workerId) continue;
      if (!batch.workerIds.includes(sib.workerId)) {
        batch.workerIds.push(sib.workerId);
      }
      if (!batch.outcomes.has(sib.workerId)) {
        batch.outcomes.set(sib.workerId, { record: { ...sib }, deliverable: true });
      }
    }
    if (!batch.workerIds.includes(workerId)) {
      batch.workerIds.push(workerId);
    }
    batch.outcomes.delete(workerId);
    return batchId;
  }

  private saveWarmTranscript(workerId: string, messages: readonly ModelMessage[] | undefined) {
    if (!messages?.length) return;
    // Cap stored history size so memory stays bounded while keeping multi-turn KV prefix warm.
    const serializedLen = messages.reduce((sum, m) => sum + (m.content?.length ?? 0), 0);
    if (serializedLen > SUPERVISOR_LIMITS.warmTranscriptMaxChars) return;
    this.warmTranscripts.delete(workerId);
    this.warmTranscripts.set(workerId, {
      messages: structuredClone([...messages]),
      updatedAt: Date.now(),
    });
    while (this.warmTranscripts.size > SUPERVISOR_LIMITS.warmTranscriptMaxEntries) {
      const oldest = this.warmTranscripts.keys().next().value;
      if (!oldest) break;
      this.warmTranscripts.delete(oldest);
    }
  }

  private getWarmTranscript(workerId: string): ModelMessage[] | undefined {
    const cached = this.warmTranscripts.get(workerId);
    if (!cached) return undefined;
    if (Date.now() - cached.updatedAt > SUPERVISOR_LIMITS.warmTranscriptTtlMs) {
      this.warmTranscripts.delete(workerId);
      return undefined;
    }
    return structuredClone(cached.messages);
  }

  formatVolatileSnapshot(conversationKey: string, actorId: string, role: Role): string {
    const nowMs = Date.now();
    const visible = this.visibleRecords(conversationKey, actorId, role, 12).filter((rec) => {
      if (!isTerminalStatus(rec.status)) return true;
      const updatedMs = Date.parse(rec.updatedAt);
      return Number.isFinite(updatedMs) && nowMs - updatedMs <= VOLATILE_RECENT_WINDOW_MS;
    });
    if (!visible.length) return "";
    const repoMap = new Map<string, string>();
    const lines = visible.slice(0, 5).map((rec) => {
      const startedMs = Date.parse(rec.startedAt);
      const endMs = rec.endedAt ? Date.parse(rec.endedAt) : nowMs;
      const secs = Number.isFinite(startedMs)
        ? Math.max(0, Math.round((endMs - startedMs) / 1000))
        : 0;
      const latest = rec.milestones
        .filter((m) => !m.summary.startsWith("stage_check:"))
        .at(-1)?.summary;
      if (rec.evidenceJson) {
        try {
          const parsed = JSON.parse(rec.evidenceJson) as {
            evidenceScope?: {
              repos?: Array<{
                cwd?: string;
                remoteUrl?: string;
                branch?: string;
                headSha?: string;
              }>;
            };
          };
          for (const repo of parsed.evidenceScope?.repos ?? []) {
            if (repo.cwd && !repoMap.has(repo.cwd)) {
              const meta = [repo.branch, repo.headSha].filter(Boolean).join("@");
              repoMap.set(
                repo.cwd,
                `${repo.cwd}${meta ? ` (${meta})` : ""}${repo.remoteUrl ? ` · ${repo.remoteUrl}` : ""}`,
              );
            }
          }
        } catch {
          // Ignore malformed persisted evidence snapshots.
        }
      }
      return `- [${rec.workerId.slice(0, 8)}] (${rec.tier}/${rec.mode}) 状态=${rec.status} 耗时=${secs}s 任务=${rec.task.replace(/\s+/g, " ").slice(0, 60)}${latest ? ` | 最新进展：${latest.slice(0, 80)}` : ""}`;
    });
    const repoSection = repoMap.size
      ? `\n[本会话已缓存本地仓库快照（追问时可直接复用，无需重克隆）]\n${[...repoMap.values()]
          .slice(0, 4)
          .map((r) => `- ${r}`)
          .join("\n")}`
      : "";
    return `[后台子任务快照（可用 subagent_control 查看/纠偏/暂停/收尾/取消；全量 workerId 可通过 list 获取）]\n${lines.join("\n")}${repoSection}`;
  }

  /** Aborts all in-flight `verify_silent` workers in a conversation when a new user message arrives. */
  abortSilentVerifications(conversationKey: string): number {
    let aborted = 0;
    for (const entry of this.active.values()) {
      if (
        entry.record.conversationKey === conversationKey &&
        entry.record.mode === WorkerMode.VerifySilent &&
        !isTerminalStatus(entry.record.status)
      ) {
        entry.control.stop("destroy");
        aborted++;
      }
    }
    return aborted;
  }

  async whenIdle(conversationKey?: string): Promise<void> {
    while (true) {
      const pending = [...this.active.values()].filter(
        (entry) => !conversationKey || entry.record.conversationKey === conversationKey,
      );
      if (pending.length === 0) break;
      await Promise.allSettled(pending.map((entry) => entry.promise));
    }
  }

  async shutdown(): Promise<void> {
    this.supervisorAbort.abort(new Error("SubagentSupervisor shutting down"));
    for (const entry of this.active.values()) entry.control.stop("destroy");
    await this.whenIdle();
  }

  private deduplicateTasks(tasks: readonly string[]): string[] {
    const out: string[] = [];
    const seen = new Set<string>();
    for (const raw of tasks) {
      const norm = raw.replace(/\s+/g, " ").trim().toLowerCase();
      if (!norm || seen.has(norm)) continue;
      seen.add(norm);
      out.push(raw.trim());
    }
    return out.length ? out : tasks.slice(0, 1);
  }

  private lookupRecord(workerId: string): SupervisedWorkerRecord | undefined {
    return this.active.get(workerId)?.record ?? this.deps.store.subagents.getTask(workerId);
  }

  private hasDownstreamDependent(workerId: string): boolean {
    for (const entry of this.active.values()) {
      if (!isTerminalStatus(entry.record.status) && entry.record.dependsOn.includes(workerId)) {
        return true;
      }
    }
    return false;
  }

  private visibleRecords(
    conversationKey: string,
    actorId: string,
    role: Role,
    limit: number,
  ): SupervisedWorkerRecord[] {
    const fromDb = this.deps.store.subagents.listTasks(conversationKey, {
      ...(hasRole(role, "admin") ? {} : { actorId }),
      includeTerminal: true,
      limit,
    });
    const merged = new Map<string, SupervisedWorkerRecord>();
    for (const rec of fromDb) {
      if (canManageRecord(rec, conversationKey, actorId, role)) merged.set(rec.workerId, rec);
    }
    for (const entry of this.active.values()) {
      if (canManageRecord(entry.record, conversationKey, actorId, role)) {
        merged.set(entry.record.workerId, entry.record);
      }
    }
    return [...merged.values()]
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      .slice(0, limit);
  }

  private appendMilestone(
    entry: ActiveWorkerEntry,
    summary: string,
    urgency: SteeringUrgency,
    notifyUser: boolean,
    triggerReason?: ProgressTriggerReason,
  ): void {
    const clean = summary.trim().slice(0, 400);
    if (!clean) return;
    const isSyntheticCheck = clean.startsWith("stage_check:");
    if (!isSyntheticCheck) {
      const milestone: SupervisedWorkerMilestone = { at: now(), summary: clean, urgency };
      entry.record.milestones = [...entry.record.milestones.slice(-11), milestone];
      entry.record.updatedAt = milestone.at;
      this.deps.store.subagents.upsertTask(entry.record);
    }

    if (!notifyUser || entry.record.mode !== WorkerMode.Async || !this.deps.onProgress) return;
    const resolvedReason: ProgressTriggerReason =
      triggerReason ??
      (urgency === "interrupt"
        ? ProgressTriggerReasonEnum.BlockerInterrupt
        : ProgressTriggerReasonEnum.PipelineTransition);
    const nowMs = Date.now();
    const elapsedMs = nowMs - entry.startedMs;
    if (resolvedReason === ProgressTriggerReasonEnum.BlockerInterrupt) {
      entry.lastProgressNotifyAt = nowMs;
      entry.lastNotifiedMilestone = clean;
      void this.deps
        .onProgress({ ...entry.record }, clean, "interrupt", resolvedReason)
        .catch(() => undefined);
      return;
    }
    if (
      resolvedReason === ProgressTriggerReasonEnum.LongWait ||
      resolvedReason === ProgressTriggerReasonEnum.MajorProgress
    ) {
      entry.lastProgressNotifyAt = nowMs;
      entry.lastNotifiedMilestone = clean;
      void this.deps
        .onProgress({ ...entry.record }, clean, urgency, resolvedReason)
        .catch(() => undefined);
      return;
    }
    if (
      elapsedMs >= this.shortTaskQuietMs &&
      nowMs - entry.lastProgressNotifyAt >= this.progressThrottleMs &&
      clean !== entry.lastNotifiedMilestone
    ) {
      entry.lastProgressNotifyAt = nowMs;
      entry.lastNotifiedMilestone = clean;
      void this.deps
        .onProgress({ ...entry.record }, clean, "info", resolvedReason)
        .catch(() => undefined);
    }
  }

  private async waitForDependency(
    depId: string,
    signal: AbortSignal,
  ): Promise<SupervisedWorkerRecord | undefined> {
    const active = this.active.get(depId);
    if (!active) return this.deps.store.subagents.getTask(depId);
    if (signal.aborted) return undefined;
    return await new Promise<SupervisedWorkerRecord | undefined>((resolve, reject) => {
      const onAbort = () => reject(signal.reason ?? new Error("Aborted"));
      signal.addEventListener("abort", onAbort, { once: true });
      active.donePromise.then(
        (rec) => {
          signal.removeEventListener("abort", onAbort);
          resolve(rec);
        },
        (err) => {
          signal.removeEventListener("abort", onAbort);
          reject(err);
        },
      );
    });
  }

  private replaceBatchMember(
    batchId: string | undefined,
    oldWorkerId: string,
    newWorkerId: string,
  ): void {
    if (!batchId) return;
    const batch = this.batches.get(batchId);
    if (!batch) return;
    const idx = batch.workerIds.indexOf(oldWorkerId);
    if (idx >= 0) batch.workerIds[idx] = newWorkerId;
    else batch.workerIds.push(newWorkerId);
  }

  private async notifyWorkerComplete(
    entry: ActiveWorkerEntry,
    record: SupervisedWorkerRecord,
    deliverable: boolean,
  ): Promise<void> {
    if (entry.inlineConsumed || !this.deps.onComplete) return;
    const batchId = entry.batchId;
    if (!batchId) {
      if (!deliverable) return;
      await this.deps.onComplete(
        { ...record },
        entry.initialReply ? { initialReply: entry.initialReply } : undefined,
      );
      return;
    }
    const batch = this.batches.get(batchId);
    if (!batch || batch.delivered) return;
    batch.outcomes.set(record.workerId, { record: { ...record }, deliverable });
    const allSettled = batch.workerIds.every((id) => batch.outcomes.has(id));
    if (!allSettled) {
      // Notify one remaining active sibling so the model can decide whether to send a
      // concrete partial-progress update (e.g. "1/2 done, finishing the second") without spamming.
      const completedCount = batch.outcomes.size;
      const totalCount = batch.workerIds.length;
      const sibling = batch.workerIds
        .map((id) => this.active.get(id))
        .find((item) => item && !isTerminalStatus(item.record.status));
      if (sibling && Date.now() - sibling.startedMs >= 15_000) {
        const doneLabel = record.task.replace(/\s+/g, " ").slice(0, 70);
        this.appendMilestone(
          sibling,
          `stage_check: reason=batch_partial; completed=${completedCount}/${totalCount}; finished=${doneLabel}`,
          "info",
          true,
          "batch_partial",
        );
      }
      return;
    }
    batch.delivered = true;
    this.batches.delete(batchId);
    const orderedDeliverable = batch.workerIds
      .map((id) => batch.outcomes.get(id))
      .filter((item): item is { record: SupervisedWorkerRecord; deliverable: boolean } =>
        Boolean(item?.deliverable),
      )
      .map((item) => item.record);
    if (orderedDeliverable.length === 0) return;
    const primary =
      orderedDeliverable.find((rec) => rec.status === "done") ?? orderedDeliverable[0]!;
    await this.deps.onComplete(
      primary,
      orderedDeliverable.length > 1
        ? { batchRecords: orderedDeliverable }
        : entry.initialReply
          ? { initialReply: entry.initialReply }
          : undefined,
    );
  }

  private launchWorker(
    record: SupervisedWorkerRecord,
    opts: LaunchWorkerOptions,
  ): ActiveWorkerEntry {
    const checkpoints: string[] = [];
    const evidence = new TaskEvidence(record.task);
    let resolveDone!: (rec: SupervisedWorkerRecord) => void;
    const donePromise = new Promise<SupervisedWorkerRecord>((resolve) => {
      resolveDone = resolve;
    });

    let entryRef!: ActiveWorkerEntry;
    const control = new WorkerControl(
      record.workerId,
      record.task,
      checkpoints,
      this.rootSignal,
      undefined,
      (ev) => {
        if (entryRef) this.appendMilestone(entryRef, ev.summary, ev.urgency, true);
      },
    );

    const entry: ActiveWorkerEntry = {
      record,
      control,
      evidence,
      checkpoints,
      archived: opts.archived,
      parentAgent: opts.parentAgent,
      sandboxPaths: opts.sandboxPaths,
      startedMs: Date.now(),
      ...(opts.initialReply ? { initialReply: opts.initialReply } : {}),
      ...(opts.batchId ? { batchId: opts.batchId } : {}),
      lastProgressNotifyAt: 0,
      lastNotifiedMilestone: "",
      donePromise,
      resolveDone,
      promise: Promise.resolve(),
    };
    entryRef = entry;
    this.active.set(record.workerId, entry);

    entry.promise = executeSupervisedWorker(
      {
        deps: this.deps,
        rootSignal: this.rootSignal,
        memoryService: this.memoryService,
        lookupRecord: (id) => this.lookupRecord(id),
        hasDownstreamDependent: (id) => this.hasDownstreamDependent(id),
        waitForDependency: (id, sig) => this.waitForDependency(id, sig),
        appendMilestone: (e, s, u, n, r) => this.appendMilestone(e, s, u, n, r),
        launchWorker: (r, o) => this.launchWorker(r, o),
        replaceBatchMember: (b, o, n) => this.replaceBatchMember(b, o, n),
        notifyWorkerComplete: (e, r, d) => this.notifyWorkerComplete(e, r, d),
        saveWarmTranscript: (workerId, msgs) => this.saveWarmTranscript(workerId, msgs),
      },
      entry,
      opts,
    )
      .catch(() => undefined)
      .finally(() => {
        if (this.active.get(record.workerId) === entry) this.active.delete(record.workerId);
        resolveDone({ ...entry.record });
      });

    return entry;
  }
}
