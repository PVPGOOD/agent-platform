import type { ModelPricingView, PricingCatalogMeta } from "@agent-platform/api-contracts";
import type { PlatformStore } from "@agent-platform/store";

export const MODELS_DEV_API_URL = "https://models.dev/api.json";
const SETTINGS_KEY = "pricing.models_dev_cache_v1";
const CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const FETCH_TIMEOUT_MS = 8_000;

interface CompactRate {
  /** USD per 1M uncached input tokens */
  i: number;
  /** USD per 1M cached input read tokens (null if unavailable) */
  c: number | null;
  /** USD per 1M output tokens */
  o: number;
}

interface StoredPricingCache {
  syncedAt: string;
  entries: Record<string, CompactRate>;
}

/**
 * Built-in baseline pricing (USD per 1M tokens) used when offline or before
 * models.dev finishes syncing. Primary focus is DeepSeek official pricing plus
 * major frontier models as a resilient offline fallback.
 */
const BUILTIN_PRICING: Record<string, CompactRate> = {
  // DeepSeek official baseline rates (USD / 1M tokens)
  "deepseek-flash": { i: 0.15, c: 0.003, o: 0.6 },
  "deepseek-v4-flash": { i: 0.15, c: 0.003, o: 0.6 },
  "deepseek-v4-flash-vision-exp": { i: 0.15, c: 0.003, o: 0.6 },
  "deepseek-v4-pro": { i: 0.66, c: 0.022, o: 1.98 },
  "deepseek-pro": { i: 0.66, c: 0.022, o: 1.98 },
  "deepseek-chat": { i: 0.28, c: 0.028, o: 0.42 },
  "deepseek-reasoner": { i: 0.28, c: 0.028, o: 0.42 },
  "deepseek-v3": { i: 0.28, c: 0.028, o: 0.42 },
  "deepseek-v3.1": { i: 0.28, c: 0.028, o: 0.42 },
  "deepseek-v3.2": { i: 0.28, c: 0.028, o: 0.42 },
  "deepseek-r1": { i: 0.55, c: 0.14, o: 2.19 },
  // Common frontier fallback rates
  "gpt-4o": { i: 2.5, c: 1.25, o: 10 },
  "gpt-4o-mini": { i: 0.15, c: 0.075, o: 0.6 },
  "gpt-4.1": { i: 2, c: 0.5, o: 8 },
  "gpt-4.1-mini": { i: 0.4, c: 0.1, o: 1.6 },
  "claude-sonnet-4": { i: 3, c: 0.3, o: 15 },
  "claude-3.5-sonnet": { i: 3, c: 0.3, o: 15 },
  "gemini-2.5-flash": { i: 0.3, c: 0.03, o: 2.5 },
  "gemini-2.5-pro": { i: 1.25, c: 0.125, o: 10 },
};

/** Preferred upstream providers in models.dev when multiple providers expose the same model ID. */
const PREFERRED_PROVIDERS = new Set([
  "deepseek",
  "openai",
  "anthropic",
  "google",
  "xai",
  "mistral",
  "alibaba",
  "moonshotai",
  "zhipuai",
  "minimax",
]);

function normalizeModelId(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/:(?:free|beta|exacto|extended|thinking)$/i, "");
}

function candidateKeys(remoteModelId: string): string[] {
  const norm = normalizeModelId(remoteModelId);
  if (!norm) return [];
  const out: string[] = [];
  const push = (key: string) => {
    const clean = key.trim();
    if (clean && !out.includes(clean)) out.push(clean);
  };

  push(norm);
  // Strip provider prefix (e.g. "deepseek/deepseek-flash" or "openai/gpt-4o")
  const slashIdx = norm.lastIndexOf("/");
  const base = slashIdx >= 0 ? norm.slice(slashIdx + 1) : norm;
  push(base);

  // Strip reasoning/effort/variant suffixes (e.g. "deepseek-flash-thinking", "gpt-5-low")
  const strippedEffort = base.replace(
    /-(?:thinking|minimal|low|medium|high|xhigh|non-thinking)$/i,
    "",
  );
  push(strippedEffort);

  // Version-normalized DeepSeek aliases (e.g. "deepseek-v4.1-flash" -> "deepseek-v4-flash", "deepseek-flash")
  if (strippedEffort.includes("deepseek")) {
    const majorVer = strippedEffort.replace(/(deepseek-v\d+)\.\d+/g, "$1");
    push(majorVer);
    if (majorVer.includes("flash")) push("deepseek-flash");
    if (majorVer.includes("pro")) push("deepseek-v4-pro");
    if (majorVer.includes("reasoner")) push("deepseek-reasoner");
    if (majorVer.includes("chat")) push("deepseek-chat");
  }

  // Strip trailing date stamps like "-20250514" or "-2025-04-14"
  const noDate = strippedEffort.replace(/-\d{4}-?\d{2}-?\d{2}$/, "");
  push(noDate);

  return out;
}

function validRateNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

/**
 * Parses a models.dev `/api.json` payload into a compact normalized lookup table.
 * Exported for deterministic unit testing.
 */
export function parseModelsDevPayload(payload: unknown): Record<string, CompactRate> {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return {};
  const entries: Record<string, CompactRate> = {};
  const fromPreferred = new Set<string>();

  for (const [providerKey, providerVal] of Object.entries(payload as Record<string, unknown>)) {
    if (!providerVal || typeof providerVal !== "object" || Array.isArray(providerVal)) continue;
    const models = (providerVal as { models?: unknown }).models;
    if (!models || typeof models !== "object" || Array.isArray(models)) continue;
    const isPreferred = PREFERRED_PROVIDERS.has(providerKey.toLowerCase());

    for (const [modelKey, modelVal] of Object.entries(models as Record<string, unknown>)) {
      if (!modelVal || typeof modelVal !== "object" || Array.isArray(modelVal)) continue;
      const cost = (modelVal as { cost?: unknown }).cost;
      if (!cost || typeof cost !== "object" || Array.isArray(cost)) continue;
      const c = cost as Record<string, unknown>;
      const input = validRateNumber(c.input);
      const output = validRateNumber(c.output);
      if (input === null || output === null) continue;
      const cacheRead = validRateNumber(c.cache_read);
      const rate: CompactRate = { i: input, c: cacheRead, o: output };

      const idField = (modelVal as { id?: unknown }).id;
      const rawIds = [modelKey, typeof idField === "string" ? idField : ""];
      for (const rawId of rawIds) {
        const norm = normalizeModelId(rawId);
        if (!norm) continue;
        const slashIdx = norm.lastIndexOf("/");
        const shortId = slashIdx >= 0 ? norm.slice(slashIdx + 1) : norm;

        for (const key of [norm, shortId]) {
          if (!entries[key] || (isPreferred && !fromPreferred.has(key))) {
            entries[key] = rate;
            if (isPreferred) fromPreferred.add(key);
          }
        }
      }
    }
  }

  return entries;
}

export function computeCallCost(
  rate: ModelPricingView | null,
  input: number | null,
  output: number | null,
  cachedInput: number | null,
): { costUsd: number; cacheSavedUsd: number } | null {
  if (!rate) return null;
  if (input === null && output === null) return null;
  const safeInput = input !== null && Number.isFinite(input) ? Math.max(0, input) : 0;
  const safeOutput = output !== null && Number.isFinite(output) ? Math.max(0, output) : 0;
  const safeCached =
    cachedInput !== null && Number.isFinite(cachedInput)
      ? Math.min(safeInput, Math.max(0, cachedInput))
      : 0;
  const uncachedInput = Math.max(0, safeInput - safeCached);
  const cacheReadRate = rate.cacheReadPerMillion ?? rate.inputPerMillion;

  const costUsd =
    (uncachedInput * rate.inputPerMillion +
      safeCached * cacheReadRate +
      safeOutput * rate.outputPerMillion) /
    1_000_000;

  const cacheSavedUsd =
    safeCached > 0 &&
    rate.cacheReadPerMillion !== null &&
    rate.inputPerMillion > rate.cacheReadPerMillion
      ? (safeCached * (rate.inputPerMillion - rate.cacheReadPerMillion)) / 1_000_000
      : 0;

  return { costUsd, cacheSavedUsd };
}

export class ModelPricingCatalog {
  private entries: Record<string, CompactRate> = {};
  private syncedAt: string | null = null;
  private inflight: Promise<boolean> | null = null;
  private lastAttemptMs = 0;

  constructor(
    private readonly store?: PlatformStore,
    private readonly fetchImpl: typeof fetch = fetch,
    private readonly apiUrl: string = MODELS_DEV_API_URL,
  ) {
    this.loadFromStore();
  }

  private loadFromStore(): void {
    if (!this.store) return;
    const raw = this.store.settings.get<Partial<StoredPricingCache>>(SETTINGS_KEY);
    if (!raw || typeof raw !== "object") return;
    if (raw.entries && typeof raw.entries === "object") {
      this.entries = raw.entries;
      this.syncedAt = typeof raw.syncedAt === "string" ? raw.syncedAt : null;
    }
  }

  private isFresh(nowMs = Date.now()): boolean {
    if (!this.syncedAt || Object.keys(this.entries).length === 0) return false;
    const parsed = Date.parse(this.syncedAt);
    return Number.isFinite(parsed) && nowMs - parsed < CACHE_TTL_MS;
  }

  /** Triggers a fail-open background sync if the cached models.dev table is stale. */
  ensureFreshInBackground(): void {
    const now = Date.now();
    if (this.isFresh(now) || this.inflight) return;
    // Avoid hammering on repeated failures; wait at least 5 minutes between failed attempts
    if (now - this.lastAttemptMs < 5 * 60_000) return;
    void this.refresh().catch(() => {});
  }

  async refresh(force = false): Promise<boolean> {
    if (!force && this.isFresh()) return true;
    if (this.inflight) return this.inflight;
    this.lastAttemptMs = Date.now();
    const task = (async () => {
      try {
        const response = await this.fetchImpl(this.apiUrl, {
          headers: { accept: "application/json" },
          signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
        });
        if (!response.ok) return false;
        const payload = await response.json();
        const parsed = parseModelsDevPayload(payload);
        if (Object.keys(parsed).length === 0) return false;
        this.entries = parsed;
        this.syncedAt = new Date().toISOString();
        this.store?.settings.set(SETTINGS_KEY, {
          syncedAt: this.syncedAt,
          entries: this.entries,
        });
        return true;
      } catch {
        return false;
      } finally {
        this.inflight = null;
      }
    })();
    this.inflight = task;
    return task;
  }

  lookup(remoteModelId: string | null | undefined, simulated = false): ModelPricingView | null {
    if (simulated || !remoteModelId) return null;
    const keys = candidateKeys(remoteModelId);
    for (const key of keys) {
      const synced = this.entries[key];
      if (synced) {
        return {
          inputPerMillion: synced.i,
          cacheReadPerMillion: synced.c,
          outputPerMillion: synced.o,
          source: "models.dev",
        };
      }
    }
    for (const key of keys) {
      const builtin = BUILTIN_PRICING[key];
      if (builtin) {
        return {
          inputPerMillion: builtin.i,
          cacheReadPerMillion: builtin.c,
          outputPerMillion: builtin.o,
          source: "builtin",
        };
      }
    }
    return null;
  }

  meta(): PricingCatalogMeta {
    const syncedCount = Object.keys(this.entries).length;
    if (syncedCount > 0) {
      return {
        source: "models.dev",
        modelCount: syncedCount,
        syncedAt: this.syncedAt,
      };
    }
    return {
      source: "builtin (DeepSeek)",
      modelCount: Object.keys(BUILTIN_PRICING).length,
      syncedAt: null,
    };
  }
}
