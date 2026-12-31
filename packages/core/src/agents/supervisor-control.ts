import { now, type Role } from "@agent-platform/protocol";
import type { AgentDefinition } from "@agent-platform/domains";
import type { ModelMessage } from "@agent-platform/models";
import type {
  ArchivedMessage,
  PlatformStore,
  SubagentSession,
  SupervisedWorkerRecord,
} from "@agent-platform/store";
import type { SteeringUrgency } from "../runs/steering.js";
import type { ExecutionLedger } from "./execution-guardrails.js";
import type { TraceSink } from "./runner.js";
import {
  SubagentControlAction,
  SubagentResultStatus,
  WorkerMode,
  WorkerStatus,
  WorkerTier,
} from "./supervisor-enums.js";
import {
  isTerminalStatus,
  safeParseJson,
  summarizeRecord,
  type ActiveWorkerEntry,
  type LaunchWorkerOptions,
  type SubagentControlRequest,
} from "./supervisor-types.js";

export interface SupervisorControlContext {
  archived: ArchivedMessage;
  actorId: string;
  role: Role;
  parentAgent: AgentDefinition;
  runId: string;
  sandboxPaths?: readonly string[] | undefined;
  sessions?: ReadonlyMap<string, SubagentSession> | undefined;
  parentNodeId?: string | null | undefined;
  ledger?: ExecutionLedger | undefined;
  trace?: TraceSink | undefined;
  completedSiblings?: readonly SupervisedWorkerRecord[] | undefined;
}

export interface SupervisorControlHost {
  store: PlatformStore;
  active: ReadonlyMap<string, ActiveWorkerEntry>;
  maxActiveAsync: number;
  activeAsyncCount(conversationKey: string): number;
  visibleRecords(
    conversationKey: string,
    actorId: string,
    role: Role,
    limit: number,
  ): SupervisedWorkerRecord[];
  appendMilestone(
    entry: ActiveWorkerEntry,
    summary: string,
    urgency: SteeringUrgency,
    notifyUser: boolean,
  ): void;
  launchWorker(record: SupervisedWorkerRecord, opts: LaunchWorkerOptions): ActiveWorkerEntry;
  getWarmTranscript?(workerId: string): ModelMessage[] | undefined;
  clearWarmTranscript?(workerId: string): void;
  registerResumeBatch?(
    runId: string,
    workerId: string,
    completedSiblings?: readonly SupervisedWorkerRecord[],
  ): string;
}

function resolveTargetWorker(
  action: SubagentControlRequest["action"],
  workerId: string | undefined,
  visible: readonly SupervisedWorkerRecord[],
  active: ReadonlyMap<string, ActiveWorkerEntry>,
):
  | { record: SupervisedWorkerRecord }
  | {
      error: true;
      status: string;
      gap: string;
      candidates?: ReturnType<typeof summarizeRecord>[];
    } {
  if (workerId) {
    const exact = visible.find((r) => r.workerId === workerId || r.workerId.startsWith(workerId));
    if (!exact) {
      return {
        error: true,
        status: SubagentResultStatus.NotFound,
        gap: `未找到可操作的子任务 ${workerId}`,
      };
    }
    return { record: exact };
  }
  const candidates =
    action === SubagentControlAction.Resume
      ? visible.filter(
          (r) =>
            r.status === WorkerStatus.Paused ||
            r.status === WorkerStatus.Interrupted ||
            r.status === WorkerStatus.Done,
        )
      : action === SubagentControlAction.Inspect
        ? visible
        : visible.filter((r) => !isTerminalStatus(r.status));
  if (candidates.length === 1) return { record: candidates[0]! };
  if (candidates.length === 0) {
    return {
      error: true,
      status: SubagentResultStatus.NotFound,
      gap: "当前会话没有符合条件的后台子任务。",
    };
  }
  return {
    error: true,
    status: SubagentResultStatus.Ambiguous,
    gap: `当前有 ${candidates.length} 个候选子任务，请指定 workerId。`,
    candidates: candidates.map((r) => summarizeRecord(r, active.get(r.workerId))),
  };
}

/**
 * Pure control-plane dispatcher for `subagent_control` (`list`, `inspect`, `steer`,
 * `pause`, `resume`, `finalize`, `cancel`), preserving strict role/ownership invariants.
 */
export function executeSupervisorControl(
  host: SupervisorControlHost,
  request: SubagentControlRequest,
  ctx: SupervisorControlContext,
) {
  const convKey = ctx.archived.conversationKey;
  const visible = [...host.visibleRecords(convKey, ctx.actorId, ctx.role, 20)];
  if (ctx.sessions?.size) {
    for (const [sessionId, session] of ctx.sessions) {
      if (session.role !== ctx.role) continue;
      if (visible.some((r) => r.workerId === sessionId)) continue;
      const latestRound = session.rounds[0];
      const ts = now();
      visible.push({
        workerId: sessionId,
        conversationKey: convKey,
        connectorId: ctx.archived.connectorId,
        actorId: ctx.actorId,
        role: ctx.role,
        runId: session.runId,
        tier: session.template === "heavy" || session.template === "coding" ? WorkerTier.Heavy : WorkerTier.Fast,
        mode: WorkerMode.Sync,
        status: WorkerStatus.Done,
        task: latestRound?.task ?? "历史子任务",
        toolGroups: [],
        skills: session.skillKeys ?? [],
        dependsOn: [],
        milestones: [],
        ...(latestRound?.findings[0] ? { output: latestRound.findings[0] } : {}),
        ...(latestRound?.recordIds.length
          ? { evidenceJson: JSON.stringify({ recordIds: latestRound.recordIds }) }
          : {}),
        startedAt: ts,
        updatedAt: ts,
        endedAt: ts,
      });
    }
  }

  if (request.action === SubagentControlAction.List) {
    return {
      status: SubagentResultStatus.Ok,
      workers: visible.map((rec) => summarizeRecord(rec, host.active.get(rec.workerId))),
    };
  }

  const resolved = resolveTargetWorker(request.action, request.workerId, visible, host.active);
  if ("error" in resolved) return resolved;
  const record = resolved.record;
  const active = host.active.get(record.workerId);

  if (request.action === SubagentControlAction.Inspect) {
    const evidence = record.evidenceJson ? safeParseJson(record.evidenceJson) : undefined;
    return {
      status: SubagentResultStatus.Ok,
      worker: {
        ...summarizeRecord(record, active),
        milestones: record.milestones,
        ...(record.output ? { output: record.output.slice(0, 4000) } : {}),
        ...(evidence !== undefined ? { evidence } : {}),
      },
    };
  }

  if (request.action === SubagentControlAction.Steer) {
    const text = request.message?.trim();
    if (!text)
      return {
        status: SubagentResultStatus.Invalid,
        gap: "steer 操作必须提供补充或纠偏指令 message",
      };
    if (
      !active ||
      (record.status !== WorkerStatus.Running && record.status !== WorkerStatus.Queued)
    ) {
      return {
        status: SubagentResultStatus.Unavailable,
        workerId: record.workerId,
        currentStatus: record.status,
        gap: "该子任务当前未在运行中，如需基于已有结果继续请使用 resume。",
      };
    }
    // Steering NEVER elevates the worker's pinned actor role.
    active.control.append(text, "interrupt");
    host.appendMilestone(active, `收到纠偏指令：${text.slice(0, 120)}`, "info", false);
    return { status: SubagentResultStatus.Steered, workerId: record.workerId };
  }

  if (request.action === SubagentControlAction.Pause) {
    if (
      !active ||
      (record.status !== WorkerStatus.Running && record.status !== WorkerStatus.Queued)
    ) {
      return {
        status: SubagentResultStatus.Unavailable,
        workerId: record.workerId,
        currentStatus: record.status,
        gap: "该子任务当前未处于运行或排队状态，无法暂停。",
      };
    }
    active.control.stop("pause");
    return { status: SubagentResultStatus.Pausing, workerId: record.workerId };
  }

  if (request.action === SubagentControlAction.Finalize) {
    if (!active || record.status !== WorkerStatus.Running) {
      return {
        status: SubagentResultStatus.Unavailable,
        workerId: record.workerId,
        currentStatus: record.status,
        gap: "该子任务当前未在运行中，无法提前收尾。",
      };
    }
    active.control.stop("finalize");
    return { status: SubagentResultStatus.Finalizing, workerId: record.workerId };
  }

  if (request.action === SubagentControlAction.Cancel) {
    host.clearWarmTranscript?.(record.workerId);
    host.store.subagents.close(record.workerId, convKey, ctx.actorId);
    if (active) {
      active.control.stop("destroy");
      return {
        status: SubagentResultStatus.Cancelling,
        workerId: record.workerId,
        sessionId: record.workerId,
      };
    }
    if (record.status !== WorkerStatus.Cancelled) {
      const ts = now();
      record.status = WorkerStatus.Cancelled;
      record.updatedAt = ts;
      record.endedAt ??= ts;
      host.store.subagents.upsertTask(record);
      ctx.trace?.("subagent.destroy", record.workerId);
      return {
        status: SubagentResultStatus.Cancelled,
        workerId: record.workerId,
        sessionId: record.workerId,
      };
    }
    return {
      status: SubagentResultStatus.AlreadyFinished,
      workerId: record.workerId,
      sessionId: record.workerId,
      currentStatus: record.status,
    };
  }

  if (request.action === SubagentControlAction.Resume) {
    if (record.status === WorkerStatus.Cancelled) {
      return {
        status: SubagentResultStatus.Unavailable,
        workerId: record.workerId,
        gap: "该子任务已取消关闭，无法续接。",
      };
    }
    if (
      active &&
      (record.status === WorkerStatus.Running || record.status === WorkerStatus.Queued)
    ) {
      return {
        status: SubagentResultStatus.AlreadyRunning,
        workerId: record.workerId,
        gap: "该子任务已在运行中，如需中途调整方向请使用 steer。",
      };
    }
    const activeCount = host.activeAsyncCount(convKey);
    if (record.mode === WorkerMode.Async && activeCount >= host.maxActiveAsync) {
      return {
        status: SubagentResultStatus.LimitReached,
        activeCount,
        maxActive: host.maxActiveAsync,
        gap: `当前会话活跃异步子任务已达上限（${activeCount}/${host.maxActiveAsync}）。`,
      };
    }
    const ts = now();
    const isNewTurn = Boolean(ctx.runId && ctx.runId !== record.runId);
    const trimmedMessage = request.message?.trim();
    const resumedTask = trimmedMessage
      ? isNewTurn
        ? trimmedMessage
        : `${record.task}\n\n[续接补充] ${trimmedMessage}`
      : record.task;
    const targetRunId = ctx.runId || record.runId;
    // Preserve original actorId & role — resuming NEVER escalates privileges.
    // Rebind runId + startedAt to the current turn so progress checks, execution nodes,
    // originQuestion, and final deliveries attach cleanly to the follow-up turn.
    const resumedRecord: SupervisedWorkerRecord = {
      ...record,
      runId: targetRunId,
      status: WorkerStatus.Running,
      task: resumedTask,
      dependsOn: [],
      startedAt: ts,
      updatedAt: ts,
      endedAt: undefined,
      error: undefined,
    };
    host.store.subagents.upsertTask(resumedRecord);
    ctx.trace?.("subagent.continued", record.workerId);
    const warmMessages = host.getWarmTranscript?.(record.workerId);
    const resumeBatchId =
      targetRunId && resumedRecord.mode === WorkerMode.Async
        ? host.registerResumeBatch?.(targetRunId, record.workerId, ctx.completedSiblings)
        : undefined;
    const entry = host.launchWorker(resumedRecord, {
      archived: ctx.archived,
      parentAgent: ctx.parentAgent,
      parentNodeId: ctx.parentNodeId ?? null,
      sandboxPaths: ctx.sandboxPaths,
      ...(resumeBatchId ? { batchId: resumeBatchId } : {}),
      budget: request.budget,
      ledger: ctx.ledger,
      trace: ctx.trace,
      priorState: {
        previousTask: record.task,
        previousRunId: record.runId,
        previousSkills: record.skills,
        previousOutput: record.output,
        previousMilestones: record.milestones,
        previousEvidenceJson: record.evidenceJson,
        ...(warmMessages?.length ? { previousMessages: warmMessages } : {}),
        ...(trimmedMessage ? { resumeMessage: trimmedMessage } : {}),
      },
    });
    return {
      status: SubagentResultStatus.Resumed,
      worker: summarizeRecord(resumedRecord, entry),
    };
  }

  return { status: SubagentResultStatus.Invalid, gap: "未知控制指令" };
}
