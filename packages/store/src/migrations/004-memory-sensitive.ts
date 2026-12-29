import type { SchemaMigration } from "../migrate/types.js";

const sensitiveIndexSql = `
  CREATE INDEX IF NOT EXISTS idx_memory_items_sensitive
    ON memory_items(subject, sensitive, scope_mode);
`;

const backfillSensitiveSql = `
  UPDATE memory_items
  SET sensitive = 1
  WHERE sensitive = 0
    AND subject <> 'group'
    AND (
      lower(tags) LIKE '%"sensitive"%'
      OR lower(tags) LIKE '%"private"%'
      OR tags LIKE '%"私密"%'
      OR tags LIKE '%"隐私"%'
      OR (
        scope_mode = 'conversation'
        AND EXISTS (
          SELECT 1 FROM messages pm
          WHERE pm.conversation_key = memory_items.conversation_key
            AND json_extract(pm.data, '$.message.conversation.kind') = 'private'
        )
      )
    );
`;

/**
 * Adds physical `sensitive` isolation column to `memory_items` so private/sensitive
 * personal memories are filtered directly at SQL query boundaries.
 */
export const migration004MemorySensitive: SchemaMigration = {
  version: 4,
  name: "004_memory_sensitive",
  checksumInput: `4:004_memory_sensitive:${sensitiveIndexSql}:${backfillSensitiveSql}`,
  up(ctx) {
    const cols = ctx.sql.prepare("PRAGMA table_info(memory_items)").all() as { name: string }[];
    if (!cols.some((c) => c.name === "sensitive")) {
      ctx.exec("ALTER TABLE memory_items ADD COLUMN sensitive INTEGER NOT NULL DEFAULT 0");
    }
    ctx.exec(sensitiveIndexSql);
    ctx.exec(backfillSensitiveSql);
  },
  verify(sql) {
    const cols = sql.prepare("PRAGMA table_info(memory_items)").all() as { name: string }[];
    if (!cols.some((c) => c.name === "sensitive")) {
      throw new Error(
        "Migration 004_memory_sensitive missing required column: memory_items.sensitive",
      );
    }
  },
};
