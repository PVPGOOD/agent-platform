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
