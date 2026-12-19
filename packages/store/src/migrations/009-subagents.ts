export const subagentSchema = `
  CREATE TABLE IF NOT EXISTS subagent_sessions (
    id TEXT NOT NULL,
    run_id TEXT NOT NULL REFERENCES runs(id),
    conversation_key TEXT NOT NULL,
    actor_id TEXT NOT NULL,
    closed INTEGER NOT NULL DEFAULT 0,
    data TEXT NOT NULL,
    PRIMARY KEY(id, run_id)
  );
  CREATE INDEX IF NOT EXISTS subagent_owner ON subagent_sessions(conversation_key, actor_id, closed);
  CREATE INDEX IF NOT EXISTS subagent_run ON subagent_sessions(run_id);
  CREATE INDEX IF NOT EXISTS deliveries_run_state ON deliveries(json_extract(data,'$.runId'),json_extract(data,'$.state'));
  INSERT OR IGNORE INTO schema_version VALUES (9);
`;
