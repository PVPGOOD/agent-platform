import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { now, type Message, type MessageEvent } from "@agent-platform/protocol";

export class EventLog {
  private readonly db: DatabaseSync;
  readonly connectorId: string;
  constructor(path: string, connectorId = `mock-${crypto.randomUUID()}`) {
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    this.db.exec(
      "PRAGMA journal_mode=WAL; CREATE TABLE IF NOT EXISTS metadata (key TEXT PRIMARY KEY,value TEXT NOT NULL); CREATE TABLE IF NOT EXISTS events (seq INTEGER PRIMARY KEY AUTOINCREMENT,data TEXT NOT NULL); CREATE TABLE IF NOT EXISTS actions (id TEXT PRIMARY KEY,message_id TEXT NOT NULL);",
    );
    const existing = this.db.prepare("SELECT value FROM metadata WHERE key='connectorId'").get();
    this.connectorId = existing ? String(existing.value) : connectorId;
    if (!existing)
      this.db.prepare("INSERT INTO metadata VALUES ('connectorId',?)").run(this.connectorId);
  }
  append(message: Message, self: boolean): MessageEvent {
    const result = this.db
      .prepare("INSERT INTO events(data) VALUES (?)")
      .run(JSON.stringify({ message, self }));
    return {
      v: 1,
      kind: "event",
      ts: now(),
      seq: Number(result.lastInsertRowid),
      payload: { type: "message.created", message, self },
    };
  }
  after(seq: number): MessageEvent[] {
    return this.db
      .prepare("SELECT seq,data FROM events WHERE seq>? ORDER BY seq")
      .all(seq)
      .map((row) => ({
        v: 1,
        kind: "event",
        seq: Number(row.seq),
        ts: now(),
        payload: {
          type: "message.created",
          ...(JSON.parse(String(row.data)) as { message: Message; self: boolean }),
        },
      }));
  }
  head(): number {
    return Number(
      this.db.prepare("SELECT coalesce(max(seq),0) AS seq FROM events").get()?.seq ?? 0,
    );
  }
  action(id: string): string | undefined {
    const row = this.db.prepare("SELECT message_id FROM actions WHERE id=?").get(id);
    return row ? String(row.message_id) : undefined;
  }
  recordAction(id: string, message: Message): MessageEvent {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const event = this.append(message, true);
      this.db.prepare("INSERT INTO actions VALUES (?,?)").run(id, message.messageId);
      this.db.exec("COMMIT");
      return event;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }
  close(): void {
    this.db.close();
  }
}
