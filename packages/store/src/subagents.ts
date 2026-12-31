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

export type SupervisedWorkerTier = "fast" | "heavy";
export type SupervisedWorkerMode = "sync" | "async" | "verify_silent";
export type SupervisedWorkerStatus =
  "queued" | "running" | "paused" | "done" | "failed" | "cancelled" | "interrupted";

export interface SupervisedWorkerMilestone {
  at: string;
  summary: string;
  urgency: "info" | "interrupt";
}

export interface SupervisedWorkerPipeline {
  escalateTo: "heavy";
  reason?: string | undefined;
}

export interface SupervisedWorkerRecord {
  workerId: string;
  conversationKey: string;
  connectorId: string;
  actorId: string;
  role: string;
  runId: string;
  tier: SupervisedWorkerTier;
  mode: SupervisedWorkerMode;
  status: SupervisedWorkerStatus;
  task: string;
  toolGroups: string[];
  skills: string[];
  dependsOn: string[];
  handoffFrom?: string | undefined;
  pipeline?: SupervisedWorkerPipeline | undefined;
  milestones: SupervisedWorkerMilestone[];
  output?: string | undefined;
  error?: string | undefined;
  evidenceJson?: string | undefined;
  startedAt: string;
  updatedAt: string;
  endedAt?: string | undefined;
}

interface SubagentTaskRow {
  worker_id: string;
  conversation_key: string;
  connector_id: string;
  actor_id: string;
  role: string;
  run_id: string;
  tier: string;
  mode: string;
  status: string;
  task: string;
  tool_groups: string;
  skills: string;
  depends_on: string;
  handoff_from: string | null;
  pipeline: string | null;
  milestones: string;
  output: string | null;
  error: string | null;
  evidence_json: string | null;
  started_at: string;
  updated_at: string;
  ended_at: string | null;
}

function parseJsonSafe<T>(raw: string | null, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function rowToSupervisedWorker(row: SubagentTaskRow): SupervisedWorkerRecord {
  const pipeline = parseJsonSafe<SupervisedWorkerPipeline | undefined>(row.pipeline, undefined);
  return {
    workerId: row.worker_id,
    conversationKey: row.conversation_key,
    connectorId: row.connector_id,
    actorId: row.actor_id,
    role: row.role,
    runId: row.run_id,
    tier: row.tier === "heavy" ? "heavy" : "fast",
    mode: row.mode === "async" || row.mode === "verify_silent" ? row.mode : "sync",
    status: row.status as SupervisedWorkerStatus,
    task: row.task,
    toolGroups: parseJsonSafe<string[]>(row.tool_groups, []),
    skills: parseJsonSafe<string[]>(row.skills, []),
    dependsOn: parseJsonSafe<string[]>(row.depends_on, []),
    ...(row.handoff_from ? { handoffFrom: row.handoff_from } : {}),
    ...(pipeline ? { pipeline } : {}),
    milestones: parseJsonSafe<SupervisedWorkerMilestone[]>(row.milestones, []),
    ...(row.output !== null ? { output: row.output } : {}),
    ...(row.error !== null ? { error: row.error } : {}),
    ...(row.evidence_json !== null ? { evidenceJson: row.evidence_json } : {}),
    startedAt: row.started_at,
    updatedAt: row.updated_at,
    ...(row.ended_at !== null ? { endedAt: row.ended_at } : {}),
  };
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

  upsertTask(record: SupervisedWorkerRecord): void {
    this.db.sql
      .prepare(
        `INSERT INTO subagent_tasks (
          worker_id, conversation_key, connector_id, actor_id, role, run_id,
          tier, mode, status, task, tool_groups, skills, depends_on,
          handoff_from, pipeline, milestones, output, error, evidence_json,
          started_at, updated_at, ended_at
        ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
        ON CONFLICT(worker_id) DO UPDATE SET
          run_id=excluded.run_id,
          mode=excluded.mode,
          status=excluded.status,
          task=excluded.task,
          skills=excluded.skills,
          depends_on=excluded.depends_on,
          milestones=excluded.milestones,
          output=excluded.output,
          error=excluded.error,
          evidence_json=excluded.evidence_json,
          started_at=excluded.started_at,
          updated_at=excluded.updated_at,
          ended_at=excluded.ended_at`,
      )
      .run(
        record.workerId,
        record.conversationKey,
        record.connectorId,
        record.actorId,
        record.role,
        record.runId,
        record.tier,
        record.mode,
        record.status,
        record.task,
        JSON.stringify(record.toolGroups),
        JSON.stringify(record.skills),
        JSON.stringify(record.dependsOn),
        record.handoffFrom ?? null,
        record.pipeline ? JSON.stringify(record.pipeline) : null,
        JSON.stringify(record.milestones.slice(-12)),
        record.output ?? null,
        record.error ?? null,
        record.evidenceJson ?? null,
        record.startedAt,
        record.updatedAt,
        record.endedAt ?? null,
      );
  }

  getTask(workerId: string): SupervisedWorkerRecord | undefined {
    const row = this.db.sql
      .prepare("SELECT * FROM subagent_tasks WHERE worker_id=?")
      .get(workerId) as SubagentTaskRow | undefined;
    return row ? rowToSupervisedWorker(row) : undefined;
  }

  listTasks(
    conversationKey: string,
    options: {
      actorId?: string | undefined;
      includeTerminal?: boolean | undefined;
      limit?: number | undefined;
    } = {},
  ): SupervisedWorkerRecord[] {
    const limit = Math.max(1, Math.min(options.limit ?? 16, 50));
    const clauses = ["conversation_key=?"];
    const params: (string | number)[] = [conversationKey];
    if (options.actorId) {
      clauses.push("actor_id=?");
      params.push(options.actorId);
    }
    if (options.includeTerminal === false) {
      clauses.push("status IN ('queued','running','paused')");
    }
    params.push(limit);
    const rows = this.db.sql
      .prepare(
        `SELECT * FROM subagent_tasks WHERE ${clauses.join(" AND ")} ORDER BY updated_at DESC LIMIT ?`,
      )
      .all(...params) as unknown as SubagentTaskRow[];
    return rows.map(rowToSupervisedWorker);
  }

  markOrphanedInterrupted(endedAt: string): number {
    return Number(
      this.db.sql
        .prepare(
          `UPDATE subagent_tasks
           SET status='interrupted', updated_at=?, ended_at=COALESCE(ended_at, ?),
               error=COALESCE(error, '进程重启导致在途任务中断')
           WHERE status IN ('queued','running')`,
        )
        .run(endedAt, endedAt).changes,
    );
  }
}
