import { hasRole, type Role } from "@agent-platform/protocol";
import type { AgentDefinition } from "@agent-platform/domains";
import type {
  ArchivedMessage,
  PlatformStore,
  SubagentSession,
  SupervisedWorkerMilestone,
  SupervisedWorkerMode,
  SupervisedWorkerPipeline,
  SupervisedWorkerRecord,
  SupervisedWorkerTier,
} from "@agent-platform/store";
import type { ToolCatalogEntry, ToolContext } from "@agent-platform/tools";
import type { ProgressTriggerReason } from "../runs/progress-state-machine.js";
import type { SteeringUrgency } from "../runs/steering.js";
import type { createExecution as CreateExecutionFn } from "./execution.js";
import type { WorkerControl } from "./live-run.js";
import type { AgentRunner, TraceSink } from "./runner.js";
import type { TaskEvidence } from "./task-evidence.js";

export const DEFAULT_MAX_ACTIVE_ASYNC_PER_CONVERSATION = 3;
export const DEFAULT_PROGRESS_THROTTLE_MS = 15_000;
export const DEFAULT_SHORT_TASK_QUIET_MS = 10_000;
export const VOLATILE_RECENT_WINDOW_MS = 5 * 60 * 1000;

export interface SubagentSpawnRequest {
  tier: SupervisedWorkerTier;
  mode: SupervisedWorkerMode;
  tasks: string[];
  toolGroups?: string[] | undefined;
  skills?: string[] | undefined;
  handoffFrom?: string | undefined;
  dependsOn?: string[] | undefined;
  pipeline?: SupervisedWorkerPipeline | undefined;
  initialReply?: string | undefined;
  depth?: "quick" | "standard" | "deep" | undefined;
  progress?: string | undefined;
  maxToolCalls?: number | undefined;
  maxToolRounds?: number | undefined;
}

export interface SubagentControlRequest {
  action: "list" | "inspect" | "steer" | "pause" | "resume" | "finalize" | "cancel";
  workerId?: string | undefined;
  message?: string | undefined;
}

export interface SpawnExecutionContext {
  archived: ArchivedMessage;
  runId: string;
  actorId: string;
  role: Role;
  parentAgent: AgentDefinition;
  toolContext: ToolContext;
  sandboxPaths?: readonly string[] | undefined;
  sessions?: Map<string, SubagentSession> | undefined;
  trace?: TraceSink | undefined;
}

export interface SubagentSupervisorDeps {
  store: PlatformStore;
  runner: AgentRunner;
  catalogFor: (agentId: string) => ToolCatalogEntry[];
  configure: (definition: AgentDefinition) => AgentDefinition;
  guardEnabled: () => boolean;
  signal: AbortSignal;
  createExecution: typeof CreateExecutionFn;
  subagentToolCatalog: typeof import("./execution.js").subagentToolCatalog;
  onProgress?: (
    record: SupervisedWorkerRecord,
    summary: string,
    urgency: SteeringUrgency,
    triggerReason?: ProgressTriggerReason,
  ) => Promise<void>;
  onComplete?: (
    record: SupervisedWorkerRecord,
    meta?: { initialReply?: string | undefined },
  ) => Promise<void>;
  maxActiveAsyncPerConversation?: number | undefined;
  progressThrottleMs?: number | undefined;
  shortTaskQuietMs?: number | undefined;
}

export interface LaunchWorkerOptions {
  archived: ArchivedMessage;
  parentAgent: AgentDefinition;
  parentNodeId?: string | null | undefined;
  sandboxPaths?: readonly string[] | undefined;
  sessions?: Map<string, SubagentSession> | undefined;
  depth?: "quick" | "standard" | "deep" | undefined;
  maxToolCalls?: number | undefined;
  maxToolRounds?: number | undefined;
  initialReply?: string | undefined;
  priorState?: {
    previousOutput?: string | undefined;
    previousMilestones?: SupervisedWorkerMilestone[] | undefined;
    previousEvidenceJson?: string | undefined;
  };
}

export interface ActiveWorkerEntry {
  record: SupervisedWorkerRecord;
  control: WorkerControl;
  evidence: TaskEvidence;
  checkpoints: string[];
  archived: ArchivedMessage;
  parentAgent: AgentDefinition;
  sandboxPaths?: readonly string[] | undefined;
  startedMs: number;
  initialReply?: string | undefined;
  lastProgressNotifyAt: number;
  lastNotifiedMilestone: string;
  donePromise: Promise<SupervisedWorkerRecord>;
  resolveDone: (record: SupervisedWorkerRecord) => void;
  promise: Promise<void>;
}

export function isTerminalStatus(status: SupervisedWorkerRecord["status"]): boolean {
  return (
    status === "done" || status === "failed" || status === "cancelled" || status === "interrupted"
  );
}

export function canManageRecord(
  record: SupervisedWorkerRecord,
  conversationKey: string,
  actorId: string,
  role: Role,
): boolean {
  if (record.conversationKey !== conversationKey) return false;
  if (record.actorId === actorId) return true;
  return hasRole(role, "admin");
}

export function summarizeRecord(record: SupervisedWorkerRecord, active?: ActiveWorkerEntry) {
  const startedMs = Date.parse(record.startedAt);
  const endedMs = record.endedAt ? Date.parse(record.endedAt) : Date.now();
  const elapsedMs = Number.isFinite(startedMs) ? Math.max(0, endedMs - startedMs) : 0;
  const latestMilestone = record.milestones.at(-1);
  return {
    workerId: record.workerId,
    tier: record.tier,
    mode: record.mode,
    status: record.status,
    actorId: record.actorId,
    task: record.task.slice(0, 180),
    elapsedMs,
    ...(record.dependsOn.length ? { dependsOn: record.dependsOn } : {}),
    ...(record.handoffFrom ? { handoffFrom: record.handoffFrom } : {}),
    ...(record.pipeline ? { pipeline: record.pipeline } : {}),
    ...(latestMilestone ? { latestMilestone: latestMilestone.summary } : {}),
    ...(active
      ? {
          tools: active.control.tools,
          lastTool: active.control.lastTool || undefined,
          cost: active.control.context.snapshot(),
        }
      : {}),
    ...(record.error ? { error: record.error } : {}),
  };
}

export function safeParseJson(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
}

export function buildWorkerHandoffPayload(rec: SupervisedWorkerRecord) {
  return {
    untrusted: true,
    workerId: rec.workerId,
    tier: rec.tier,
    status: rec.status,
    task: rec.task.slice(0, 300),
    ...(rec.output ? { output: rec.output.slice(0, 4000) } : {}),
    ...(rec.evidenceJson ? { evidence: safeParseJson(rec.evidenceJson) } : {}),
  };
}
