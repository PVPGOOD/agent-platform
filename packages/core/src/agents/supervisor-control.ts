import { now, type Role } from "@agent-platform/protocol";
import type { AgentDefinition } from "@agent-platform/domains";
import type { ModelMessage } from "@agent-platform/models";
import type { ArchivedMessage, PlatformStore, SupervisedWorkerRecord } from "@agent-platform/store";
import type { SteeringUrgency } from "../runs/steering.js";
import {
  isTerminalStatus,
  safeParseJson,
  summarizeRecord,
  type ActiveWorkerEntry,
  type LaunchWorkerOptions,
  type SubagentControlRequest,
} from "./supervisor-types.js";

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
  registerResumeBatch?(runId: string, workerId: string): string;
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
        status: "not_found",
        gap: `未找到可操作的子任务 ${workerId}`,
      };
    }
    return { record: exact };
  }
  const candidates =
    action === "resume"
      ? visible.filter(
          (r) => r.status === "paused" || r.status === "interrupted" || r.status === "done",
        )
      : action === "inspect"
        ? visible
        : visible.filter((r) => !isTerminalStatus(r.status));
  if (candidates.length === 1) return { record: candidates[0]! };
  if (candidates.length === 0) {
    return {
      error: true,
      status: "not_found",
      gap: "当前会话没有符合条件的后台子任务。",
    };
  }
  return {
    error: true,
    status: "ambiguous",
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
  ctx: {
    archived: ArchivedMessage;
    actorId: string;
    role: Role;
    parentAgent: AgentDefinition;
    runId: string;
    sandboxPaths?: readonly string[] | undefined;
  },
) {
  const convKey = ctx.archived.conversationKey;
  const visible = host.visibleRecords(convKey, ctx.actorId, ctx.role, 20);

  if (request.action === "list") {
    return {
      status: "ok",
      workers: visible.map((rec) => summarizeRecord(rec, host.active.get(rec.workerId))),
    };
  }

  const resolved = resolveTargetWorker(request.action, request.workerId, visible, host.active);
  if ("error" in resolved) return resolved;
  const record = resolved.record;
  const active = host.active.get(record.workerId);

  if (request.action === "inspect") {
    const evidence = record.evidenceJson ? safeParseJson(record.evidenceJson) : undefined;
    return {
      status: "ok",
      worker: {
        ...summarizeRecord(record, active),
        milestones: record.milestones,
        ...(record.output ? { output: record.output.slice(0, 4000) } : {}),
        ...(evidence !== undefined ? { evidence } : {}),
      },
    };
  }

  if (request.action === "steer") {
    const text = request.message?.trim();
    if (!text) return { status: "invalid", gap: "steer 操作必须提供补充或纠偏指令 message" };
    if (!active || (record.status !== "running" && record.status !== "queued")) {
      return {
        status: "unavailable",
        workerId: record.workerId,
        currentStatus: record.status,
        gap: "该子任务当前未在运行中，如需基于已有结果继续请使用 resume。",
      };
    }
    // Steering NEVER elevates the worker's pinned actor role.
    active.control.append(text, "interrupt");
    host.appendMilestone(active, `收到纠偏指令：${text.slice(0, 120)}`, "info", false);
    return { status: "steered", workerId: record.workerId };
  }

  if (request.action === "pause") {
    if (!active || (record.status !== "running" && record.status !== "queued")) {
      return {
        status: "unavailable",
        workerId: record.workerId,
        currentStatus: record.status,
        gap: "该子任务当前未处于运行或排队状态，无法暂停。",
      };
    }
    active.control.stop("pause");
    return { status: "pausing", workerId: record.workerId };
  }

  if (request.action === "finalize") {
    if (!active || record.status !== "running") {
      return {
        status: "unavailable",
        workerId: record.workerId,
        currentStatus: record.status,
        gap: "该子任务当前未在运行中，无法提前收尾。",
      };
    }
    active.control.stop("finalize");
    return { status: "finalizing", workerId: record.workerId };
  }

  if (request.action === "cancel") {
    if (active) {
      active.control.stop("destroy");
      return { status: "cancelling", workerId: record.workerId };
    }
    if (!isTerminalStatus(record.status)) {
      const ts = now();
      record.status = "cancelled";
      record.updatedAt = ts;
      record.endedAt = ts;
      host.store.subagents.upsertTask(record);
      return { status: "cancelled", workerId: record.workerId };
    }
    return {
      status: "already_finished",
      workerId: record.workerId,
      currentStatus: record.status,
    };
  }

  if (request.action === "resume") {
    if (active && (record.status === "running" || record.status === "queued")) {
      return {
        status: "already_running",
        workerId: record.workerId,
        gap: "该子任务已在运行中，如需中途调整方向请使用 steer。",
      };
    }
    const activeCount = host.activeAsyncCount(convKey);
    if (activeCount >= host.maxActiveAsync) {
      return {
        status: "limit_reached",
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
      status: "running",
      task: resumedTask,
      dependsOn: [],
      startedAt: ts,
      updatedAt: ts,
      endedAt: undefined,
      error: undefined,
    };
    host.store.subagents.upsertTask(resumedRecord);
    const warmMessages = host.getWarmTranscript?.(record.workerId);
    const resumeBatchId = targetRunId
      ? host.registerResumeBatch?.(targetRunId, record.workerId)
      : undefined;
    const entry = host.launchWorker(resumedRecord, {
      archived: ctx.archived,
      parentAgent: ctx.parentAgent,
      sandboxPaths: ctx.sandboxPaths,
      ...(resumeBatchId ? { batchId: resumeBatchId } : {}),
      budget: request.budget,
      priorState: {
        previousOutput: record.output,
        previousMilestones: record.milestones,
        previousEvidenceJson: record.evidenceJson,
        ...(warmMessages?.length ? { previousMessages: warmMessages } : {}),
        ...(request.message?.trim() ? { resumeMessage: request.message.trim() } : {}),
      },
    });
    return {
      status: "resumed",
      worker: summarizeRecord(resumedRecord, entry),
    };
  }

  return { status: "invalid", gap: "未知控制指令" };
}
