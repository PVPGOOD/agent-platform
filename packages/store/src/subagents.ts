import type { StoreDatabase } from "./database.js";
import type { ArchivedMessage } from "./records.js";

export interface SubagentSession {
  sessionId: string;
  role: string;
  template: string;
  runId: string;
  skillKeys?: string[];
  rounds: {
    task: string;
    findings: string[];
    recordIds: string[];
    evidenceScope?: {
      excerpts?: { path: string; text: string; matched: boolean }[];
      [key: string]: unknown;
    };
  }[];
}

export class SubagentRepository {
  private readonly busy = new Set<string>();
  constructor(private readonly db: StoreDatabase) {}

  // Keep one snapshot per run. A failed delivery cannot hide a previously delivered checkpoint.
  recent(message: ArchivedMessage, actorId: string, quotedRunId?: string): SubagentSession[] {
    return this.db.sql
      .prepare(
        `
      WITH visible AS (
        SELECT s.data, s.rowid AS seq, s.run_id, s.id,
          ROW_NUMBER() OVER (PARTITION BY s.id ORDER BY s.rowid DESC) AS pos,
          MAX(s.run_id IS ?) OVER (PARTITION BY s.id) AS quoted
        FROM subagent_sessions s JOIN runs r ON r.id=s.run_id JOIN messages m ON m.id=r.message_id
        WHERE s.conversation_key=? AND s.actor_id=? AND s.closed=0
          AND json_extract(m.data,'$.message.sentAt')<=? AND m.id!=?
          AND json_extract(r.data,'$.state')='done' AND json_extract(r.data,'$.output') IS NOT NULL
          AND EXISTS (SELECT 1 FROM deliveries d WHERE json_extract(d.data,'$.runId')=r.id
            AND json_extract(d.data,'$.state')='sent')
      )
      SELECT data FROM visible WHERE pos=1 ORDER BY quoted DESC, seq DESC LIMIT 6
    `,
      )
      .all(
        quotedRunId ?? null,
        message.conversationKey,
        actorId,
        message.message.sentAt,
        message.id,
      )
      .map(({ data }) => JSON.parse(String(data)) as SubagentSession);
  }

  managed(runId: string) {
    return Boolean(
      this.db.sql.prepare("SELECT 1 FROM subagent_sessions WHERE run_id=? LIMIT 1").get(runId),
    );
  }

  save(session: SubagentSession, conversationKey: string, actorId: string) {
    this.db.sql
      .prepare(
        `INSERT INTO subagent_sessions (id,run_id,conversation_key,actor_id,data)
      VALUES (?,?,?,?,?) ON CONFLICT(id,run_id) DO UPDATE SET data=excluded.data WHERE closed=0`,
      )
      .run(session.sessionId, session.runId, conversationKey, actorId, JSON.stringify(session));
  }

  // The caller must additionally restrict access to the handles actually exposed this turn.
  async withSession<T>(
    session: SubagentSession,
    conversationKey: string,
    actorId: string,
    work: () => Promise<T>,
  ) {
    const id = session.sessionId;
    if (this.busy.has(id)) return { status: "busy" };
    const row = this.db.sql
      .prepare(
        `SELECT 1 FROM subagent_sessions
      WHERE id=? AND run_id=? AND conversation_key=? AND actor_id=? AND closed=0`,
      )
      .get(id, session.runId, conversationKey, actorId);
    if (!row) return { status: "unavailable" };
    this.busy.add(id);
    try {
      return await work();
    } finally {
      this.busy.delete(id);
    }
  }

  close(sessionId: string, conversationKey: string, actorId: string) {
    return (
      this.db.sql
        .prepare(
          "UPDATE subagent_sessions SET closed=1 WHERE id=? AND conversation_key=? AND actor_id=? AND closed=0",
        )
        .run(sessionId, conversationKey, actorId).changes > 0
    );
  }
}
