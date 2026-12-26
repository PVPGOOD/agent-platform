import {
  conversationKey,
  identityKey,
  messageText,
  now,
  type MessageEvent,
} from "@agent-platform/protocol";
import type { ColdChatArchive } from "./cold-chat.js";
import { toLocalDayKey } from "./cold-chat.js";
import type { StoreDatabase } from "./database.js";
import type { GroupsRepository } from "./groups.js";
import type { ArchivedMessage } from "./records.js";
import type { UsersRepository } from "./users.js";

export function estimateTextTokens(text: string): number {
  if (!text) return 0;
  let cjk = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (
      (code >= 0x4e00 && code <= 0x9fff) ||
      (code >= 0x3000 && code <= 0x30ff) ||
      (code >= 0xff00 && code <= 0xffef)
    ) {
      cjk++;
    }
  }
  const other = text.length - cjk;
  return Math.max(1, Math.ceil(cjk * 0.9 + other * 0.3));
}

function estimateMessageTokens(archived: ArchivedMessage): number {
  return estimateTextTokens(messageText(archived.message)) + 24;
}

export class ArchiveRepository {
  constructor(
    private readonly db: StoreDatabase,
    private readonly users: UsersRepository,
    private readonly groups: GroupsRepository,
    private readonly cold?: ColdChatArchive,
  ) {}
  private parseMessage(data: unknown, coldRef?: unknown): ArchivedMessage {
    const raw = String(data);
    const ref = typeof coldRef === "string" && coldRef ? coldRef : null;
    return this.cold ? this.cold.hydrateRow(raw, ref) : (JSON.parse(raw) as ArchivedMessage);
  }
  ack(connectorId: string): number {
    const row = this.db.sql.prepare("SELECT ack FROM connectors WHERE id=?").get(connectorId);
    return row ? Number(row.ack) : 0;
  }
  ingest(connectorId: string, event: MessageEvent, replay = false): ArchivedMessage | undefined {
    return this.db.transaction(() => {
      const previous = this.ack(connectorId);
      if (event.seq <= previous) return undefined;
      if (event.seq !== previous + 1)
        throw new Error(`Event gap: expected ${previous + 1}, received ${event.seq}`);
      this.db.sql
        .prepare("INSERT INTO events VALUES (?,?,?)")
        .run(connectorId, event.seq, JSON.stringify(event));
      const sender = event.payload.message.sender;
      const accountId = event.payload.self ? null : identityKey(sender);
      const userId = event.payload.self
        ? undefined
        : this.users.ensureAccount(
            sender.platform,
            sender.userId,
            sender.nickname ?? sender.userId,
            event.payload.message.sentAt,
          );
      const archived: ArchivedMessage = {
        id: crypto.randomUUID(),
        connectorId,
        conversationKey: conversationKey(connectorId, event.payload.message.conversation),
        ...(userId ? { userId } : {}),
        message: event.payload.message,
        self: event.payload.self,
        receivedAt: now(),
        ...(replay && !event.payload.self ? { replay: "pending" } : {}),
      };
      const sentAt = archived.message.sentAt;
      const dayKey = toLocalDayKey(sentAt) || null;
      const inserted = this.db.sql
        .prepare(
          `INSERT OR IGNORE INTO messages(id, connector_id, external_id, conversation_key, data, sent_at, day_key, cold_ref)
           VALUES (?,?,?,?,?,?,?,NULL)`,
        )
        .run(
          archived.id,
          connectorId,
          archived.message.messageId,
          archived.conversationKey,
          JSON.stringify(archived),
          sentAt,
          dayKey,
        );
      if (inserted.changes) {
        this.groups.observeMessage(
          archived.conversationKey,
          connectorId,
          archived.message.conversation,
          accountId,
          sender.platformRole,
          archived.message.sentAt,
        );
      }
      this.db.sql
        .prepare(
          "INSERT INTO connectors VALUES (?,?) ON CONFLICT(id) DO UPDATE SET ack=excluded.ack",
        )
        .run(connectorId, event.seq);
      return inserted.changes ? archived : undefined;
    });
  }
  messagesByRawIds(ids: readonly string[]): Map<string, ArchivedMessage> {
    const result = new Map<string, ArchivedMessage>();
    if (!ids.length) return result;
    const unique = [...new Set(ids)];
    const placeholders = unique.map(() => "?").join(",");
    const rows = this.db.sql
      .prepare(
        `SELECT id, data, cold_ref FROM messages WHERE id IN (${placeholders}) ORDER BY rowid`,
      )
      .all(...unique);
    for (const row of rows) {
      result.set(String(row.id), this.parseMessage(row.data, row.cold_ref));
    }
    return result;
  }
  messages(key?: string): ArchivedMessage[] {
    const rows = key
      ? this.db.sql
          .prepare(
            "SELECT data, cold_ref FROM (SELECT rowid,data,cold_ref FROM messages WHERE conversation_key=? ORDER BY rowid DESC LIMIT 200) ORDER BY rowid",
          )
          .all(key)
      : this.db.sql
          .prepare(
            "SELECT data, cold_ref FROM (SELECT rowid,data,cold_ref FROM messages ORDER BY rowid DESC LIMIT 200) ORDER BY rowid",
          )
          .all();
    return rows.map((row) => this.parseMessage(row.data, row.cold_ref));
  }
  historyThrough(id: string, key: string, after?: string, maxTokens = 200_000): ArchivedMessage[] {
    const rows = this.db.sql
      .prepare(
        `SELECT data FROM messages WHERE conversation_key=?
          AND rowid<=(SELECT rowid FROM messages WHERE id=?)
          AND rowid>COALESCE((SELECT rowid FROM messages WHERE id=? AND conversation_key=?),0)
          ORDER BY rowid DESC LIMIT 2000`,
      )
      .all(key, id, after ?? null, key);
    const budget = Math.max(1_000, maxTokens);
    const selected: ArchivedMessage[] = [];
    let usedTokens = 0;
    for (const row of rows) {
      const archived = JSON.parse(String(row.data)) as ArchivedMessage;
      const cost = estimateMessageTokens(archived);
      if (selected.length > 0 && usedTokens + cost > budget) break;
      selected.push(archived);
      usedTokens += cost;
    }
    return selected.reverse();
  }
  compactWindow(
    current: ArchivedMessage,
    after: string | undefined,
    limit: number,
  ): ArchivedMessage[] {
    return this.db.sql
      .prepare(
        `SELECT data FROM messages WHERE conversation_key=?
         AND rowid<=(SELECT rowid FROM messages WHERE id=?)
         AND rowid>COALESCE((SELECT rowid FROM messages WHERE id=? AND conversation_key=?),0)
         ORDER BY rowid LIMIT ?`,
      )
      .all(current.conversationKey, current.id, after ?? null, current.conversationKey, limit)
      .map((row) => JSON.parse(String(row.data)) as ArchivedMessage);
  }
  compactWindowBefore(
    current: ArchivedMessage,
    after: string | undefined,
    limit: number,
  ): ArchivedMessage[] {
    return this.db.sql
      .prepare(
        `SELECT data FROM messages WHERE conversation_key=?
         AND rowid<(SELECT rowid FROM messages WHERE id=? AND conversation_key=?)
         AND rowid>COALESCE((SELECT rowid FROM messages WHERE id=? AND conversation_key=?),0)
         ORDER BY rowid LIMIT ?`,
      )
      .all(
        current.conversationKey,
        current.id,
        current.conversationKey,
        after ?? null,
        current.conversationKey,
        limit,
      )
      .map((row) => JSON.parse(String(row.data)) as ArchivedMessage);
  }
  uncompactedStats(
    key: string,
    after?: string,
    throughId?: string,
  ): {
    count: number;
    estimatedTokens: number;
    oldestSentAt: string | null;
    newestSentAt: string | null;
    previousSentAt: string | null;
  } {
    const afterRow = after
      ? this.db.sql
          .prepare("SELECT rowid FROM messages WHERE id=? AND conversation_key=?")
          .get(after, key)
      : undefined;
    const afterRowid = afterRow ? Number(afterRow.rowid) : 0;
    const throughRow = throughId
      ? this.db.sql
          .prepare("SELECT rowid FROM messages WHERE id=? AND conversation_key=?")
          .get(throughId, key)
      : undefined;
    const maxRowid = throughRow ? Number(throughRow.rowid) : Number.MAX_SAFE_INTEGER;
    const rows = this.db.sql
      .prepare(
        "SELECT data FROM messages WHERE conversation_key=? AND rowid>? AND rowid<=? ORDER BY rowid ASC LIMIT 2000",
      )
      .all(key, afterRowid, maxRowid);
    const countRow = this.db.sql
      .prepare(
        "SELECT count(*) AS total FROM messages WHERE conversation_key=? AND rowid>? AND rowid<=?",
      )
      .get(key, afterRowid, maxRowid);
    const count = Number(countRow?.total ?? 0);
    if (count === 0) {
      return {
        count: 0,
        estimatedTokens: 0,
        oldestSentAt: null,
        newestSentAt: null,
        previousSentAt: null,
      };
    }
    let estimatedTokens = 0;
    let oldest: ArchivedMessage | null = null;
    let newest: ArchivedMessage | null = null;
    let previous: ArchivedMessage | null = null;
    for (const row of rows) {
      const msg = JSON.parse(String(row.data)) as ArchivedMessage;
      estimatedTokens += estimateMessageTokens(msg);
      if (!oldest) oldest = msg;
      previous = newest;
      newest = msg;
    }
    return {
      count,
      estimatedTokens,
      oldestSentAt: oldest?.message.sentAt ?? null,
      newestSentAt: newest?.message.sentAt ?? null,
      previousSentAt: previous?.message.sentAt ?? null,
    };
  }
  quotedBefore(current: ArchivedMessage, externalIds: string[]): ArchivedMessage[] {
    if (!externalIds.length) return [];
    return this.db.sql
      .prepare(
        `SELECT m.data FROM json_each(?) AS quote JOIN messages m ON m.external_id=quote.value
         WHERE m.connector_id=? AND m.conversation_key=?
           AND m.rowid<(SELECT rowid FROM messages WHERE id=?)
         ORDER BY quote.key`,
      )
      .all(
        JSON.stringify([...new Set(externalIds)]),
        current.connectorId,
        current.conversationKey,
        current.id,
      )
      .map((row) => JSON.parse(String(row.data)) as ArchivedMessage);
  }
  messageByExternalId(
    connectorId: string,
    key: string,
    externalId: string,
  ): ArchivedMessage | undefined {
    const row = this.db.sql
      .prepare(
        "SELECT data FROM messages WHERE connector_id=? AND conversation_key=? AND external_id=?",
      )
      .get(connectorId, key, externalId);
    return row ? (JSON.parse(String(row.data)) as ArchivedMessage) : undefined;
  }
  messageById(key: string, id: string): ArchivedMessage | undefined {
    const row = this.db.sql
      .prepare("SELECT data, cold_ref FROM messages WHERE conversation_key=? AND id=?")
      .get(key, id);
    return row ? this.parseMessage(row.data, row.cold_ref) : undefined;
  }
  messagesByIds(key: string, ids: readonly string[]): ArchivedMessage[] {
    const unique = [...new Set(ids.filter(Boolean))];
    if (!unique.length) return [];
    return this.db.sql
      .prepare(
        `SELECT m.data, m.cold_ref FROM messages m JOIN json_each(?) AS target ON m.id=target.value
         WHERE m.conversation_key=? ORDER BY m.rowid ASC`,
      )
      .all(JSON.stringify(unique), key)
      .map((row) => this.parseMessage(row.data, row.cold_ref));
  }
  messagesBetween(key: string, startId: string, endId: string, limit = 30): ArchivedMessage[] {
    const startRow = this.db.sql
      .prepare("SELECT rowid FROM messages WHERE conversation_key=? AND id=?")
      .get(key, startId);
    const endRow = this.db.sql
      .prepare("SELECT rowid FROM messages WHERE conversation_key=? AND id=?")
      .get(key, endId);
    if (!startRow || !endRow) return [];
    const low = Math.min(Number(startRow.rowid), Number(endRow.rowid));
    const high = Math.max(Number(startRow.rowid), Number(endRow.rowid));
    const cap = Math.max(1, Math.min(50, limit));
    return this.db.sql
      .prepare(
        "SELECT data FROM messages WHERE conversation_key=? AND rowid>=? AND rowid<=? ORDER BY rowid ASC LIMIT ?",
      )
      .all(key, low, high, cap)
      .map((row) => JSON.parse(String(row.data)) as ArchivedMessage);
  }
  deferUnprocessed(): void {
    this.db.sql
      .prepare(
        `UPDATE messages SET data=json_set(data,'$.replay','pending')
         WHERE json_extract(data,'$.self')=0
           AND json_extract(data,'$.replay') IS NOT 'archived'
           AND NOT EXISTS (SELECT 1 FROM runs WHERE message_id=messages.id)`,
      )
      .run();
  }
  completeReplay(
    connectorId: string,
    shouldReply: (message: ArchivedMessage) => boolean,
  ): { replies: ArchivedMessage[]; latest: ArchivedMessage[] } {
    return this.db.transaction(() => {
      const pending = this.db.sql
        .prepare(
          `SELECT data FROM messages WHERE connector_id=?
           AND json_extract(data,'$.replay')='pending' ORDER BY rowid DESC`,
        )
        .all(connectorId);
      const update = this.db.sql.prepare("UPDATE messages SET data=? WHERE id=?");
      const replies = new Map<string, ArchivedMessage>();
      const latest = new Map<string, ArchivedMessage>();
      for (const row of pending) {
        const message = JSON.parse(String(row.data)) as ArchivedMessage;
        const reply = !replies.has(message.conversationKey) && shouldReply(message);
        message.replay = reply ? "reply" : "archived";
        update.run(JSON.stringify(message), message.id);
        if (!latest.has(message.conversationKey)) latest.set(message.conversationKey, message);
        if (reply) replies.set(message.conversationKey, message);
      }
      return { replies: [...replies.values()].reverse(), latest: [...latest.values()] };
    });
  }
  private customNames(): Record<string, string> {
    const row = this.db.sql
      .prepare("SELECT data FROM settings WHERE key='conversation.names'")
      .get();
    if (!row) return {};
    try {
      const parsed = JSON.parse(String(row.data)) as unknown;
      return parsed && typeof parsed === "object" && !Array.isArray(parsed)
        ? (parsed as Record<string, string>)
        : {};
    } catch {
      return {};
    }
  }
  private saveCustomNames(names: Record<string, string>): void {
    this.db.sql
      .prepare(
        "INSERT INTO settings VALUES ('conversation.names',?) ON CONFLICT(key) DO UPDATE SET data=excluded.data",
      )
      .run(JSON.stringify(names));
  }
  conversations(): {
    id: string;
    name: string;
    platform: string;
    connectorId: string;
    externalId: string;
    kind: "group" | "private" | "channel";
  }[] {
    const names = this.customNames();
    return this.db.sql
      .prepare(
        "SELECT conversation_key,data FROM messages GROUP BY conversation_key ORDER BY max(rowid) DESC LIMIT 500",
      )
      .all()
      .map((row) => {
        const id = String(row.conversation_key);
        const archived = JSON.parse(String(row.data)) as ArchivedMessage;
        return {
          id,
          name:
            names[id] ??
            archived.message.conversation.name ??
            archived.message.conversation.conversationId,
          platform: archived.message.conversation.platform,
          connectorId: archived.connectorId,
          externalId: archived.message.conversation.conversationId,
          kind: archived.message.conversation.kind,
        };
      });
  }
  renameConversation(
    key: string,
    name: string,
  ): {
    id: string;
    name: string;
    platform: string;
    connectorId: string;
    externalId: string;
  } | null {
    return this.db.transaction(() => {
      const row = this.db.sql
        .prepare("SELECT data FROM messages WHERE conversation_key=? ORDER BY rowid DESC LIMIT 1")
        .get(key);
      if (!row) return null;
      const archived = JSON.parse(String(row.data)) as ArchivedMessage;
      const names = this.customNames();
      names[key] = name;
      this.saveCustomNames(names);
      return {
        id: key,
        name,
        platform: archived.message.conversation.platform,
        connectorId: archived.connectorId,
        externalId: archived.message.conversation.conversationId,
      };
    });
  }
  deleteConversation(key: string): "deleted" | "missing" | "busy" {
    return this.db.transaction(() => {
      const sql = this.db.sql;
      const row = sql
        .prepare("SELECT data FROM messages WHERE conversation_key=? LIMIT 1")
        .get(key);
      if (!row) return "missing";
      const sample = JSON.parse(String(row.data)) as ArchivedMessage;
      const conversation = sample.message.conversation;

      const busy = sql
        .prepare(
          `SELECT 1 FROM messages m LEFT JOIN runs r ON r.message_id=m.id
           WHERE m.conversation_key=? AND (
             (r.id IS NULL AND json_extract(m.data,'$.self')=0
               AND json_extract(m.data,'$.replay') IS NOT 'archived')
             OR json_extract(r.data,'$.state') IN ('pending','running')
             OR EXISTS (
               SELECT 1 FROM deliveries d WHERE json_extract(d.data,'$.runId')=r.id
               AND (
                 json_extract(d.data,'$.state') IN ('pending','sending')
                 OR (json_extract(d.data,'$.state')='sent' AND NOT EXISTS (
                   SELECT 1 FROM messages echo WHERE echo.conversation_key=m.conversation_key
                   AND echo.external_id=json_extract(d.data,'$.messageId')
                 ))
               )
             )
           ) LIMIT 1`,
        )
        .get(key);
      if (busy) return "busy";

      const runs =
        "SELECT r.id FROM runs r JOIN messages m ON m.id=r.message_id WHERE m.conversation_key=?";
      sql.prepare(`DELETE FROM execution_nodes WHERE run_id IN (${runs})`).run(key);
      sql
        .prepare(`DELETE FROM deliveries WHERE json_extract(data,'$.runId') IN (${runs})`)
        .run(key);
      sql
        .prepare(
          `DELETE FROM tickets WHERE id IN (
           SELECT json_extract(r.data,'$.ticketId') FROM runs r JOIN messages m ON m.id=r.message_id
           WHERE m.conversation_key=?
         )`,
        )
        .run(key);
      sql.prepare(`DELETE FROM subagent_sessions WHERE run_id IN (${runs})`).run(key);
      sql.prepare(`DELETE FROM runs WHERE id IN (${runs})`).run(key);
      sql.prepare("DELETE FROM research_records WHERE conversation_key=?").run(key);
      sql.prepare("DELETE FROM research_tainted_turns WHERE conversation_key=?").run(key);
      sql.prepare("DELETE FROM memory_items WHERE conversation_key=?").run(key);
      sql.prepare("DELETE FROM settings WHERE key=?").run(`memory.compactedThrough:${key}`);
      sql.prepare("DELETE FROM settings WHERE key=?").run(`conversation.name:${key}`);
      sql.prepare("DELETE FROM messages WHERE conversation_key=?").run(key);
      // Leave the connector's ACK watermark intact so acknowledged events cannot repopulate history.
      sql
        .prepare(
          `DELETE FROM events WHERE connector_id=?
         AND json_extract(data,'$.payload.message.conversation.platform')=?
         AND json_extract(data,'$.payload.message.conversation.conversationId')=?`,
        )
        .run(sample.connectorId, conversation.platform, conversation.conversationId);
      return "deleted";
    });
  }
  page(key: string, before?: number): { items: ArchivedMessage[]; nextCursor: string | null } {
    const rows = this.db.sql
      .prepare(
        "SELECT rowid,data,cold_ref FROM messages WHERE conversation_key=? AND rowid<? ORDER BY rowid DESC LIMIT 51",
      )
      .all(key, before ?? Number.MAX_SAFE_INTEGER);
    const visible = rows.slice(0, 50);
    return {
      items: visible.map((row) => this.parseMessage(row.data, row.cold_ref)).reverse(),
      nextCursor: rows.length > 50 ? String(visible.at(-1)!.rowid) : null,
    };
  }
  hasSpeaker(conversationKey: string, platform: string, userId: string): boolean {
    return Boolean(
      this.db.sql
        .prepare(
          `SELECT 1 FROM messages WHERE conversation_key=?
           AND json_extract(data,'$.self')=0
           AND json_extract(data,'$.message.sender.platform')=?
           AND json_extract(data,'$.message.sender.userId')=? LIMIT 1`,
        )
        .get(conversationKey, platform, userId),
    );
  }
  queryMessages(
    key: string,
    options: {
      limit: number;
      order?: "latest" | "earliest" | undefined;
      query?: string | undefined;
      sender?: string | undefined;
      date?: string | undefined;
      startDate?: string | undefined;
      endDate?: string | undefined;
    },
  ): ArchivedMessage[] {
    const limit = Math.max(1, Math.min(50, options.limit));
    const dir = options.order === "earliest" ? "ASC" : "DESC";
    // Use indexed day_key filter when populated, falling back safely for unbackfilled rows.
    const clauses = ["conversation_key=?"];
    const params: string[] = [key];
    if (options.date) {
      clauses.push("(day_key IS NULL OR day_key = ?)");
      params.push(options.date);
    }
    if (options.startDate) {
      clauses.push("(day_key IS NULL OR day_key >= ?)");
      params.push(options.startDate);
    }
    if (options.endDate) {
      clauses.push("(day_key IS NULL OR day_key <= ?)");
      params.push(options.endDate);
    }
    const rows = this.db.sql
      .prepare(
        `SELECT data, cold_ref FROM messages WHERE ${clauses.join(" AND ")} ORDER BY rowid ${dir}`,
      )
      .all(...params);
    const q = options.query?.trim().toLowerCase();
    const sender = options.sender?.trim().toLowerCase();
    const matched: ArchivedMessage[] = [];
    for (const row of rows) {
      const archived = this.parseMessage(row.data, row.cold_ref);
      if (options.date || options.startDate || options.endDate) {
        const localDate = toLocalDayKey(archived.message.sentAt);
        if (!localDate) continue;
        if (options.date && localDate !== options.date) continue;
        if (options.startDate && localDate < options.startDate) continue;
        if (options.endDate && localDate > options.endDate) continue;
      }
      if (sender) {
        const hay =
          `${archived.message.sender.nickname ?? ""} ${archived.message.sender.userId}`.toLowerCase();
        if (!hay.includes(sender)) continue;
      }
      if (q) {
        const text = archived.message.segments
          .map((seg) => (seg.type === "text" ? seg.text : ""))
          .join(" ")
          .toLowerCase();
        if (!text.includes(q)) continue;
      }
      matched.push(archived);
      if (matched.length >= limit) break;
    }
    return options.order === "earliest" ? matched : matched.reverse();
  }
}
