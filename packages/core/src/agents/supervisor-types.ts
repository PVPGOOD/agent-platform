import { hasRole, type Role } from "@agent-platform/protocol";
import type { AgentDefinition, WorkerBudgetOverride } from "@agent-platform/domains";
import type { ModelMessage } from "@agent-platform/models";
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
import type { ExecutionLedger } from "./execution-guardrails.js";
import type { LiveRun, WorkerControl } from "./live-run.js";
import { AgentRunner, type TraceSink } from "./runner.js";
import {
  SUPERVISOR_LIMITS,
  TERMINAL_WORKER_STATUSES,
  type SubagentControlAction,
} from "./supervisor-enums.js";
import type { TaskEvidence } from "./task-evidence.js";

export * from "./supervisor-enums.js";

export const DEFAULT_MAX_ACTIVE_ASYNC_PER_CONVERSATION =
  SUPERVISOR_LIMITS.maxActiveAsyncPerConversation;
export const DEFAULT_PROGRESS_THROTTLE_MS = SUPERVISOR_LIMITS.progressThrottleMs;
export const DEFAULT_SHORT_TASK_QUIET_MS = SUPERVISOR_LIMITS.shortTaskQuietMs;
export const DEFAULT_SOFT_SYNC_GRACE_MS = SUPERVISOR_LIMITS.softSyncGraceMs;
export const VOLATILE_RECENT_WINDOW_MS = SUPERVISOR_LIMITS.volatileRecentWindowMs;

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
  progress?: string | undefined;
  budget?: WorkerBudgetOverride | undefined;
}

export interface SubagentControlRequest {
  action: SubagentControlAction | `${SubagentControlAction}`;
  workerId?: string | undefined;
  message?: string | undefined;
  budget?: WorkerBudgetOverride | undefined;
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
  live?: LiveRun | undefined;
  ledger?: ExecutionLedger | undefined;
  allowAsyncPromotion?: boolean | undefined;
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
    meta?: {
      initialReply?: string | undefined;
      batchRecords?: SupervisedWorkerRecord[] | undefined;
    },
  ) => Promise<void>;
  maxActiveAsyncPerConversation?: number | undefined;
  progressThrottleMs?: number | undefined;
  shortTaskQuietMs?: number | undefined;
  softSyncGraceMs?: number | undefined;
  readCacheFor?:
    | ((conversationKey: string, role: Role) => Map<string, Promise<unknown>> | undefined)
    | undefined;
}

export interface LaunchWorkerOptions {
  archived: ArchivedMessage;
  parentAgent: AgentDefinition;
  parentNodeId?: string | null | undefined;
  sandboxPaths?: readonly string[] | undefined;
  sessions?: Map<string, SubagentSession> | undefined;
  initialReply?: string | undefined;
  batchId?: string | undefined;
  batchTasks?: readonly string[] | undefined;
  taskIndex?: number | undefined;
  budget?: WorkerBudgetOverride | undefined;
  ledger?: ExecutionLedger | undefined;
  trace?: TraceSink | undefined;
  priorState?: {
    previousTask?: string | undefined;
    previousRunId?: string | undefined;
    previousSkills?: readonly string[] | undefined;
    previousOutput?: string | undefined;
    previousMilestones?: SupervisedWorkerMilestone[] | undefined;
    previousEvidenceJson?: string | undefined;
    previousMessages?: readonly ModelMessage[] | undefined;
    resumeMessage?: string | undefined;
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
  batchId?: string | undefined;
  inlineConsumed?: boolean | undefined;
  lastProgressNotifyAt: number;
  lastNotifiedMilestone: string;
  donePromise: Promise<SupervisedWorkerRecord>;
  resolveDone: (record: SupervisedWorkerRecord) => void;
  promise: Promise<void>;
  fatalError?: Error | undefined;
}

export function isTerminalStatus(status: SupervisedWorkerRecord["status"]): boolean {
  return TERMINAL_WORKER_STATUSES.has(status);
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
    sessionId: record.workerId,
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

/**
 * Preserves both head (summary/structure) and tail (sources/citations/conclusions) when a
 * subagent payload exceeds `maxChars`, preventing silent tail-clipping of URLs and file:line refs.
 */
export function clipHeadTail(text: string, maxChars: number): { text: string; truncated: boolean } {
  if (text.length <= maxChars) return { text, truncated: false };
  const tailChars = Math.min(1_500, Math.floor(maxChars * 0.25));
  const headChars = Math.max(200, maxChars - tailChars - 90);
  return {
    text: `${text.slice(0, headChars)}\n...(中间省略 ${text.length - headChars - tailChars} 字，原始细节见 evidence.recordIds)...\n${text.slice(-tailChars)}`,
    truncated: true,
  };
}

export function extractCompactEvidence(evidenceJson?: string): Record<string, unknown> | undefined {
  if (!evidenceJson) return undefined;
  const parsed = safeParseJson(evidenceJson);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
  const obj = parsed as Record<string, unknown>;
  const recordIds = Array.isArray(obj.recordIds)
    ? obj.recordIds.filter((id): id is string => typeof id === "string" && id.length > 0).slice(-8)
    : [];
  const scope =
    obj.evidenceScope && typeof obj.evidenceScope === "object"
      ? (obj.evidenceScope as Record<string, unknown>)
      : undefined;
  const rawSources = Array.isArray(obj.sources)
    ? obj.sources
    : Array.isArray(scope?.urls)
      ? scope.urls
      : [];
  const urls = rawSources
    .map((item) =>
      typeof item === "string"
        ? item
        : item && typeof item === "object" && typeof (item as { url?: unknown }).url === "string"
          ? (item as { url: string }).url
          : "",
    )
    .filter((u) => /^https?:\/\//i.test(u))
    .slice(0, 12);
  const fetchedPages = typeof scope?.fetchedPages === "number" ? scope.fetchedPages : undefined;
  const readSourceFiles =
    typeof scope?.readSourceFiles === "number" ? scope.readSourceFiles : undefined;
  const compact: Record<string, unknown> = {
    ...(recordIds.length ? { recordIds } : {}),
    ...(urls.length ? { urls } : {}),
    ...(fetchedPages !== undefined ? { fetchedPages } : {}),
    ...(readSourceFiles !== undefined ? { readSourceFiles } : {}),
  };
  return Object.keys(compact).length ? compact : undefined;
}

export function buildWorkerHandoffPayload(rec: SupervisedWorkerRecord) {
  const clipped = rec.output
    ? clipHeadTail(rec.output, SUPERVISOR_LIMITS.handoffOutputClipChars)
    : undefined;
  return {
    untrusted: true,
    workerId: rec.workerId,
    tier: rec.tier,
    status: rec.status,
    task: rec.task.slice(0, 600),
    ...(clipped ? { output: clipped.text } : {}),
    ...(clipped?.truncated ? { outputTruncated: true } : {}),
    ...(rec.evidenceJson ? { evidence: safeParseJson(rec.evidenceJson) } : {}),
  };
}
