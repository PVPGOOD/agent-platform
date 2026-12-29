import type { ReasoningEffort } from "@agent-platform/models";

export interface AgentBudget {
  /** Single-agent wall-clock execution timeout in milliseconds (independent per agent). */
  wallMs: number;
  /** Optional per-request max output tokens; omit to defer to the provider/model default limit. */
  maxOutputTokens?: number | undefined;
  /** Optional per-request output character guardrail; omit to use the runtime anomaly ceiling. */
  maxOutputCharacters?: number | undefined;
  /** Main agent (`chat.main`) working-context auto-compaction cap; ignored by other agents. */
  maxContextTokens?: number | undefined;
}

/**
 * Per-task dynamic worker budget override that `chat.main` can supply for a specific domain
 * or depth when spawning/resuming a worker. Bounded by runtime platform safety ceilings.
 */
export interface WorkerBudgetOverride {
  wallMs?: number | undefined;
  maxOutputTokens?: number | undefined;
  reasoningEffort?: ReasoningEffort | undefined;
}

/**
 * Legacy built-in default budgets from prior releases (with retired `softTotalTokens` stripped).
 * Matching persisted bindings automatically migrate back to the current version's defaults.
 */
const RETIRED_BUILTIN_DEFAULTS: Readonly<Record<string, readonly AgentBudget[]>> = {
  "chat.main": [
    {
      wallMs: 300_000,
      maxOutputTokens: 16_384,
      maxOutputCharacters: 60_000,
      maxContextTokens: 256_000,
    },
  ],
  "worker.fast": [
    {
      wallMs: 120_000,
      maxOutputTokens: 8_192,
      maxOutputCharacters: 24_000,
    },
  ],
  "worker.heavy": [
    {
      wallMs: 240_000,
      maxOutputTokens: 16_384,
      maxOutputCharacters: 24_000,
    },
  ],
};

export function isSameAgentBudget(a: Partial<AgentBudget> | undefined, b: AgentBudget): boolean {
  if (!a) return true;
  return (
    a.wallMs === b.wallMs &&
    (a.maxOutputTokens ?? undefined) === (b.maxOutputTokens ?? undefined) &&
    (a.maxOutputCharacters ?? undefined) === (b.maxOutputCharacters ?? undefined) &&
    (a.maxContextTokens ?? undefined) === (b.maxContextTokens ?? undefined)
  );
}

export function normalizeAgentBudget(
  budget: AgentBudget,
  options?: { allowContextCap?: boolean | undefined },
): AgentBudget {
  const allowContextCap = options?.allowContextCap ?? true;
  return {
    wallMs: budget.wallMs,
    ...(budget.maxOutputTokens !== undefined ? { maxOutputTokens: budget.maxOutputTokens } : {}),
    ...(budget.maxOutputCharacters !== undefined
      ? { maxOutputCharacters: budget.maxOutputCharacters }
      : {}),
    ...(allowContextCap && budget.maxContextTokens !== undefined
      ? { maxContextTokens: budget.maxContextTokens }
      : {}),
  };
}

/**
 * Sanitizes a persisted budget record during config load/migration:
 * - Drops retired fields (e.g. `softTotalTokens`) so strict schemas stay valid across upgrades.
 * - Drops `maxContextTokens` on non-main agents where it has no effect.
 * - Migrates untouched historical built-in defaults back to `undefined` (inherit current defaults).
 */
export function migrateStoredAgentBudget(
  raw: Record<string, unknown> | undefined,
  agentId: string,
  currentDefault: AgentBudget,
): { budget: AgentBudget | undefined; changed: boolean } {
  if (!raw || typeof raw !== "object") return { budget: undefined, changed: false };
  const wallMs = typeof raw.wallMs === "number" ? raw.wallMs : currentDefault.wallMs;
  const maxOutputTokens = typeof raw.maxOutputTokens === "number" ? raw.maxOutputTokens : undefined;
  const maxOutputCharacters =
    typeof raw.maxOutputCharacters === "number" ? raw.maxOutputCharacters : undefined;
  const allowContextCap = agentId === "chat.main";
  const maxContextTokens =
    allowContextCap && typeof raw.maxContextTokens === "number" ? raw.maxContextTokens : undefined;

  const cleaned = normalizeAgentBudget(
    { wallMs, maxOutputTokens, maxOutputCharacters, maxContextTokens },
    { allowContextCap },
  );
  const retiredDefaults = RETIRED_BUILTIN_DEFAULTS[agentId] ?? [];
  const matchesDefault =
    isSameAgentBudget(cleaned, currentDefault) ||
    retiredDefaults.some((legacy) => isSameAgentBudget(cleaned, legacy));
  if (matchesDefault) {
    return { budget: undefined, changed: true };
  }

  const knownKeys = new Set([
    "wallMs",
    "maxOutputTokens",
    "maxOutputCharacters",
    ...(allowContextCap ? ["maxContextTokens"] : []),
  ]);
  const hadUnknownOrDisallowedKey = Object.keys(raw).some((key) => !knownKeys.has(key));
  return {
    budget: cleaned,
    changed: hadUnknownOrDisallowedKey || raw.wallMs !== cleaned.wallMs,
  };
}
