import { identityKey, now } from "@agent-platform/protocol";
import type { StoreDatabase } from "./database.js";
import type { ArchivedMessage } from "./records.js";
import type { SettingsRepository } from "./settings.js";

export type MemoryKind =
  "profile" | "preference" | "summary" | "consensus" | "background" | "decision";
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
type Entry = Key & Version & { id: string; conversationId: string; subjectName: string | null };

const entries = `SELECT m.id, m.conversation_key AS conversationId, m.subject, m.kind, m.slot,
  o.nickname AS subjectName, v.revision, v.content, v.status, v.source, v.evidence_id AS evidenceId,
  v.valid_from AS validFrom, v.valid_to AS validTo FROM memory_items m
  JOIN memory_versions v ON v.item_id=m.id LEFT JOIN observed_identities o ON o.id=m.subject`;

const participants = `SELECT o.id,o.nickname AS name,o.user_id AS userId FROM observed_identities o
  WHERE EXISTS (
    SELECT 1 FROM messages msg WHERE msg.conversation_key=? AND json_extract(msg.data,'$.self')=0
    AND json_extract(msg.data,'$.message.sender.platform')=o.platform
    AND json_extract(msg.data,'$.message.sender.userId')=o.user_id
  )`;

export class MemoryRepository {
  constructor(
    private readonly db: StoreDatabase,
    private readonly settings: SettingsRepository,
  ) {}

  list(conversation: string): Entry[] {
    return this.db.sql
      .prepare(
        `${entries} WHERE m.conversation_key=? AND v.valid_to IS NULL
         ORDER BY v.valid_from DESC,m.id LIMIT 200`,
      )
      .all(conversation) as Entry[];
  }

  history(conversation: string, id: string): Entry[] {
    return this.db.sql
      .prepare(`${entries} WHERE m.conversation_key=? AND m.id=? ORDER BY v.revision DESC`)
      .all(conversation, id) as Entry[];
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

  recall(message: ArchivedMessage): Entry[] {
    // Speaker long-term memory (profile/preference) is shared across conversations for the same
    // speaker (deduplicated by kind+slot, keeping latest), EXCEPT memories captured inside private
    // DMs are NEVER leaked into group chats. Group memory stays strictly per-chat.
    const isPrivate = message.message.conversation.kind === "private";
    const privateFilter = isPrivate
      ? ""
      : ` AND NOT EXISTS (
            SELECT 1 FROM messages pm
            WHERE pm.conversation_key = m.conversation_key
              AND json_extract(pm.data, '$.message.conversation.kind') = 'private'
          )`;
    const bySubject = this.db.sql.prepare(
      `${entries} WHERE m.subject=? AND m.kind IN ('profile','preference')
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
    const rawUser = bySubject.all(identityKey(message.message.sender), 30) as Entry[];
    const userItems: Entry[] = [];
    const seenSlots = new Set<string>();
    for (const item of rawUser) {
      const key = `${item.kind}\0${item.slot.toLowerCase()}`;
      if (seenSlots.has(key)) continue;
      seenSlots.add(key);
      userItems.push(item);
      if (userItems.length >= 12) break;
    }
    return [
      ...userItems,
      ...byGroupKinds.all(message.conversationKey, 8),
      ...byGroupLong.all(message.conversationKey, 8),
    ] as Entry[];
  }

  search(
    conversation: string,
    actorSubject: string,
    query?: string,
    limit = 12,
    excludePrivateOther = false,
    filters?: {
      kind?: MemoryKind | undefined;
      speaker?: string | undefined;
      date?: string | undefined;
      startDate?: string | undefined;
      endDate?: string | undefined;
    },
  ): (Entry & { evidenceIds: string[] })[] {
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
      `${entries} WHERE m.subject=? AND m.kind IN ('profile','preference')
       AND v.valid_to IS NULL AND v.status='active'${privateFilter} ORDER BY v.valid_from DESC,m.id`,
    );
    const userItems = (
      excludePrivateOther ? userStmt.all(actorSubject, conversation) : userStmt.all(actorSubject)
    ) as Entry[];
    const seen = new Set<string>();
    const all: Entry[] = [];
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
    const speakerTerm = filters?.speaker?.trim().toLowerCase();
    const filtered = all.filter((item) => {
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
    const matchesTerms = (item: Entry, mode: "and" | "or") => {
      const hay =
        `${item.slot} ${item.content} ${item.kind} ${item.subjectName ?? ""}`.toLowerCase();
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
    return this.db.sql.prepare(`${participants} ORDER BY o.nickname,o.id`).all(conversation) as {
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
  ): boolean {
    if (message.self) return false;
    return this.db.transaction(() => this.captureVersion(message, kind, slot, content, evidence));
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
        if (this.captureVersion(last, "summary", slot, content, evidence, true)) wrote = true;
      }
      if (wrote) this.settings.set(`memory.compactedThrough:${last.conversationKey}`, last.id);
      return wrote;
    });
  }

  private captureVersion(
    message: ArchivedMessage,
    kind: MemoryKind,
    slot: string,
    content: string,
    evidence: string[],
    recordEvidenceUpdate = false,
  ): boolean {
    if (
      !this.db.sql
        .prepare("SELECT 1 FROM messages WHERE id=? AND conversation_key=?")
        .get(message.id, message.conversationKey)
    )
      return false;
    const group = kind !== "profile" && kind !== "preference";
    const key = { subject: group ? "group" : identityKey(message.message.sender), kind, slot };
    const id = this.findOrCreate(message.conversationKey, key);
    const current = this.history(message.conversationKey, id)[0];
    if (current?.status === "disputed" || (group && current?.source === "operator")) return false;
    if (current?.content === content && !recordEvidenceUpdate) return false;
    if (
      this.db.sql
        .prepare(
          `SELECT 1 FROM memory_versions v JOIN messages e ON e.id=v.evidence_id
                    WHERE v.item_id=? AND e.rowid >= (SELECT rowid FROM messages WHERE id=?)`,
        )
        .get(id, message.id)
    )
      return false;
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

  create(conversation: string, key: Key, content: string): Entry | "missing" | "conflict" {
    return this.db.transaction(() => {
      if (!this.db.sql.prepare("SELECT 1 FROM messages WHERE conversation_key=?").get(conversation))
        return "missing";
      if ((key.subject === "group") === (key.kind === "profile" || key.kind === "preference"))
        return "missing";
      if (
        key.subject !== "group" &&
        !this.db.sql.prepare(`${participants} AND o.id=?`).get(conversation, key.subject)
      )
        return "missing";
      const id = this.findOrCreate(conversation, key);
      if (this.history(conversation, id).length) return "conflict";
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
  ): Entry | "missing" | "conflict" {
    return this.db.transaction(() => {
      const current = this.history(conversation, id)[0];
      if (!current) return "missing";
      if (current.revision !== revision) return "conflict";
      if (current.content === content && current.status === status) return current;
      this.write(id, revision, content, status, "operator", null);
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

  private findOrCreate(conversation: string, { subject, kind, slot }: Key): string {
    return String(
      this.db.sql
        .prepare(
          `INSERT INTO memory_items VALUES (?,?,?,?,?)
           ON CONFLICT(conversation_key,subject,kind,slot) DO UPDATE SET slot=excluded.slot RETURNING id`,
        )
        .get(crypto.randomUUID(), conversation, subject, kind, slot)?.id,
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
