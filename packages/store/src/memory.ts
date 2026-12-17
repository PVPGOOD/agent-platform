import { now } from "@agent-platform/protocol";
import type { StoreDatabase } from "./database.js";
import type { ArchivedMessage } from "./records.js";
import type { SettingsRepository } from "./settings.js";
import type { UsersRepository } from "./users.js";

export type MemoryKind =
  "profile" | "preference" | "summary" | "consensus" | "background" | "decision";
export type MemoryHorizon = "short" | "medium" | "long";
export type MemoryActivation = "global" | "contextual";
export type MemoryScopeMode = "global" | "conversation";

export interface ConsolidationSnapshot {
  createdItemIds: string[];
  addedVersions: { itemId: string; revision: number }[];
  closedVersions: { itemId: string; revision: number }[];
}

export interface MemoryMeta {
  horizon: MemoryHorizon;
  activation: MemoryActivation;
  scopeMode: MemoryScopeMode;
  tags: string[];
}

export interface MemorySubjectSummary {
  id: string;
  name: string;
  userId: string;
  platform: string;
  activeCount: number;
  retiredCount: number;
  latestAt: string | null;
}

export interface MessageMemoryCaptureSummary {
  status: "captured" | "none" | "failed";
  accepted: number;
  durationMs?: number;
  error?: string;
  items: MemoryEntry[];
}

type Status = "active" | "disputed";
type Key = { subject: string; kind: MemoryKind; slot: string };
type Version = {
  revision: number;
  content: string;
  status: Status;
  source: "self" | "operator" | "derived";
  evidenceId: string | null;
  validFrom: string;
  validTo: string | null;
};
type RawEntry = Key &
  Version & {
    id: string;
    conversationId: string;
    conversationName: string | null;
    subjectName: string | null;
    horizon: string | null;
    activation: string | null;
    scopeMode: string | null;
    tags: string | null;
    metaVersion: number | null;
  };
export type MemoryEntry = Key &
  Version &
  MemoryMeta & {
    id: string;
    conversationId: string;
    conversationName: string | null;
    subjectName: string | null;
    legacy: boolean;
  };

const CURRENT_META_VERSION = 1;

const EPISODIC_SLOT_RE =
  /^(?:近期|临时|当前|短期|状态|近日|最近)(?:[：:\s]|健康|睡眠|身体|心情|日程|计划|动态|病况|状况|作息|失眠)/;
const MEDIUM_SLOT_RE = /^(?:阶段|在追|在打|关注|项目|生态|仓库|研发|维护|研究|学习)/;
const GLOBAL_SLOT_RE =
  /^(?:称呼|称谓|身份|背景|居住|所在|性格|口癖|说话|风格|沟通|回答|表达|人设|语气|雷点|边界|忌口|作息|健康|近期|临时|状态)/;

function parseHorizon(
  raw: string | null | undefined,
  slot: string,
  kind: MemoryKind,
): MemoryHorizon {
  if (raw === "short" || raw === "medium" || raw === "long") return raw;
  if (kind === "summary" || EPISODIC_SLOT_RE.test(slot.trim())) return "short";
  if (MEDIUM_SLOT_RE.test(slot.trim())) return "medium";
  return "long";
}

function parseActivation(
  raw: string | null | undefined,
  slot: string,
  kind: MemoryKind,
  subject: string,
): MemoryActivation {
  if (raw === "global" || raw === "contextual") return raw;
  if (subject === "group") return "global";
  if (EPISODIC_SLOT_RE.test(slot.trim()) || GLOBAL_SLOT_RE.test(slot.trim())) return "global";
  return kind === "profile" || kind === "preference" ? "contextual" : "global";
}

function parseScopeMode(
  raw: string | null | undefined,
  subject: string,
  isPrivate: boolean,
): MemoryScopeMode {
  if (subject === "group") return "conversation";
  if (raw === "global" || raw === "conversation") return raw;
  return isPrivate ? "conversation" : "global";
}

function normalizeTags(tags: readonly string[] | undefined): string[] {
  if (!tags?.length) return [];
  const seen = new Set<string>();
  const clean: string[] = [];
  for (const tag of tags) {
    const trimmed = tag.trim().slice(0, 24);
    if (!trimmed) continue;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    clean.push(trimmed);
    if (clean.length >= 8) break;
  }
  return clean;
}

function parseTags(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed)
      ? normalizeTags(parsed.filter((v): v is string => typeof v === "string"))
      : [];
  } catch {
    return [];
  }
}

function inferLegacyTags(slot: string, kind: MemoryKind): string[] {
  const cleaned = slot
    .replace(/^(?:近期|阶段|话题|项目|生态|偏好|喜好|设备|宠物)[：:\s]+/, "")
    .trim();
  const base: string[] = [];
  if (cleaned) base.push(cleaned.slice(0, 16));
  if (kind === "preference") base.push("偏好");
  else if (kind === "profile") base.push("画像");
  return normalizeTags(base);
}

function hydrate(row: RawEntry): MemoryEntry {
  const isLegacy = (row.metaVersion ?? 0) < CURRENT_META_VERSION;
  const horizon = parseHorizon(isLegacy ? undefined : row.horizon, row.slot, row.kind);
  const activation = parseActivation(
    isLegacy ? undefined : row.activation,
    row.slot,
    row.kind,
    row.subject,
  );
  const scopeMode: MemoryScopeMode =
    row.subject === "group"
      ? "conversation"
      : row.scopeMode === "conversation"
        ? "conversation"
        : "global";
  return {
    id: row.id,
    conversationId: row.conversationId,
    conversationName: row.conversationName ?? null,
    subject: row.subject,
    subjectName: row.subjectName ?? null,
    kind: row.kind,
    slot: row.slot,
    revision: row.revision,
    content: row.content,
    status: row.status,
    source: row.source,
    evidenceId: row.evidenceId,
    validFrom: row.validFrom,
    validTo: row.validTo,
    horizon,
    activation,
    scopeMode,
    tags: parseTags(row.tags),
    legacy: isLegacy,
  };
}

const entries = `SELECT m.id, m.conversation_key AS conversationId,
  coalesce(pg.name, (SELECT json_extract(cm.data,'$.message.conversation.name') FROM messages cm WHERE cm.conversation_key=m.conversation_key ORDER BY cm.rowid DESC LIMIT 1)) AS conversationName,
  m.subject, m.kind, m.slot,
  m.horizon, m.activation, m.scope_mode AS scopeMode, m.tags, m.meta_version AS metaVersion,
  pu.display_name AS subjectName, v.revision, v.content, v.status, v.source, v.evidence_id AS evidenceId,
  v.valid_from AS validFrom, v.valid_to AS validTo FROM memory_items m
  JOIN memory_versions v ON v.item_id=m.id
  LEFT JOIN platform_groups pg ON pg.conversation_key=m.conversation_key
  LEFT JOIN platform_users pu ON pu.id=m.subject`;

const latestPerItem = `v.revision = (SELECT MAX(lv.revision) FROM memory_versions lv WHERE lv.item_id = m.id)`;

const participantsQuery = `SELECT DISTINCT pu.id, pu.display_name AS name, pu.id AS userId
  FROM group_members gm
  JOIN user_accounts ua ON ua.account_id = gm.account_id
  JOIN platform_users pu ON pu.id = ua.platform_user_id
  WHERE gm.conversation_key = ?`;

export class MemoryRepository {
  constructor(
    private readonly db: StoreDatabase,
    private readonly settings: SettingsRepository,
    private readonly users: UsersRepository,
  ) {}

  private resolveSubject(subject: string): string {
    if (subject === "group") return "group";
    return this.users.resolveUserId(subject) ?? subject;
  }

  private resolveMessageSubject(message: ArchivedMessage): string {
    return this.users.resolveMessageUserId(message);
  }

  private isPrivateConversation(conversation: string): boolean {
    return Boolean(
      this.db.sql
        .prepare(
          `SELECT 1 FROM messages WHERE conversation_key=?
           AND json_extract(data,'$.message.conversation.kind')='private' LIMIT 1`,
        )
        .get(conversation),
    );
  }

  list(conversation: string, includeRetired = false): MemoryEntry[] {
    const filter = includeRetired ? latestPerItem : "v.valid_to IS NULL";
    return (
      this.db.sql
        .prepare(
          `${entries} WHERE m.conversation_key=? AND ${filter}
           ORDER BY (v.valid_to IS NOT NULL) ASC, v.valid_from DESC, m.id LIMIT 300`,
        )
        .all(conversation) as RawEntry[]
    ).map(hydrate);
  }

  captureSummaryForMessages(
    messageIds: readonly string[],
  ): Map<string, MessageMemoryCaptureSummary> {
    const unique = [...new Set(messageIds.filter(Boolean))];
    const out = new Map<string, MessageMemoryCaptureSummary>();
    if (!unique.length) return out;
    const placeholders = unique.map(() => "?").join(",");

    const itemsByMsg = new Map<string, MemoryEntry[]>();
    const rawItems = this.db.sql
      .prepare(
        `${entries} WHERE v.evidence_id IN (${placeholders}) AND v.valid_to IS NULL
         ORDER BY v.valid_from DESC, m.id`,
      )
      .all(...unique) as RawEntry[];
    for (const raw of rawItems) {
      const entry = hydrate(raw);
      if (!entry.evidenceId) continue;
      const list = itemsByMsg.get(entry.evidenceId) ?? [];
      list.push(entry);
      itemsByMsg.set(entry.evidenceId, list);
    }

    const auditByMsg = new Map<
      string,
      { kind: string; accepted?: number; durationMs?: number; error?: string }
    >();
    const auditRows = this.db.sql
      .prepare(
        `SELECT kind, data FROM audit_events
         WHERE kind IN ('memory.organized', 'memory.organize_failed')
           AND json_extract(data, '$.messageId') IN (${placeholders})
         ORDER BY id DESC`,
      )
      .all(...unique) as { kind: string; data: string }[];
    for (const row of auditRows) {
      let parsed: Record<string, unknown> = {};
      try {
        parsed = JSON.parse(String(row.data)) as Record<string, unknown>;
      } catch {
        continue;
      }
      const messageId = typeof parsed.messageId === "string" ? parsed.messageId : "";
      if (!messageId || auditByMsg.has(messageId)) continue;
      auditByMsg.set(messageId, {
        kind: row.kind,
        ...(typeof parsed.accepted === "number" ? { accepted: parsed.accepted } : {}),
        ...(typeof parsed.durationMs === "number" ? { durationMs: parsed.durationMs } : {}),
        ...(typeof parsed.error === "string" ? { error: parsed.error } : {}),
      });
    }

    for (const messageId of unique) {
      const items = itemsByMsg.get(messageId) ?? [];
      const audit = auditByMsg.get(messageId);
      if (items.length > 0 || (audit?.kind === "memory.organized" && (audit.accepted ?? 0) > 0)) {
        out.set(messageId, {
          status: "captured",
          accepted: Math.max(items.length, audit?.accepted ?? 0),
          ...(audit?.durationMs !== undefined ? { durationMs: audit.durationMs } : {}),
          items,
        });
      } else if (audit?.kind === "memory.organize_failed") {
        out.set(messageId, {
          status: "failed",
          accepted: 0,
          ...(audit.durationMs !== undefined ? { durationMs: audit.durationMs } : {}),
          ...(audit.error ? { error: audit.error } : {}),
          items: [],
        });
      } else if (audit?.kind === "memory.organized") {
        out.set(messageId, {
          status: "none",
          accepted: 0,
          ...(audit.durationMs !== undefined ? { durationMs: audit.durationMs } : {}),
          items: [],
        });
      }
    }
    return out;
  }

  listSubjects(): MemorySubjectSummary[] {
    return this.users.list().map((user) => ({
      id: user.id,
      name: user.displayName,
      userId: user.id,
      platform: "platform",
      activeCount: user.activeMemoryCount,
      retiredCount: user.retiredMemoryCount,
      latestAt: user.updatedAt,
    }));
  }

  listBySubject(subject: string, includeRetired = false): MemoryEntry[] {
    const resolved = this.resolveSubject(subject);
    const filter = includeRetired ? latestPerItem : "v.valid_to IS NULL";
    return (
      this.db.sql
        .prepare(
          `${entries} WHERE m.subject = ? AND ${filter}
           ORDER BY (v.valid_to IS NOT NULL) ASC, v.valid_from DESC, m.id LIMIT 300`,
        )
        .all(resolved) as RawEntry[]
    ).map(hydrate);
  }

  legacyCount(): number {
    const row = this.db.sql
      .prepare(
        `SELECT COUNT(*) AS cnt FROM memory_items m
         JOIN memory_versions v ON v.item_id=m.id
         WHERE m.meta_version < ? AND v.valid_to IS NULL`,
      )
      .get(CURRENT_META_VERSION) as { cnt?: number } | undefined;
    return Number(row?.cnt ?? 0);
  }

  migrateLegacy(): { migratedCount: number } {
    return this.db.transaction(() => {
      const rows = this.db.sql
        .prepare(
          `SELECT id, conversation_key AS conversationKey, subject, kind, slot, horizon, activation, scope_mode AS scopeMode, tags
           FROM memory_items WHERE meta_version < ?`,
        )
        .all(CURRENT_META_VERSION) as {
        id: string;
        conversationKey: string;
        subject: string;
        kind: MemoryKind;
        slot: string;
        horizon: string | null;
        activation: string | null;
        scopeMode: string | null;
        tags: string | null;
      }[];
      const update = this.db.sql.prepare(
        `UPDATE memory_items SET horizon=?, activation=?, scope_mode=?, tags=?, meta_version=? WHERE id=?`,
      );
      const privateCache = new Map<string, boolean>();
      for (const row of rows) {
        let isPrivate = privateCache.get(row.conversationKey);
        if (isPrivate === undefined) {
          isPrivate = this.isPrivateConversation(row.conversationKey);
          privateCache.set(row.conversationKey, isPrivate);
        }
        const horizon = parseHorizon(undefined, row.slot, row.kind);
        const activation = parseActivation(undefined, row.slot, row.kind, row.subject);
        const scopeMode = parseScopeMode(undefined, row.subject, isPrivate);
        const existingTags = parseTags(row.tags);
        const tags = existingTags.length ? existingTags : inferLegacyTags(row.slot, row.kind);
        update.run(
          horizon,
          activation,
          scopeMode,
          JSON.stringify(tags),
          CURRENT_META_VERSION,
          row.id,
        );
      }
      if (rows.length > 0) {
        this.settings.audit("memory.legacy_migrated", { migratedCount: rows.length });
      }
      return { migratedCount: rows.length };
    });
  }

  history(conversation: string, id: string): MemoryEntry[] {
    return (
      this.db.sql
        .prepare(`${entries} WHERE m.conversation_key=? AND m.id=? ORDER BY v.revision DESC`)
        .all(conversation, id) as RawEntry[]
    ).map(hydrate);
  }

  evidence(conversation: string, id: string, revision: number): string[] {
    return this.db.sql
      .prepare(
        `SELECT e.message_id AS id FROM memory_evidence e JOIN memory_items m ON m.id=e.item_id
       WHERE m.conversation_key=? AND e.item_id=? AND e.revision=? ORDER BY e.rowid`,
      )
      .all(conversation, id, revision)
      .map((row) => String(row.id));
  }

  recall(message: ArchivedMessage): MemoryEntry[] {
    // Speaker memories (profile/preference) with scope_mode='global' are shared across chats
    // for the same Platform User, EXCEPT private DM memories NEVER leak into group chats.
    const subject = this.resolveMessageSubject(message);
    const isPrivate = message.message.conversation.kind === "private";
    const privateFilter = isPrivate
      ? ""
      : ` AND NOT EXISTS (
            SELECT 1 FROM messages pm
            WHERE pm.conversation_key = m.conversation_key
              AND json_extract(pm.data, '$.message.conversation.kind') = 'private'
          )`;
    const bySubject = this.db.sql.prepare(
      `${entries} WHERE m.subject = ? AND m.kind IN ('profile','preference')
       AND (m.conversation_key=? OR m.scope_mode='global')
       AND v.valid_to IS NULL AND v.status='active'${privateFilter} ORDER BY v.valid_from DESC,m.id LIMIT ?`,
    );
    const byGroupKinds = this.db.sql.prepare(
      `${entries} WHERE m.conversation_key=? AND m.subject='group' AND m.kind IN ('summary')
       AND v.valid_to IS NULL AND v.status='active' ORDER BY v.valid_from DESC,m.id LIMIT ?`,
    );
    const byGroupLong = this.db.sql.prepare(
      `${entries} WHERE m.conversation_key=? AND m.subject='group' AND m.kind IN ('background','consensus','decision')
       AND v.valid_to IS NULL AND v.status='active' ORDER BY v.valid_from DESC,m.id LIMIT ?`,
    );
    const rawUser = (bySubject.all(subject, message.conversationKey, 64) as RawEntry[]).map(
      hydrate,
    );
    const userItems: MemoryEntry[] = [];
    const seenSlots = new Set<string>();
    for (const item of rawUser) {
      const key = `${item.kind}\0${item.slot.toLowerCase()}`;
      if (seenSlots.has(key)) continue;
      seenSlots.add(key);
      userItems.push(item);
      if (userItems.length >= 30) break;
    }
    return [
      ...userItems,
      ...(byGroupKinds.all(message.conversationKey, 8) as RawEntry[]).map(hydrate),
      ...(byGroupLong.all(message.conversationKey, 10) as RawEntry[]).map(hydrate),
    ];
  }

  existingForOrganizer(message: ArchivedMessage): MemoryEntry[] {
    const subject = this.resolveMessageSubject(message);
    const isPrivate = message.message.conversation.kind === "private";
    const privateFilter = isPrivate
      ? ""
      : ` AND NOT EXISTS (
            SELECT 1 FROM messages pm
            WHERE pm.conversation_key = m.conversation_key
              AND json_extract(pm.data, '$.message.conversation.kind') = 'private'
          )`;
    const bySubject = this.db.sql.prepare(
      `${entries} WHERE m.subject = ? AND m.kind IN ('profile','preference')
       AND (m.conversation_key=? OR m.scope_mode='global')
       AND v.valid_to IS NULL AND v.status='active'${privateFilter} ORDER BY v.valid_from DESC,m.id LIMIT 80`,
    );
    const byGroupLong = this.db.sql.prepare(
      `${entries} WHERE m.conversation_key=? AND m.subject='group' AND m.kind IN ('background','consensus','decision')
       AND v.valid_to IS NULL AND v.status='active' ORDER BY v.valid_from DESC,m.id LIMIT 24`,
    );
    const rawUser = (bySubject.all(subject, message.conversationKey) as RawEntry[]).map(hydrate);
    const userItems: MemoryEntry[] = [];
    const seenSlots = new Set<string>();
    for (const item of rawUser) {
      const key = `${item.kind}\0${item.slot.toLowerCase()}`;
      if (seenSlots.has(key)) continue;
      seenSlots.add(key);
      userItems.push(item);
      if (userItems.length >= 50) break;
    }
    return [...userItems, ...(byGroupLong.all(message.conversationKey) as RawEntry[]).map(hydrate)];
  }

  search(
    conversation: string,
    actorSubject: string,
    query?: string,
    limit = 12,
    excludePrivateOther = false,
    filters?: {
      slots?: readonly string[] | undefined;
      kind?: MemoryKind | undefined;
      speaker?: string | undefined;
      date?: string | undefined;
      startDate?: string | undefined;
      endDate?: string | undefined;
    },
  ): (MemoryEntry & { evidenceIds: string[] })[] {
    const resolvedSubject = this.resolveSubject(actorSubject);
    const convItems = this.list(conversation).filter(
      (item) => item.status === "active" && item.subject === "group",
    );
    const privateFilter = excludePrivateOther
      ? ` AND (m.conversation_key = ? OR NOT EXISTS (
            SELECT 1 FROM messages pm
            WHERE pm.conversation_key = m.conversation_key
              AND json_extract(pm.data, '$.message.conversation.kind') = 'private'
          ))`
      : "";
    const userStmt = this.db.sql.prepare(
      `${entries} WHERE m.subject = ? AND m.kind IN ('profile','preference')
       AND (m.conversation_key=? OR m.scope_mode='global')
       AND v.valid_to IS NULL AND v.status='active'${privateFilter} ORDER BY v.valid_from DESC,m.id`,
    );
    const userItems = (
      (excludePrivateOther
        ? userStmt.all(resolvedSubject, conversation, conversation)
        : userStmt.all(resolvedSubject, conversation)) as RawEntry[]
    ).map(hydrate);
    const seen = new Set<string>();
    const all: MemoryEntry[] = [];
    for (const item of [...userItems, ...convItems]) {
      const key = `${item.subject}\0${item.kind}\0${item.slot.toLowerCase()}`;
      if (seen.has(key)) continue;
      seen.add(key);
      all.push(item);
    }
    const toLocalDate = (iso: string) => {
      const d = new Date(iso);
      if (Number.isNaN(d.getTime())) return "";
      return new Intl.DateTimeFormat("sv-SE", {
        timeZone: "Asia/Shanghai",
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
      }).format(d);
    };
    const slotFilters = filters?.slots?.map((s) => s.trim().toLowerCase()).filter(Boolean);
    const speakerTerm = filters?.speaker?.trim().toLowerCase();
    const filtered = all.filter((item) => {
      if (slotFilters?.length) {
        const lowerSlot = item.slot.toLowerCase();
        const lowerTags = item.tags.map((t) => t.toLowerCase());
        const hit = slotFilters.some(
          (target) =>
            lowerSlot === target ||
            lowerSlot.includes(target) ||
            lowerTags.some((tag) => tag === target || tag.includes(target)),
        );
        if (!hit) return false;
      }
      if (filters?.kind && item.kind !== filters.kind) return false;
      if (filters?.date || filters?.startDate || filters?.endDate) {
        const localDate = toLocalDate(item.validFrom);
        if (!localDate) return false;
        if (filters.date && localDate !== filters.date) return false;
        if (filters.startDate && localDate < filters.startDate) return false;
        if (filters.endDate && localDate > filters.endDate) return false;
      }
      if (speakerTerm) {
        const hay =
          `${item.subjectName ?? ""} ${item.subject} ${item.slot} ${item.content}`.toLowerCase();
        if (!hay.includes(speakerTerm)) return false;
      }
      return true;
    });
    const terms = query?.trim()
      ? query.trim().toLowerCase().split(/\s+/).filter(Boolean).slice(0, 6)
      : [];
    const matchesTerms = (item: MemoryEntry, mode: "and" | "or") => {
      const hay =
        `${item.slot} ${item.tags.join(" ")} ${item.content} ${item.kind} ${item.subjectName ?? ""}`.toLowerCase();
      return mode === "and"
        ? terms.every((term) => hay.includes(term))
        : terms.some((term) => hay.includes(term));
    };
    let matched = terms.length ? filtered.filter((item) => matchesTerms(item, "and")) : filtered;
    if (matched.length === 0 && terms.length > 1) {
      matched = filtered.filter((item) => matchesTerms(item, "or"));
    }
    return matched.slice(0, limit).map((item) => ({
      ...item,
      evidenceIds: this.evidence(item.conversationId, item.id, item.revision),
    }));
  }

  participants(conversation: string): { id: string; name: string; userId: string }[] {
    return this.db.sql
      .prepare(`${participantsQuery} ORDER BY pu.display_name, pu.id`)
      .all(conversation) as {
      id: string;
      name: string;
      userId: string;
    }[];
  }

  capture(
    message: ArchivedMessage,
    kind: MemoryKind,
    slot: string,
    content: string,
    evidence: string[],
    meta?: Partial<MemoryMeta>,
  ): boolean {
    if (message.self) return false;
    return this.db.transaction(() =>
      this.captureVersion(message, kind, slot, content, evidence, false, meta),
    );
  }

  /**
   * Silently retires an outdated, resolved, negated, or duplicate slot by closing its active
   * version (`valid_to = now()`) while preserving full version history for auditability.
   */
  retire(message: ArchivedMessage, kind: MemoryKind, slot: string, reason?: string): boolean {
    if (message.self) return false;
    const trimmedSlot = slot.trim();
    if (!trimmedSlot) return false;
    return this.db.transaction(() => {
      const group = kind !== "profile" && kind !== "preference";
      const subject = group ? "group" : this.resolveMessageSubject(message);
      const isPrivate = message.message.conversation.kind === "private";
      const privateFilter =
        group || isPrivate
          ? ""
          : ` AND NOT EXISTS (
                SELECT 1 FROM messages pm
                WHERE pm.conversation_key = m.conversation_key
                  AND json_extract(pm.data, '$.message.conversation.kind') = 'private'
              )`;
      const candidates = (
        group
          ? this.db.sql
              .prepare(
                `SELECT m.id, v.revision, v.source, v.status FROM memory_items m
                 JOIN memory_versions v ON v.item_id=m.id
                 WHERE m.conversation_key=? AND m.subject='group' AND m.kind=?
                   AND lower(m.slot)=lower(?) AND v.valid_to IS NULL`,
              )
              .all(message.conversationKey, kind, trimmedSlot)
          : this.db.sql
              .prepare(
                `SELECT m.id, v.revision, v.source, v.status FROM memory_items m
                 JOIN memory_versions v ON v.item_id=m.id
                 WHERE m.subject = ? AND m.kind IN ('profile','preference')
                   AND (m.conversation_key=? OR m.scope_mode='global')
                   AND lower(m.slot)=lower(?) AND v.valid_to IS NULL${privateFilter}`,
              )
              .all(subject, message.conversationKey, trimmedSlot)
      ) as { id: string; revision: number; source: Version["source"]; status: Status }[];
      let retired = 0;
      const at = now();
      const closeStmt = this.db.sql.prepare(
        "UPDATE memory_versions SET valid_to=? WHERE item_id=? AND valid_to IS NULL",
      );
      for (const row of candidates) {
        if (row.status === "disputed" || (group && row.source === "operator")) continue;
        const result = closeStmt.run(at, row.id);
        if (Number(result.changes) > 0) {
          retired++;
          this.settings.audit("memory.retire", {
            id: row.id,
            revision: row.revision,
            slot: trimmedSlot,
            evidenceId: message.id,
            ...(reason ? { reason: reason.slice(0, 160) } : {}),
          });
        }
      }
      return retired > 0;
    });
  }

  compactedThrough(conversation: string): string | undefined {
    return this.settings.get<string>(`memory.compactedThrough:${conversation}`);
  }

  commitCompact(
    first: ArchivedMessage,
    last: ArchivedMessage,
    previous: string | undefined,
    summaries: { slot: string; content: string; evidence?: readonly string[] }[],
  ): boolean {
    return this.db.transaction(() => {
      if (this.compactedThrough(last.conversationKey) !== previous) return false;
      let wrote = false;
      for (const { slot, content, evidence: extraEvidence } of summaries) {
        const evidence = [
          ...new Set([first.id, ...(extraEvidence ?? []), last.id].filter(Boolean)),
        ];
        if (
          this.captureVersion(last, "summary", slot, content, evidence, true, {
            horizon: "short",
            activation: "global",
            scopeMode: "conversation",
            tags: ["话题摘要"],
          })
        )
          wrote = true;
      }
      if (wrote) this.settings.set(`memory.compactedThrough:${last.conversationKey}`, last.id);
      return wrote;
    });
  }

  private updateMeta(id: string, meta: MemoryMeta): void {
    this.db.sql
      .prepare(
        `UPDATE memory_items SET horizon=?, activation=?, scope_mode=?, tags=?, meta_version=? WHERE id=?`,
      )
      .run(
        meta.horizon,
        meta.activation,
        meta.scopeMode,
        JSON.stringify(normalizeTags(meta.tags)),
        CURRENT_META_VERSION,
        id,
      );
  }

  private captureVersion(
    message: ArchivedMessage,
    kind: MemoryKind,
    slot: string,
    content: string,
    evidence: string[],
    recordEvidenceUpdate = false,
    meta?: Partial<MemoryMeta>,
  ): boolean {
    if (
      !this.db.sql
        .prepare("SELECT 1 FROM messages WHERE id=? AND conversation_key=?")
        .get(message.id, message.conversationKey)
    )
      return false;
    const group = kind !== "profile" && kind !== "preference";
    const subject = group ? "group" : this.resolveMessageSubject(message);
    const key = { subject, kind, slot };
    const isPrivate = message.message.conversation.kind === "private";
    const resolvedMeta: MemoryMeta = {
      horizon: parseHorizon(meta?.horizon, slot, kind),
      activation: parseActivation(meta?.activation, slot, kind, subject),
      scopeMode: parseScopeMode(meta?.scopeMode, subject, isPrivate),
      tags: normalizeTags(meta?.tags),
    };
    const id = this.findOrCreate(message.conversationKey, key, resolvedMeta);
    const current = this.history(message.conversationKey, id)[0];
    if (current?.status === "disputed" || (group && current?.source === "operator")) return false;
    if (current?.validTo === null && current.content === content && !recordEvidenceUpdate) {
      // Refresh metadata if explicitly supplied and changed without rewriting identical content.
      if (meta && (meta.horizon || meta.activation || meta.scopeMode || meta.tags)) {
        this.updateMeta(id, {
          horizon: meta.horizon ?? current.horizon,
          activation: meta.activation ?? current.activation,
          scopeMode: group ? "conversation" : (meta.scopeMode ?? current.scopeMode),
          tags: meta.tags ? normalizeTags(meta.tags) : current.tags,
        });
      }
      return false;
    }
    if (
      this.db.sql
        .prepare(
          `SELECT 1 FROM memory_versions v JOIN messages e ON e.id=v.evidence_id
                    WHERE v.item_id=? AND e.rowid >= (SELECT rowid FROM messages WHERE id=?)`,
        )
        .get(id, message.id)
    )
      return false;
    this.updateMeta(id, {
      horizon:
        meta?.horizon ?? (current && !current.legacy ? current.horizon : resolvedMeta.horizon),
      activation:
        meta?.activation ??
        (current && !current.legacy ? current.activation : resolvedMeta.activation),
      scopeMode: group
        ? "conversation"
        : (meta?.scopeMode ??
          (current && !current.legacy ? current.scopeMode : resolvedMeta.scopeMode)),
      tags: meta?.tags?.length
        ? normalizeTags(meta.tags)
        : current?.tags.length
          ? current.tags
          : resolvedMeta.tags,
    });
    this.write(
      id,
      current?.revision ?? 0,
      content,
      "active",
      group ? "derived" : "self",
      message.id,
    );
    const insert = this.db.sql.prepare("INSERT INTO memory_evidence VALUES (?,?,?)");
    for (const messageId of evidence) insert.run(id, (current?.revision ?? 0) + 1, messageId);
    return true;
  }

  create(
    conversation: string,
    key: Key,
    content: string,
    meta?: Partial<MemoryMeta>,
  ): MemoryEntry | "missing" | "conflict" {
    return this.db.transaction(() => {
      if (!this.db.sql.prepare("SELECT 1 FROM messages WHERE conversation_key=?").get(conversation))
        return "missing";
      if ((key.subject === "group") === (key.kind === "profile" || key.kind === "preference"))
        return "missing";
      let resolvedSubject = key.subject;
      if (key.subject !== "group") {
        const canonical = this.users.resolveUserId(key.subject);
        if (!canonical || !this.users.hasMemberInConversation(conversation, canonical)) {
          return "missing";
        }
        resolvedSubject = canonical;
      }
      const isPrivate = this.isPrivateConversation(conversation);
      const resolvedMeta: MemoryMeta = {
        horizon: parseHorizon(meta?.horizon, key.slot, key.kind),
        activation: parseActivation(meta?.activation, key.slot, key.kind, resolvedSubject),
        scopeMode: parseScopeMode(meta?.scopeMode, resolvedSubject, isPrivate),
        tags: normalizeTags(meta?.tags),
      };
      const id = this.findOrCreate(
        conversation,
        { ...key, subject: resolvedSubject },
        resolvedMeta,
      );
      if (this.history(conversation, id).length) return "conflict";
      this.updateMeta(id, resolvedMeta);
      this.write(id, 0, content, "active", "operator", null);
      return this.history(conversation, id)[0]!;
    });
  }

  revise(
    conversation: string,
    id: string,
    revision: number,
    content: string,
    status: Status,
    meta?: Partial<MemoryMeta>,
  ): MemoryEntry | "missing" | "conflict" {
    return this.db.transaction(() => {
      const current = this.history(conversation, id)[0];
      if (!current) return "missing";
      if (current.revision !== revision) return "conflict";
      const group = current.subject === "group";
      const nextMeta: MemoryMeta = {
        horizon: meta?.horizon ?? current.horizon,
        activation: meta?.activation ?? current.activation,
        scopeMode: group ? "conversation" : (meta?.scopeMode ?? current.scopeMode),
        tags: meta?.tags !== undefined ? normalizeTags(meta.tags) : current.tags,
      };
      const metaChanged =
        current.legacy ||
        nextMeta.horizon !== current.horizon ||
        nextMeta.activation !== current.activation ||
        nextMeta.scopeMode !== current.scopeMode ||
        JSON.stringify(nextMeta.tags) !== JSON.stringify(current.tags);
      if (
        current.validTo === null &&
        current.content === content &&
        current.status === status &&
        !metaChanged
      ) {
        return current;
      }
      this.updateMeta(id, nextMeta);
      if (current.validTo === null && current.content === content && current.status === status) {
        this.settings.audit("memory.meta_update", { id, ...nextMeta });
        return this.history(conversation, id)[0]!;
      }
      this.write(id, revision, content, status, "operator", null);
      return this.history(conversation, id)[0]!;
    });
  }

  /**
   * Applies time-aware LLM consolidation results for a Platform User after merging accounts:
   * updates canonical slots and silently retires superseded/duplicate slots while preserving history.
   */
  applyUserConsolidation(
    userId: string,
    actions: readonly {
      action: "upsert" | "retire";
      kind: "profile" | "preference";
      slot: string;
      content: string;
      horizon?: MemoryHorizon | undefined;
      activation?: MemoryActivation | undefined;
      tags?: readonly string[] | undefined;
      supersedes?: readonly string[] | undefined;
    }[],
  ): { updated: number; retired: number; snapshot: ConsolidationSnapshot } {
    return this.db.transaction(() => {
      const snapshot: ConsolidationSnapshot = {
        createdItemIds: [],
        addedVersions: [],
        closedVersions: [],
      };
      const canonical = this.resolveSubject(userId);
      const active = this.listBySubject(canonical, false).filter(
        (m) => m.kind === "profile" || m.kind === "preference",
      );
      const defaultConversation = active[0]?.conversationId;
      if (!defaultConversation) return { updated: 0, retired: 0, snapshot };

      let updated = 0;
      let retired = 0;
      const at = now();
      const closeStmt = this.db.sql.prepare(
        "UPDATE memory_versions SET valid_to=? WHERE item_id=? AND valid_to IS NULL",
      );

      const retireBySlot = (slotName: string, reason: string) => {
        const lower = slotName.trim().toLowerCase();
        for (const item of active) {
          if (item.slot.toLowerCase() !== lower || item.status === "disputed") continue;
          const res = closeStmt.run(at, item.id);
          if (Number(res.changes) > 0) {
            retired++;
            snapshot.closedVersions.push({ itemId: item.id, revision: item.revision });
            this.settings.audit("memory.retire", {
              id: item.id,
              revision: item.revision,
              slot: item.slot,
              reason,
            });
          }
        }
      };

      for (const act of actions) {
        if (act.action === "retire") {
          retireBySlot(act.slot, act.content || "跨账号合并整理退役");
          continue;
        }
        if (!act.content.trim()) continue;
        const matched = active.find(
          (item) => item.kind === act.kind && item.slot.toLowerCase() === act.slot.toLowerCase(),
        );
        const convId = matched?.conversationId ?? defaultConversation;
        const meta: MemoryMeta = {
          horizon: act.horizon ?? matched?.horizon ?? parseHorizon(undefined, act.slot, act.kind),
          activation:
            act.activation ??
            matched?.activation ??
            parseActivation(undefined, act.slot, act.kind, canonical),
          scopeMode: matched?.scopeMode ?? "global",
          tags: act.tags?.length ? normalizeTags(act.tags) : (matched?.tags ?? []),
        };
        const itemId =
          matched?.id ??
          this.findOrCreate(convId, { subject: canonical, kind: act.kind, slot: act.slot }, meta);
        const current = this.history(convId, itemId)[0];
        if (!current) snapshot.createdItemIds.push(itemId);
        if (current?.status === "disputed") continue;
        this.updateMeta(itemId, meta);
        if (!current || current.validTo !== null || current.content !== act.content.trim()) {
          if (current && current.validTo === null) {
            snapshot.closedVersions.push({ itemId, revision: current.revision });
          }
          const nextRev = (current?.revision ?? 0) + 1;
          this.write(itemId, current?.revision ?? 0, act.content.trim(), "active", "derived", null);
          snapshot.addedVersions.push({ itemId, revision: nextRev });
          updated++;
        }
        for (const oldSlot of act.supersedes ?? []) {
          if (oldSlot.trim().toLowerCase() === act.slot.trim().toLowerCase()) continue;
          retireBySlot(oldSlot, `跨账号合并至 ${act.slot}`);
        }
      }
      return { updated, retired, snapshot };
    });
  }

  restore(conversation: string, id: string): MemoryEntry | "missing" {
    return this.db.transaction(() => {
      const current = this.history(conversation, id)[0];
      if (!current) return "missing";
      if (current.validTo === null) return current;
      this.write(id, current.revision, current.content, "active", "operator", null);
      this.settings.audit("memory.restore", { id, revision: current.revision + 1 });
      return this.history(conversation, id)[0]!;
    });
  }

  remove(conversation: string, id: string): boolean {
    return this.db.transaction(() => {
      const result = this.db.sql
        .prepare("DELETE FROM memory_items WHERE conversation_key=? AND id=?")
        .run(conversation, id);
      if (result.changes === 0) return false;
      this.settings.audit("memory.delete", { conversation, id });
      return true;
    });
  }

  removeMany(conversation: string, ids: string[]): number {
    const unique = [...new Set(ids.filter(Boolean))];
    if (!unique.length) return 0;
    return this.db.transaction(() => {
      const stmt = this.db.sql.prepare(
        "DELETE FROM memory_items WHERE conversation_key=? AND id=?",
      );
      let deleted = 0;
      for (const id of unique) {
        deleted += Number(stmt.run(conversation, id).changes);
      }
      if (deleted > 0) {
        this.settings.audit("memory.batch_delete", { conversation, count: deleted });
      }
      return deleted;
    });
  }

  removeAll(conversation: string): number {
    return this.db.transaction(() => {
      const result = this.db.sql
        .prepare("DELETE FROM memory_items WHERE conversation_key=?")
        .run(conversation);
      this.db.sql
        .prepare("DELETE FROM settings WHERE key=?")
        .run(`memory.compactedThrough:${conversation}`);
      const deleted = Number(result.changes);
      if (deleted > 0) {
        this.settings.audit("memory.clear_conversation", { conversation, count: deleted });
      }
      return deleted;
    });
  }

  private findOrCreate(
    conversation: string,
    { subject, kind, slot }: Key,
    meta: MemoryMeta,
  ): string {
    return String(
      this.db.sql
        .prepare(
          `INSERT INTO memory_items (id, conversation_key, subject, kind, slot, horizon, activation, scope_mode, tags, meta_version)
           VALUES (?,?,?,?,?,?,?,?,?,?)
           ON CONFLICT(conversation_key,subject,kind,slot) DO UPDATE SET slot=excluded.slot RETURNING id`,
        )
        .get(
          crypto.randomUUID(),
          conversation,
          subject,
          kind,
          slot,
          meta.horizon,
          meta.activation,
          meta.scopeMode,
          JSON.stringify(normalizeTags(meta.tags)),
          CURRENT_META_VERSION,
        )?.id,
    );
  }

  private write(
    id: string,
    revision: number,
    content: string,
    status: Status,
    source: Version["source"],
    evidenceId: string | null,
  ): void {
    const at = now();
    this.db.sql
      .prepare("UPDATE memory_versions SET valid_to=? WHERE item_id=? AND valid_to IS NULL")
      .run(at, id);
    this.db.sql
      .prepare("INSERT INTO memory_versions VALUES (?,?,?,?,?,?,?,NULL)")
      .run(id, revision + 1, content, status, source, evidenceId, at);
    this.settings.audit("memory.write", { id, revision: revision + 1, status, source, evidenceId });
  }
}
