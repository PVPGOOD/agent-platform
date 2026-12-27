import type { SchemaMigration } from "../migrate/types.js";

const memoryV2Schema = `
  CREATE TABLE IF NOT EXISTS session_digests (
    id TEXT PRIMARY KEY,
    conversation_key TEXT NOT NULL,
    start_message_id TEXT NOT NULL,
    end_message_id TEXT NOT NULL,
    start_at TEXT NOT NULL,
    end_at TEXT NOT NULL,
    message_count INTEGER NOT NULL,
    speakers TEXT NOT NULL DEFAULT '[]',
    topic TEXT NOT NULL,
    summary TEXT NOT NULL,
    evidence_ids TEXT NOT NULL DEFAULT '[]',
    created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_session_digests_conv ON session_digests(conversation_key, end_at DESC);

  CREATE VIRTUAL TABLE IF NOT EXISTS memory_fts USING fts5(
    item_id UNINDEXED,
    slot,
    tags,
    content,
    tokenize = 'trigram'
  );
`;

/**
 * Adds Compact v2 `session_digests` table and trigram `memory_fts` index
 * without mutating the shipped `001_initial` baseline checksum.
 */
export const migration002MemoryV2: SchemaMigration = {
  version: 2,
  name: "002_memory_v2",
  checksumInput: `2:002_memory_v2:${memoryV2Schema}`,
  up(ctx) {
    ctx.exec(memoryV2Schema);
    const missing = ctx.sql
      .prepare(
        `SELECT m.id, m.slot, m.tags, v.content
         FROM memory_items m
         JOIN memory_versions v ON v.item_id = m.id AND v.valid_to IS NULL
         WHERE v.status = 'active'
           AND NOT EXISTS (SELECT 1 FROM memory_fts f WHERE f.item_id = m.id)`,
      )
      .all() as Array<{ id: string; slot: string; tags: string; content: string }>;
    if (missing.length > 0) {
      const insert = ctx.sql.prepare(
        "INSERT INTO memory_fts (item_id, slot, tags, content) VALUES (?,?,?,?)",
      );
      for (const row of missing) {
        let tagText = "";
        try {
          const parsed = JSON.parse(row.tags || "[]");
          tagText = Array.isArray(parsed) ? parsed.join(" ") : "";
        } catch {
          tagText = "";
        }
        insert.run(row.id, row.slot, tagText, row.content);
      }
    }
  },
  verify(sql) {
    for (const table of ["session_digests", "memory_fts"]) {
      const ok = sql
        .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?")
        .get(table);
      if (!ok) {
        throw new Error(`Migration 002_memory_v2 missing required table: ${table}`);
      }
    }
  },
};
