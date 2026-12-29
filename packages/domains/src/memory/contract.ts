/**
 * Memory v2 physical contract:
 * - Closed physical axes (never grow with new user hobbies/domains):
 *   1) `scope`:     "user" | "private" | "group"
 *   2) `tier`:      "core" | "index" | "ephemeral"
 *   3) `sensitive`: boolean (blocks outbound sharing to subagents / public search)
 * - Open semantic fields (`topic`, `slot`, `aliases`, `tags`) are model-authored and unrestricted.
 */

export const MEMORY_SCOPES = ["user", "private", "group"] as const;
export type MemoryScope = (typeof MEMORY_SCOPES)[number];

export const MEMORY_TIERS = ["core", "index", "ephemeral"] as const;
export type MemoryTierV2 = (typeof MEMORY_TIERS)[number];

export const MEMORY_STATUSES_V2 = ["active", "retired", "forgotten", "disputed"] as const;
export type MemoryStatusV2 = (typeof MEMORY_STATUSES_V2)[number];

export const MEMORY_SOURCES_V2 = ["self", "operator", "inferred", "derived"] as const;
export type MemorySourceV2 = (typeof MEMORY_SOURCES_V2)[number];

export const MEMORY_ATOMIC_CONTENT_MAX = 240;
export const MEMORY_DIGEST_TOPIC_MAX = 32;
export const MEMORY_DIGEST_SUMMARY_MAX = 160;
export const MEMORY_SLOT_MAX = 48;
export const MEMORY_TOPIC_MAX = 32;
export const MEMORY_ALIAS_MAX = 32;
export const MEMORY_TAG_MAX = 24;
export const MEMORY_MAX_ALIASES = 8;
export const MEMORY_MAX_TAGS = 6;

export const MEMORY_CONVERGENCE_LIMITS = {
  corePerUser: 20,
  corePerGroup: 12,
  ephemeralPerUser: 8,
  indexPerUser: 120,
  groupPerConversation: 60,
  activeDigestsInContext: 6,
} as const;

export const MEMORY_DEFAULT_HALF_LIFE_HOURS = {
  core: 180 * 24,
  index: 90 * 24,
  ephemeral: 48,
} as const;

export interface MemoryAccessEntry {
  ownerKind: "user" | "group";
  ownerId: string;
  scope: MemoryScope;
  tier: MemoryTierV2;
  sensitive: boolean;
  sourceConversationKey: string | null;
  status: MemoryStatusV2;
  expiresAt?: string | null;
}

export type MemoryViewer =
  | {
      kind: "chat";
      userId: string;
      conversationKey: string;
      isPrivate: boolean;
    }
  | {
      kind: "subagent";
      userId: string;
      conversationKey: string;
      isPrivate: boolean;
    }
  | {
      kind: "public_search";
      userId: string;
    }
  | {
      kind: "console";
      includePrivate?: boolean;
    };

export interface MemoryHintEntry extends MemoryAccessEntry {
  topic: string;
  slot: string;
  aliases: readonly string[];
  tags: readonly string[];
}

export interface DomainHint {
  topic: string;
  terms: string[];
}

/**
 * Single physical firewall governing every read path (L0/L1/L2/volatileTail/subagent/search/console).
 */
export function canReadMemory(
  entry: MemoryAccessEntry,
  viewer: MemoryViewer,
  nowMs = Date.now(),
): boolean {
  if (viewer.kind === "console") {
    if (entry.scope === "private" && viewer.includePrivate === false) return false;
    return true;
  }
  if (entry.status !== "active") return false;
  if (entry.tier === "ephemeral" && entry.expiresAt) {
    const exp = Date.parse(entry.expiresAt);
    if (Number.isFinite(exp) && exp <= nowMs) return false;
  }

  if (viewer.kind === "public_search") {
    return (
      entry.scope === "user" &&
      !entry.sensitive &&
      entry.ownerKind === "user" &&
      entry.ownerId === viewer.userId
    );
  }

  if (entry.scope === "private") {
    // Strictly sealed to the owning user inside the exact private DM conversation.
    if (viewer.kind === "subagent") return false;
    return (
      viewer.isPrivate &&
      entry.ownerKind === "user" &&
      entry.ownerId === viewer.userId &&
      entry.sourceConversationKey !== null &&
      entry.sourceConversationKey === viewer.conversationKey
    );
  }

  if (entry.scope === "group") {
    return entry.ownerKind === "group" && entry.ownerId === viewer.conversationKey;
  }

  // scope === "user"
  if (entry.ownerKind !== "user" || entry.ownerId !== viewer.userId) return false;
  if (viewer.kind === "subagent" && entry.sensitive) return false;
  return true;
}

/**
 * Extracts non-sensitive, user-scoped domain hints for concurrent concept disambiguation
 * (`worker.fast` / `worker.heavy`). Physically impossible for `private` or `sensitive=true` entries to leak.
 */
export function extractDomainHints(
  entries: readonly MemoryHintEntry[],
  userId: string,
  maxHints = 4,
): DomainHint[] {
  const viewer: MemoryViewer = { kind: "public_search", userId };
  const byTopic = new Map<string, Set<string>>();
  for (const entry of entries) {
    if (!canReadMemory(entry, viewer)) continue;
    const topic = entry.topic.trim();
    if (!topic) continue;
    let terms = byTopic.get(topic);
    if (!terms) {
      terms = new Set<string>();
      byTopic.set(topic, terms);
    }
    if (entry.slot.trim()) terms.add(entry.slot.trim());
    for (const alias of entry.aliases) {
      const clean = alias.trim();
      if (clean) terms.add(clean);
    }
    for (const tag of entry.tags) {
      const clean = tag.trim();
      if (clean) terms.add(clean);
    }
  }
  const hints: DomainHint[] = [];
  for (const [topic, terms] of byTopic) {
    if (hints.length >= maxHints) break;
    hints.push({ topic, terms: [...terms].slice(0, 6) });
  }
  return hints;
}

/**
 * Normalizes a free-form slot name by stripping redundant leading speaker nickname prefixes
 * (e.g. "Alice: 咖啡口味" -> "咖啡口味") while preserving intentional labels when no speaker match.
 */
export function normalizeMemorySlot(rawSlot: string, knownNames: readonly string[] = []): string {
  let slot = rawSlot.trim().replace(/\s+/g, " ");
  const colonIdx = slot.search(/[:：]/);
  if (colonIdx > 0 && colonIdx <= 24) {
    const prefix = slot.slice(0, colonIdx).trim();
    const rest = slot.slice(colonIdx + 1).trim();
    const prefixLower = prefix.toLowerCase();
    const matchesSpeaker = knownNames.some((name) => {
      const clean = name.trim().toLowerCase();
      return clean.length >= 1 && (prefixLower === clean || prefixLower.includes(clean));
    });
    if (rest && matchesSpeaker) {
      slot = rest;
    }
  }
  return slot.slice(0, MEMORY_SLOT_MAX);
}

/**
 * Enforces anti-bloat atomic memory constraints at the code boundary:
 * - non-empty and <= MEMORY_ATOMIC_CONTENT_MAX (240 chars)
 * - rejects multi-timestamp diary dumps (>= 3 HH:MM stamps in one entry)
 */
export function validateAtomicMemoryContent(
  raw: string,
): { ok: true; value: string } | { ok: false; reason: "empty" | "too_long" | "timestamp_diary" } {
  const cleaned = raw.replace(/\s+/g, " ").trim();
  if (!cleaned) return { ok: false, reason: "empty" };
  if (cleaned.length > MEMORY_ATOMIC_CONTENT_MAX) return { ok: false, reason: "too_long" };
  const hhmmCount = cleaned.match(/\b\d{1,2}:\d{2}\b/g)?.length ?? 0;
  if (hhmmCount >= 3) return { ok: false, reason: "timestamp_diary" };
  return { ok: true, value: cleaned };
}

export function normalizeStringList(
  values: readonly string[] | undefined,
  maxItems: number,
  maxLen: number,
): string[] {
  if (!values?.length) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of values) {
    const clean = raw.trim().slice(0, maxLen);
    if (!clean) continue;
    const key = clean.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(clean);
    if (out.length >= maxItems) break;
  }
  return out;
}
