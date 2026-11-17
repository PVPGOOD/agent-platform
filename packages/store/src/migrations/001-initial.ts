export const initialSchema = `
  CREATE TABLE IF NOT EXISTS schema_version (version INTEGER PRIMARY KEY);
  INSERT OR IGNORE INTO schema_version VALUES (1);
  CREATE TABLE IF NOT EXISTS events (connector_id TEXT NOT NULL, seq INTEGER NOT NULL, data TEXT NOT NULL, PRIMARY KEY(connector_id,seq));
  CREATE TABLE IF NOT EXISTS connectors (id TEXT PRIMARY KEY, ack INTEGER NOT NULL DEFAULT 0);
  CREATE TABLE IF NOT EXISTS messages (id TEXT PRIMARY KEY, connector_id TEXT NOT NULL, external_id TEXT NOT NULL, conversation_key TEXT NOT NULL, data TEXT NOT NULL, UNIQUE(connector_id,conversation_key,external_id));
  CREATE INDEX IF NOT EXISTS messages_conversation ON messages(conversation_key);
  CREATE TABLE IF NOT EXISTS tickets (id TEXT PRIMARY KEY, state TEXT NOT NULL, creator TEXT NOT NULL, created_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS runs (id TEXT PRIMARY KEY, message_id TEXT NOT NULL UNIQUE REFERENCES messages(id), data TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS deliveries (id TEXT PRIMARY KEY, data TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS identities (id TEXT PRIMARY KEY, role TEXT NOT NULL CHECK(role IN ('owner','admin','member')));
  CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, data TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS audit_events (id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, kind TEXT NOT NULL, data TEXT NOT NULL);
`;
