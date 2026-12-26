import type { SchemaMigration } from "../migrate/types.js";

const coldChunksDdl = `
  CREATE TABLE IF NOT EXISTS cold_archive_chunks (
    domain TEXT NOT NULL,
    day_key TEXT NOT NULL,
    file_path TEXT NOT NULL,
    rows INTEGER NOT NULL,
    raw_bytes INTEGER NOT NULL,
    compressed_bytes INTEGER NOT NULL,
    sha256 TEXT NOT NULL,
    conversations TEXT NOT NULL DEFAULT '[]',
    archived_at TEXT NOT NULL,
    PRIMARY KEY (domain, day_key)
  );
  CREATE INDEX IF NOT EXISTS idx_cold_archive_day ON cold_archive_chunks(day_key DESC);
`;

export const migration013MessagesDayIndex: SchemaMigration = {
  version: 13,
  name: "013_messages_day_index",
  checksumInput: `messages+sent_at,day_key,cold_ref,memory_badge;${coldChunksDdl}`,
  up(ctx) {
    ctx.addColumnIfMissing("messages", "sent_at", "TEXT");
    ctx.addColumnIfMissing("messages", "day_key", "TEXT");
    ctx.addColumnIfMissing("messages", "cold_ref", "TEXT");
    ctx.addColumnIfMissing("messages", "memory_badge", "TEXT");
    ctx.exec(`
      CREATE INDEX IF NOT EXISTS idx_messages_conv_day ON messages(conversation_key, day_key);
      CREATE INDEX IF NOT EXISTS idx_messages_day ON messages(day_key);
      ${coldChunksDdl}
    `);
  },
  verify(sql) {
    const cols = new Set(
      (sql.prepare("PRAGMA table_info(messages)").all() as Array<{ name: string }>).map(
        (c) => c.name,
      ),
    );
    for (const col of ["sent_at", "day_key", "cold_ref", "memory_badge"]) {
      if (!cols.has(col)) {
        throw new Error(`Migration 013 verification failed: missing column messages.${col}`);
      }
    }
    const table = sql
      .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='cold_archive_chunks'")
      .get();
    if (!table) {
      throw new Error("Migration 013 verification failed: missing table cold_archive_chunks");
    }
  },
};
