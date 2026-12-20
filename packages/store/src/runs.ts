import { now } from "@agent-platform/protocol";
import type { StoreDatabase } from "./database.js";
import type { ArchivedMessage, RunRecord } from "./records.js";
import type { UsersRepository } from "./users.js";

export class RunRepository {
  constructor(
    private readonly db: StoreDatabase,
    private readonly users: UsersRepository,
  ) {}
  create(message: ArchivedMessage): RunRecord {
    return this.db.transaction(() => {
      const timestamp = now();
      const run: RunRecord = {
        id: crypto.randomUUID(),
        ticketId: crypto.randomUUID(),
        messageId: message.id,
        conversationKey: message.conversationKey,
        actorId: this.users.resolveMessageUserId(message),
        state: "pending",
        createdAt: timestamp,
        updatedAt: timestamp,
        trace: message.receivedAt
          ? [
              {
                stage: "connector.inbound",
                at: message.receivedAt,
                detail: "连接器事件已持久化归档",
              },
            ]
          : [],
        ...(message.receivedAt
          ? {
              queueWaitMs: Math.max(
                0,
                new Date(timestamp).getTime() - new Date(message.receivedAt).getTime(),
              ),
            }
          : {}),
      };
      this.db.sql
        .prepare("INSERT INTO tickets VALUES (?,?,?,?)")
        .run(run.ticketId, "pending", run.actorId, timestamp);
      this.db.sql
        .prepare("INSERT INTO runs VALUES (?,?,?)")
        .run(run.id, run.messageId, JSON.stringify(run));
      return run;
    });
  }
  save(run: RunRecord): void {
    this.db.transaction(() => this.write(run));
  }
  // Used inside an already-open transaction when committing output and delivery together.
  write(run: RunRecord): void {
    run.updatedAt = now();
    this.db.sql.prepare("UPDATE runs SET data=? WHERE id=?").run(JSON.stringify(run), run.id);
    this.db.sql.prepare("UPDATE tickets SET state=? WHERE id=?").run(run.state, run.ticketId);
  }
  get(id: string): RunRecord | undefined {
    const row = this.db.sql.prepare("SELECT data FROM runs WHERE id=?").get(id);
    return row ? (JSON.parse(String(row.data)) as RunRecord) : undefined;
  }
  forMessage(messageId: string): RunRecord | undefined {
    const row = this.db.sql.prepare("SELECT data FROM runs WHERE message_id=?").get(messageId);
    return row ? (JSON.parse(String(row.data)) as RunRecord) : undefined;
  }
  recentGuides(current: RunRecord, role: string): string[] {
    const since = new Date(Date.parse(current.createdAt) - 30 * 60_000).toISOString();
    const rows = this.db.sql
      .prepare(
        `SELECT CASE WHEN json_extract(r.data,'$.guideReads.role')=? THEN json_extract(r.data,'$.guideReads.names') END AS names
      FROM messages m JOIN runs r ON r.message_id=m.id
      WHERE m.conversation_key=? AND json_extract(r.data,'$.actorId')=?
        AND json_extract(r.data,'$.createdAt') BETWEEN ? AND ?
        AND json_extract(r.data,'$.state')='done' AND json_extract(r.data,'$.output') IS NOT NULL
        AND r.id<>? ORDER BY m.rowid DESC LIMIT 4`,
      )
      .all(role, current.conversationKey, current.actorId, since, current.createdAt, current.id);
    return [
      ...new Set(
        rows.flatMap((row) =>
          typeof row.names === "string" ? (JSON.parse(row.names) as string[]) : [],
        ),
      ),
    ];
  }
  recentDeliveredResearch(
    message: ArchivedMessage,
    actorId: string,
    quotedRunId?: string,
  ): RunRecord[] {
    return this.db.sql
      .prepare(
        `SELECT r.data FROM messages m JOIN runs r ON r.message_id=m.id
         WHERE m.conversation_key=? AND json_extract(m.data,'$.message.sentAt')<=? AND m.id!=?
           AND json_extract(r.data,'$.actorId')=?
           AND json_extract(r.data,'$.state')='done'
           AND json_extract(r.data,'$.output') IS NOT NULL
           AND (NOT EXISTS (SELECT 1 FROM subagent_sessions s WHERE s.run_id=r.id) OR EXISTS (SELECT 1 FROM subagent_sessions s WHERE s.run_id=r.id AND s.closed=0 AND json_extract(s.data,'$.template')='research'))
           AND EXISTS (
             SELECT 1 FROM execution_nodes e WHERE e.run_id=r.id
               AND json_extract(e.data,'$.kind')='agent'
               AND json_extract(e.data,'$.agentId')='research.agent'
               AND json_extract(e.data,'$.state')='done')
           AND EXISTS (SELECT 1 FROM deliveries d WHERE json_extract(d.data,'$.runId')=r.id
               AND json_extract(d.data,'$.state')='sent')
         ORDER BY CASE WHEN r.id=? THEN 0 ELSE 1 END,
           json_extract(m.data,'$.message.sentAt') DESC, m.rowid DESC LIMIT 3`,
      )
      .all(
        message.conversationKey,
        message.message.sentAt,
        message.id,
        actorId,
        quotedRunId ?? null,
      )
      .map((row) => JSON.parse(String(row.data)) as RunRecord);
  }
  hasCompletedForConversation(conversationKey: string, excludeRunId?: string): boolean {
    const row = excludeRunId
      ? this.db.sql
          .prepare(
            "SELECT 1 FROM runs WHERE json_extract(data,'$.conversationKey')=? AND json_extract(data,'$.state')='done' AND json_extract(data,'$.output') IS NOT NULL AND id!=? LIMIT 1",
          )
          .get(conversationKey, excludeRunId)
      : this.db.sql
          .prepare(
            "SELECT 1 FROM runs WHERE json_extract(data,'$.conversationKey')=? AND json_extract(data,'$.state')='done' AND json_extract(data,'$.output') IS NOT NULL LIMIT 1",
          )
          .get(conversationKey);
    return row !== undefined;
  }
  list(limit = 200): RunRecord[] {
    return this.db.sql
      .prepare("SELECT data FROM runs ORDER BY rowid DESC LIMIT ?")
      .all(limit)
      .map((row) => JSON.parse(String(row.data)) as RunRecord);
  }
  unfinished(): RunRecord[] {
    return this.db.sql
      .prepare("SELECT data FROM runs WHERE json_extract(data,'$.state') IN ('pending','running')")
      .all()
      .map((row) => JSON.parse(String(row.data)) as RunRecord);
  }
  page(before?: number): { items: RunRecord[]; nextCursor: string | null } {
    const rows = this.db.sql
      .prepare("SELECT rowid,data FROM runs WHERE rowid<? ORDER BY rowid DESC LIMIT 51")
      .all(before ?? Number.MAX_SAFE_INTEGER);
    const visible = rows.slice(0, 50);
    return {
      items: visible.map((row) => JSON.parse(String(row.data)) as RunRecord),
      nextCursor: rows.length > 50 ? String(visible.at(-1)!.rowid) : null,
    };
  }
}
