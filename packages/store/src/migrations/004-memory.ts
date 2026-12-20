export const memorySchema = `
  INSERT OR IGNORE INTO schema_version VALUES (4);
  CREATE TABLE IF NOT EXISTS memory_items (
    id TEXT PRIMARY KEY, conversation_key TEXT NOT NULL, subject TEXT NOT NULL,
    kind TEXT NOT NULL, slot TEXT NOT NULL,
    horizon TEXT NOT NULL DEFAULT 'long', activation TEXT NOT NULL DEFAULT 'global',
    scope_mode TEXT NOT NULL DEFAULT 'global', tags TEXT NOT NULL DEFAULT '[]',
    meta_version INTEGER NOT NULL DEFAULT 0,
    UNIQUE(conversation_key, subject, kind, slot)
  );
  CREATE TABLE IF NOT EXISTS memory_versions (
    item_id TEXT NOT NULL REFERENCES memory_items(id) ON DELETE CASCADE,
    revision INTEGER NOT NULL, content TEXT NOT NULL, status TEXT NOT NULL,
    source TEXT NOT NULL, evidence_id TEXT REFERENCES messages(id) ON DELETE SET NULL,
    valid_from TEXT NOT NULL, valid_to TEXT,
    PRIMARY KEY(item_id,revision), UNIQUE(item_id,evidence_id)
  );
  CREATE UNIQUE INDEX IF NOT EXISTS memory_current ON memory_versions(item_id) WHERE valid_to IS NULL;
  CREATE TABLE IF NOT EXISTS memory_evidence (
    item_id TEXT NOT NULL, revision INTEGER NOT NULL,
    message_id TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
    PRIMARY KEY(item_id,revision,message_id),
    FOREIGN KEY(item_id,revision) REFERENCES memory_versions(item_id,revision) ON DELETE CASCADE
  );
`;
