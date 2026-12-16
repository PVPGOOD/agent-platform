export const researchSchema = `
CREATE TABLE IF NOT EXISTS research_records (
  id TEXT PRIMARY KEY,
  conversation_key TEXT NOT NULL,
  run_id TEXT NOT NULL,
  tool TEXT NOT NULL,
  query TEXT NOT NULL DEFAULT '',
  urls TEXT NOT NULL DEFAULT '[]',
  title TEXT NOT NULL DEFAULT '',
  summary TEXT NOT NULL DEFAULT '',
  searchable_text TEXT NOT NULL DEFAULT '',
  file_path TEXT NOT NULL,
  bytes INTEGER NOT NULL,
  lines INTEGER NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_research_records_created ON research_records(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_research_records_conv ON research_records(conversation_key, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_research_records_tool ON research_records(tool, created_at DESC);
CREATE TABLE IF NOT EXISTS research_tainted_turns (
  run_id TEXT PRIMARY KEY,
  conversation_key TEXT NOT NULL,
  trigger_message_id TEXT NOT NULL,
  reply_external_ids TEXT NOT NULL DEFAULT '[]',
  record_ids TEXT NOT NULL DEFAULT '[]',
  compacted_summary TEXT,
  compacted_at TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_tainted_conv ON research_tainted_turns(conversation_key, created_at DESC);
`;
