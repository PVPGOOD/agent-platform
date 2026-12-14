import { identityKey, now } from "@agent-platform/protocol";
import type { StoreDatabase } from "./database.js";
import type { ArchivedMessage } from "./records.js";
import type { SettingsRepository } from "./settings.js";

export type MemoryKind = "profile" | "preference" | "consensus" | "background" | "decision";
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
    // Per conversation; never recall another participant's private profile or preferences.
    const query = this.db.sql.prepare(
      `${entries} WHERE m.conversation_key=? AND m.subject=?
       AND v.valid_to IS NULL AND v.status='active' ORDER BY v.valid_from DESC,m.id LIMIT ?`,
    );
    return [
      ...query.all(message.conversationKey, identityKey(message.message.sender), 8),
      ...query.all(message.conversationKey, "group", 4),
    ] as Entry[];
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
    kind: "profile" | "preference" | "consensus" | "decision",
    slot: string,
    content: string,
    evidence: string[],
  ): boolean {
    if (message.self) return false;
    return this.db.transaction(() => {
      if (
        !this.db.sql
          .prepare("SELECT 1 FROM messages WHERE id=? AND conversation_key=?")
          .get(message.id, message.conversationKey)
      )
        return false;
      const group = kind === "consensus" || kind === "decision";
      const key = { subject: group ? "group" : identityKey(message.message.sender), kind, slot };
      const id = this.findOrCreate(message.conversationKey, key);
      const current = this.history(message.conversationKey, id)[0];
      if (current?.status === "disputed" || (group && current?.source === "operator")) return false;
      if (current?.content === content) return false;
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
    });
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
