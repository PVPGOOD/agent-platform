/**
 * Single source of truth for Subagent / Progress state-machine enums and runtime limits.
 * Eliminates scattered raw string comparisons and duplicated magic timeouts across core.
 */

export enum WorkerTier {
  Fast = "fast",
  Heavy = "heavy",
}

export enum WorkerMode {
  Sync = "sync",
  Async = "async",
  VerifySilent = "verify_silent",
}

export enum WorkerStatus {
  Queued = "queued",
  Running = "running",
  Paused = "paused",
  Done = "done",
  Failed = "failed",
  Cancelled = "cancelled",
  Interrupted = "interrupted",
}

export enum SubagentControlAction {
  List = "list",
  Inspect = "inspect",
  Steer = "steer",
  Pause = "pause",
  Resume = "resume",
  Finalize = "finalize",
  Cancel = "cancel",
}

export enum SubagentResultStatus {
  Ok = "ok",
  Accepted = "accepted",
  Completed = "completed",
  Partial = "partial",
  PromotedAsync = "promoted_async",
  Resumed = "resumed",
  Steered = "steered",
  Pausing = "pausing",
  Finalizing = "finalizing",
  Cancelling = "cancelling",
  Cancelled = "cancelled",
  AlreadyRunning = "already_running",
  AlreadyFinished = "already_finished",
  LimitReached = "limit_reached",
  Unavailable = "unavailable",
  NotFound = "not_found",
  Ambiguous = "ambiguous",
  Invalid = "invalid",
}

export enum ProgressPhase {
  MainTurnRunning = "main_turn_running",
  BackgroundWorkerRunning = "background_worker_running",
}

export enum ProgressNodeName {
  TurnCheck = "turn.progress_check",
  SubagentCheck = "subagent.progress_check",
}

export enum ProgressDecisionKind {
  Reply = "reply",
  Silent = "silent",
}

export enum ProgressDecisionStateEnum {
  Observing = "observing",
  CheckPending = "check_pending",
  Notified = "notified",
  Suppressed = "suppressed",
  Completed = "completed",
}

export enum ProgressTriggerReasonEnum {
  LongWait = "long_wait",
  MajorProgress = "major_progress",
  BatchPartial = "batch_partial",
  PipelineTransition = "pipeline_transition",
  BlockerInterrupt = "blocker_interrupt",
}

export const TERMINAL_WORKER_STATUSES: ReadonlySet<string> = new Set([
  WorkerStatus.Done,
  WorkerStatus.Failed,
  WorkerStatus.Cancelled,
  WorkerStatus.Interrupted,
]);

export const SUPERVISOR_LIMITS = {
  maxActiveAsyncPerConversation: 3,
  progressThrottleMs: 12_000,
  shortTaskQuietMs: 10_000,
  softSyncGraceMs: 10_000,
  volatileRecentWindowMs: 5 * 60 * 1000,
  warmTranscriptTtlMs: 10 * 60 * 1000,
  warmTranscriptMaxEntries: 16,
  warmTranscriptMaxChars: 240_000,
  workerWatchdogTickMs: 10_000,
  turnWatchdogTickMs: 4_000,
  turnWatchdogInitialWaitMs: 16_000,
  turnWatchdogIdleFirstTurnMs: 30_000,
  completeWaitIdleMs: 30_000,
  conversationProgressCooldownMs: 18_000,
  maxAutoResumeAttempts: 3,
  singleOutputClipChars: 12_000,
  batchOutputClipChars: 9_000,
  handoffOutputClipChars: 8_000,
  readCacheTtlMs: 120_000,
  readCacheMaxEntries: 64,
  readCacheMaxBuckets: 128,
} as const;

export const PROGRESS_MACHINE_DEFAULTS = {
  initialWaitMs: 12_000,
  replyCooldownMs: 22_000,
  progressCooldownMs: 12_000,
  silentBackoffMs: [18_000, 30_000, 45_000] as readonly number[],
  maxChecks: 6,
  maxReplies: 3,
  minAdaptiveCheckSeconds: 15,
  maxAdaptiveCheckSeconds: 45,
} as const;
