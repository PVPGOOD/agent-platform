import type { AgentBudget, AgentDefinition, WorkerBudgetOverride } from "@agent-platform/domains";

/**
 * Single source of truth for runtime execution safety guardrails across main runs,
 * synchronous subagent dispatch, and asynchronous supervised workers.
 *
 * Design boundary:
 * - Task depth and breadth are semantic choices guided by prompt/context, NOT hardcoded token quotas.
 * - `chat.main` may dynamically adapt per-task `wallMs`, `maxOutputTokens`, and `reasoningEffort`
 *   for a worker within platform safety ceilings via `WorkerBudgetOverride`.
 * - Runtime enforces only physical safety invariants: runaway-loop ceilings (with graceful evidence
 *   salvage), stream anomaly caps, duplicate-call loop detection, and context-window auto-compaction.
 */
export const EXECUTION_GUARDRAILS = {
  /** Unified runaway-loop ceiling for model calls per ledger (sync & async share the same cap). */
  defaultMaxModelCalls: 80,
  /** Unified runaway-loop ceiling for tool calls per ledger (sync & async share the same cap). */
  defaultMaxToolCalls: 160,
  /** Hard upper bound on loop iterations in AgentRunner. */
  maxLoopTurnsCap: 100,
  /** Extra model calls reserved when hitting a cap so collected evidence is synthesized instead of lost. */
  salvageGraceModelCalls: 2,
  /** Dynamic worker wall-clock timeout floor (ms). */
  minWorkerWallMs: 5_000,
  /** Dynamic worker wall-clock timeout ceiling (ms, 30 min). */
  maxWorkerWallMs: 1_800_000,
  /** Minimum explicit per-request output token cap. */
  minOutputTokens: 16,
  /** Maximum explicit per-request output token cap (128k, also used on length-limit retry scaling). */
  maxOutputTokensCeiling: 131_072,
  /** Default single-response output character anomaly cap when `budget.maxOutputCharacters` is omitted. */
  defaultMaxOutputCharacters: 200_000,
  /** Maximum tool calls accepted from a single streamed model response. */
  maxToolCallsPerStream: 40,
  /** Maximum serialized tool message size inserted back into model context. */
  maxToolResultCharacters: 64_000,
  /** Consecutive identical tool+args invocations before aborting as a stuck loop. */
  maxDuplicateToolCalls: 3,
  /** Maximum nested agent execution depth. */
  maxExecutionDepth: 2,
  /** Context-window occupancy threshold that triggers automatic in-place compaction of older worker tool outputs. */
  workerAutoCompactRatio: 0.75,
  /** Maximum tool call batch concurrency for read-only tool batches. */
  maxReadOnlyBatchConcurrency: 6,
} as const;

export interface ExecutionLedger {
  modelCalls: number;
  toolCalls: number;
  maxModelCalls: number;
  maxToolCalls: number;
}

export function createExecutionLedger(
  overrides?: Partial<Pick<ExecutionLedger, "maxModelCalls" | "maxToolCalls">>,
): ExecutionLedger {
  return {
    modelCalls: 0,
    toolCalls: 0,
    maxModelCalls: overrides?.maxModelCalls ?? EXECUTION_GUARDRAILS.defaultMaxModelCalls,
    maxToolCalls: overrides?.maxToolCalls ?? EXECUTION_GUARDRAILS.defaultMaxToolCalls,
  };
}

/**
 * Applies a dynamic task-scoped budget override from `chat.main` onto a worker definition,
 * clamped strictly within platform safety ceilings.
 */
export function applyWorkerBudgetOverride(
  definition: AgentDefinition,
  override?: WorkerBudgetOverride,
): Pick<AgentDefinition, "budget" | "reasoningEffort"> {
  const budget: AgentBudget = { ...definition.budget };
  if (override?.wallMs !== undefined && Number.isFinite(override.wallMs)) {
    budget.wallMs = Math.min(
      EXECUTION_GUARDRAILS.maxWorkerWallMs,
      Math.max(EXECUTION_GUARDRAILS.minWorkerWallMs, Math.round(override.wallMs)),
    );
  }
  if (override?.maxOutputTokens !== undefined && Number.isFinite(override.maxOutputTokens)) {
    budget.maxOutputTokens = Math.min(
      EXECUTION_GUARDRAILS.maxOutputTokensCeiling,
      Math.max(EXECUTION_GUARDRAILS.minOutputTokens, Math.round(override.maxOutputTokens)),
    );
  }
  const reasoningEffort = override?.reasoningEffort ?? definition.reasoningEffort;
  return {
    budget,
    ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
  };
}

/**
 * Resolves the per-request `maxOutputTokens`:
 * - `undefined` defers to the model/provider native output ceiling.
 * - On a `max_tokens` truncation retry, doubles an explicit cap up to `maxOutputTokensCeiling` (128k).
 */
export function resolveRequestMaxOutputTokens(
  budget: Pick<AgentBudget, "maxOutputTokens">,
  isLengthRetry: boolean,
): number | undefined {
  if (budget.maxOutputTokens === undefined) return undefined;
  return isLengthRetry
    ? Math.min(budget.maxOutputTokens * 2, EXECUTION_GUARDRAILS.maxOutputTokensCeiling)
    : budget.maxOutputTokens;
}

export function resolveMaxOutputCharacters(
  budget: Pick<AgentBudget, "maxOutputCharacters">,
): number {
  return budget.maxOutputCharacters ?? EXECUTION_GUARDRAILS.defaultMaxOutputCharacters;
}

export function resolveMaxLoopTurns(
  maxToolRounds: number | undefined,
  ledger: ExecutionLedger | undefined,
): number {
  if (maxToolRounds !== undefined && Number.isFinite(maxToolRounds)) {
    return Math.min(EXECUTION_GUARDRAILS.maxLoopTurnsCap, maxToolRounds + 5);
  }
  return Math.min(
    EXECUTION_GUARDRAILS.maxLoopTurnsCap,
    ledger?.maxModelCalls ?? EXECUTION_GUARDRAILS.defaultMaxModelCalls,
  );
}

export function isLedgerSafetyCapReached(ledger: ExecutionLedger | undefined): boolean {
  if (!ledger) return false;
  return ledger.modelCalls >= ledger.maxModelCalls || ledger.toolCalls >= ledger.maxToolCalls;
}
