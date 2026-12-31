import { now } from "@agent-platform/protocol";
import { delegationTemplates, resolveTemplateAlias } from "@agent-platform/domains";
import type { SupervisedWorkerRecord } from "@agent-platform/store";
import { ToolPolicyError } from "@agent-platform/tools";
import { isLedgerSafetyCapReached } from "./execution-guardrails.js";
import { ExecutionBudgetError } from "./runner.js";
import {
  SUPERVISOR_LIMITS,
  SubagentResultStatus,
  WorkerMode,
  WorkerStatus,
  WorkerTier,
} from "./supervisor-enums.js";
import {
  canManageRecord,
  clipHeadTail,
  extractCompactEvidence,
  isTerminalStatus,
  summarizeRecord,
  type ActiveWorkerEntry,
  type LaunchWorkerOptions,
  type SpawnExecutionContext,
  type SubagentSpawnRequest,
  type SubagentSupervisorDeps,
} from "./supervisor-types.js";
import { filterCatalogByToolGroups } from "./worker-context-builder.js";

export interface SoftSyncHost {
  deps: SubagentSupervisorDeps;
  deduplicateTasks(tasks: readonly string[]): string[];
  lookupRecord(workerId: string): SupervisedWorkerRecord | undefined;
  createBatch(batchId: string): void;
  addBatchMember(batchId: string, workerId: string): void;
  recordBatchOutcome(
    batchId: string,
    workerId: string,
    record: SupervisedWorkerRecord,
    deliverable: boolean,
  ): void;
  deleteBatch(batchId: string): void;
  launchWorker(record: SupervisedWorkerRecord, opts: LaunchWorkerOptions): ActiveWorkerEntry;
}

export function formatInlineWorkerResult(
  rec: SupervisedWorkerRecord,
  maxChars: number,
  entry?: ActiveWorkerEntry,
) {
  const stoppedMode = entry?.control.stopped;
  const clipped = rec.output ? clipHeadTail(rec.output, maxChars) : undefined;
  const evidence = extractCompactEvidence(rec.evidenceJson);
  const notes = entry
    ? entry.checkpoints.filter((finding) => !rec.output || finding !== rec.output)
    : [];
  const status =
    stoppedMode === "pause"
      ? WorkerStatus.Paused
      : stoppedMode === "finalize"
        ? SubagentResultStatus.Partial
        : rec.status === WorkerStatus.Done
          ? SubagentResultStatus.Completed
          : rec.status;
  return {
    workerId: rec.workerId,
    sessionId: rec.workerId,
    tier: rec.tier,
    status,
    task: rec.task.slice(0, 200),
    ...(entry ? { cost: entry.control.context.snapshot() } : {}),
    ...(clipped ? { output: clipped.text } : {}),
    ...(clipped?.truncated ? { outputTruncated: true } : {}),
    ...(evidence ? { evidence } : {}),
    ...(notes.length ? { findings: notes, untrusted: true } : {}),
    ...(stoppedMode
      ? { gap: "已停止取证，仅根据已获得的材料回答，不足请明确说明" }
      : rec.error
        ? { error: rec.error, gap: rec.error }
        : {}),
  };
}

/**
 * Executes a Soft-Sync subagent spawn with seamless `Sync -> Async` auto-promotion.
 * - Finishes within `graceMs`: returns structured result inline (zero extra round trip).
 * - Still running past `graceMs`: promotes in-flight worker(s) to `async` in place with
 *   zero lost work and returns pure structured state `{ status: "promoted_async", ... }`.
 */
export async function executeSoftSyncSpawn(
  host: SoftSyncHost,
  request: SubagentSpawnRequest,
  ctx: SpawnExecutionContext,
  graceMs: number,
) {
  const canonicalTier =
    resolveTemplateAlias(request.tier) === WorkerTier.Heavy ? WorkerTier.Heavy : WorkerTier.Fast;
  const template = delegationTemplates(ctx.parentAgent.id).find(
    (entry) => entry.template === canonicalTier,
  );
  if (!template) throw new ToolPolicyError("Subagent tier not authorized");

  const definition = host.deps.configure(template.agent);
  const allowed = host.deps.subagentToolCatalog(
    definition,
    template.policy,
    host.deps.catalogFor(definition.id),
  );
  const configuredCatalog = filterCatalogByToolGroups(allowed, request.toolGroups);
  if (template.policy.requiresAssignedMcp && !configuredCatalog.some((entry) => entry.assigned)) {
    return {
      status: SubagentResultStatus.Unavailable,
      gap: template.policy.unavailableGap ?? `${definition.id} 尚未分配可用的外部只读工具`,
    };
  }
  if (
    template.policy.requiredToolCategory &&
    !configuredCatalog.some(
      (entry) => entry.contract.category === template.policy.requiredToolCategory,
    )
  ) {
    return {
      status: SubagentResultStatus.Unavailable,
      gap: template.policy.unavailableGap ?? `${definition.id} 缺少所需工具组`,
    };
  }

  const tasks = host.deduplicateTasks(request.tasks);
  if (request.handoffFrom) {
    const fromTask = host.lookupRecord(request.handoffFrom);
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

  const batchId = tasks.length > 1 ? crypto.randomUUID() : undefined;
  if (batchId) host.createBatch(batchId);

  const progressText = request.progress?.trim();
  const notice =
    progressText && ctx.live && ctx.toolContext.allowedTools.includes("send_message")
      ? ctx.live
          .send(progressText)
          .catch(() => ctx.trace?.("delivery.progress_failed", "阶段消息投递失败"))
      : undefined;

  const started = performance.now();
  const entries: ActiveWorkerEntry[] = [];
  for (const [taskIndex, task] of tasks.entries()) {
    const workerId = crypto.randomUUID();
    if (batchId) host.addBatchMember(batchId, workerId);
    const timestamp = now();
    const record: SupervisedWorkerRecord = {
      workerId,
      conversationKey: ctx.archived.conversationKey,
      connectorId: ctx.archived.connectorId,
      actorId: ctx.actorId,
      role: ctx.role,
      runId: ctx.runId,
      tier: canonicalTier,
      mode: WorkerMode.Sync,
      status: WorkerStatus.Running,
      task,
      toolGroups: request.toolGroups ?? [],
      skills: request.skills ?? [],
      dependsOn: [],
      ...(request.handoffFrom ? { handoffFrom: request.handoffFrom } : {}),
      milestones: [],
      startedAt: timestamp,
      updatedAt: timestamp,
    };
    host.deps.store.subagents.upsertTask(record);
    const entry = host.launchWorker(record, {
      archived: ctx.archived,
      parentAgent: ctx.parentAgent,
      parentNodeId: ctx.toolContext.traceParentId ?? null,
      sandboxPaths: ctx.sandboxPaths,
      sessions: ctx.sessions,
      batchId,
      batchTasks: tasks,
      taskIndex,
      budget: request.budget,
      ledger: ctx.ledger,
      trace: ctx.trace,
    });
    ctx.live?.register(entry.control);
    entries.push(entry);
  }
  ctx.trace?.(
    "subagent.dispatch",
    JSON.stringify({
      template: canonicalTier,
      ...(request.toolGroups?.length ? { toolGroups: request.toolGroups } : {}),
      ...(request.handoffFrom ? { handoffFrom: request.handoffFrom } : {}),
      ...(request.budget ? { budget: request.budget } : {}),
      ...(request.skills?.length ? { guides: request.skills } : {}),
      sessionIds: entries.map((e) => e.record.workerId),
      count: tasks.length,
    }),
  );

  const effectiveGraceMs =
    ctx.allowAsyncPromotion === false
      ? Math.max(graceMs, request.budget?.wallMs ?? definition.budget.wallMs)
      : graceMs;

  const allDone = Promise.all(entries.map((entry) => entry.donePromise));
  let timer: ReturnType<typeof setTimeout> | undefined;
  const waitOutcome = await new Promise<
    { kind: "done"; records: SupervisedWorkerRecord[] } | { kind: "timeout" } | { kind: "abort" }
  >((resolve) => {
    let settled = false;
    const finish = (
      value:
        | { kind: "done"; records: SupervisedWorkerRecord[] }
        | { kind: "timeout" }
        | { kind: "abort" },
    ) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      ctx.toolContext.signal.removeEventListener("abort", onAbort);
      resolve(value);
    };
    const onAbort = () => finish({ kind: "abort" });
    if (ctx.toolContext.signal.aborted) {
      finish({ kind: "abort" });
      return;
    }
    ctx.toolContext.signal.addEventListener("abort", onAbort, { once: true });
    timer = setTimeout(() => finish({ kind: "timeout" }), Math.max(0, effectiveGraceMs));
    timer.unref?.();
    void allDone.then((records) => finish({ kind: "done", records }));
  });

  await notice;

  if (waitOutcome.kind === "abort") {
    for (const entry of entries) {
      entry.inlineConsumed = true;
      ctx.live?.remove(entry.control);
      entry.control.stop("destroy");
    }
    if (batchId) host.deleteBatch(batchId);
    ctx.toolContext.signal.throwIfAborted();
  }

  if (waitOutcome.kind === "done") {
    for (const [idx, entry] of entries.entries()) {
      entry.inlineConsumed = true;
      const doneRec = waitOutcome.records[idx];
      if (doneRec?.output) {
        ctx.live?.completedWorker(entry.control, doneRec.output);
      }
      ctx.live?.remove(entry.control);
    }
    if (batchId) host.deleteBatch(batchId);
    const ledgerExhausted = isLedgerSafetyCapReached(ctx.ledger);
    for (const entry of entries) {
      if (entry.control.stopped) continue;
      if (
        entry.fatalError instanceof ToolPolicyError ||
        (entry.fatalError instanceof ExecutionBudgetError && ledgerExhausted)
      ) {
        throw entry.fatalError;
      }
    }
    if (waitOutcome.records.length === 1) {
      const rec = waitOutcome.records[0]!;
      return {
        ...formatInlineWorkerResult(rec, SUPERVISOR_LIMITS.singleOutputClipChars, entries[0]),
        mode: WorkerMode.Sync,
      };
    }
    return {
      status: waitOutcome.records.every(
        (rec, idx) => rec.status === WorkerStatus.Done && !entries[idx]?.control.stopped,
      )
        ? SubagentResultStatus.Completed
        : SubagentResultStatus.Partial,
      mode: WorkerMode.Sync,
      results: waitOutcome.records.map((rec, idx) =>
        formatInlineWorkerResult(rec, SUPERVISOR_LIMITS.batchOutputClipChars, entries[idx]),
      ),
    };
  }

  const promoteTs = now();
  for (const entry of entries) {
    ctx.live?.remove(entry.control);
    entry.record.mode = WorkerMode.Async;
    entry.record.updatedAt = promoteTs;
    host.deps.store.subagents.upsertTask(entry.record);
    if (batchId && isTerminalStatus(entry.record.status)) {
      host.recordBatchOutcome(
        batchId,
        entry.record.workerId,
        { ...entry.record },
        entry.record.status === WorkerStatus.Done || entry.record.status === WorkerStatus.Failed,
      );
    }
  }
  const elapsedMs = Math.round(performance.now() - started);
  ctx.trace?.(
    "subagent.promoted_async",
    JSON.stringify({
      elapsedMs,
      workerIds: entries.map((e) => e.record.workerId),
      tier: canonicalTier,
    }),
  );
  return {
    status: SubagentResultStatus.PromotedAsync,
    mode: WorkerMode.Async,
    elapsedMs,
    workers: entries.map((e) => summarizeRecord(e.record, e)),
  };
}
