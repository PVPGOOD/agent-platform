export const knowledgeSchema = `
  INSERT OR IGNORE INTO schema_version VALUES (8);
  CREATE TABLE IF NOT EXISTS knowledge_feed_status (
    source_id TEXT PRIMARY KEY,
    checked_at TEXT NOT NULL,
    succeeded_at TEXT,
    error TEXT
  );
  CREATE TABLE IF NOT EXISTS knowledge_articles (
    url TEXT PRIMARY KEY,
    source_id TEXT NOT NULL,
    source_name TEXT NOT NULL,
    title TEXT NOT NULL,
    summary TEXT NOT NULL,
    tags TEXT NOT NULL,
    published_at TEXT,
    indexed_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS knowledge_answers (
    run_id TEXT PRIMARY KEY REFERENCES runs(id) ON DELETE CASCADE,
    conversation_key TEXT NOT NULL,
    question TEXT NOT NULL,
    summary TEXT NOT NULL,
    citations TEXT NOT NULL,
    indexed_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS knowledge_answers_scope ON knowledge_answers(conversation_key, indexed_at);
  CREATE INDEX IF NOT EXISTS knowledge_deliveries_run ON deliveries(json_extract(data, '$.runId'));
  CREATE INDEX IF NOT EXISTS knowledge_research_run ON research_records(run_id, conversation_key);
`;
