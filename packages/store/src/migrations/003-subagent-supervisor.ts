import type { SchemaMigration } from "../migrate/types.js";

const subagentSupervisorSchema = `
  CREATE TABLE IF NOT EXISTS subagent_tasks (
    worker_id TEXT PRIMARY KEY,
    conversation_key TEXT NOT NULL,
    connector_id TEXT NOT NULL,
    actor_id TEXT NOT NULL,
    role TEXT NOT NULL,
    run_id TEXT NOT NULL,
    tier TEXT NOT NULL,
    mode TEXT NOT NULL,
    status TEXT NOT NULL,
    task TEXT NOT NULL,
    tool_groups TEXT NOT NULL DEFAULT '[]',
    skills TEXT NOT NULL DEFAULT '[]',
    depends_on TEXT NOT NULL DEFAULT '[]',
    handoff_from TEXT,
    pipeline TEXT,
    milestones TEXT NOT NULL DEFAULT '[]',
    output TEXT,
    error TEXT,
    evidence_json TEXT,
    started_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    ended_at TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_subagent_tasks_conv
    ON subagent_tasks(conversation_key, updated_at DESC);
  CREATE INDEX IF NOT EXISTS idx_subagent_tasks_status
    ON subagent_tasks(status, updated_at DESC);
`;

/**
 * Adds conversation-scoped `subagent_tasks` table for cross-run `SubagentSupervisor`
 * persistence, progress milestones, restart recovery, and NL control.
 */
export const migration003SubagentSupervisor: SchemaMigration = {
  version: 3,
  name: "003_subagent_supervisor",
  checksumInput: `3:003_subagent_supervisor:${subagentSupervisorSchema}`,
  up(ctx) {
    ctx.exec(subagentSupervisorSchema);
  },
  verify(sql) {
    const ok = sql
      .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='subagent_tasks'")
      .get();
    if (!ok) {
      throw new Error("Migration 003_subagent_supervisor missing required table: subagent_tasks");
    }
  },
};
