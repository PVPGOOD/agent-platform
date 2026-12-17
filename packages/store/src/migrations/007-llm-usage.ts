export const llmUsageSchema = `
  INSERT OR IGNORE INTO schema_version VALUES (7);
  CREATE TABLE IF NOT EXISTS llm_usage_events (
    id TEXT PRIMARY KEY,
    execution_node_id TEXT UNIQUE,
    run_id TEXT,
    conversation_key TEXT,
    connector_id TEXT,
    platform TEXT NOT NULL DEFAULT 'system',
    agent_id TEXT NOT NULL,
    purpose TEXT NOT NULL DEFAULT 'unknown',
    source TEXT NOT NULL DEFAULT 'runtime',
    provider_id TEXT,
    model_id TEXT,
    remote_model_id TEXT,
    state TEXT NOT NULL DEFAULT 'done',
    simulated INTEGER NOT NULL DEFAULT 0,
    started_at TEXT NOT NULL,
    ttft_ms INTEGER,
    duration_ms INTEGER,
    input_tokens INTEGER,
    output_tokens INTEGER,
    cached_input_tokens INTEGER,
    estimated INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX IF NOT EXISTS llm_usage_by_started ON llm_usage_events(started_at);
  CREATE INDEX IF NOT EXISTS llm_usage_by_agent ON llm_usage_events(agent_id);
  CREATE INDEX IF NOT EXISTS llm_usage_by_conversation ON llm_usage_events(conversation_key);
  CREATE INDEX IF NOT EXISTS llm_usage_by_model ON llm_usage_events(provider_id, remote_model_id);
`;
