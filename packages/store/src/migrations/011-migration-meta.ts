import type { SchemaMigration } from "../migrate/types.js";

export const migrationMetaSchema = `
  CREATE TABLE IF NOT EXISTS schema_migrations (
    version INTEGER PRIMARY KEY,
    name TEXT NOT NULL UNIQUE,
    checksum TEXT NOT NULL,
    applied_at TEXT NOT NULL,
    duration_ms INTEGER NOT NULL,
    app_version TEXT NOT NULL DEFAULT ''
  );
  CREATE TABLE IF NOT EXISTS data_migrations (
    id TEXT PRIMARY KEY,
    status TEXT NOT NULL,
    cursor TEXT,
    processed_rows INTEGER NOT NULL DEFAULT 0,
    total_rows INTEGER NOT NULL DEFAULT 0,
    attempts INTEGER NOT NULL DEFAULT 0,
    last_error TEXT,
    started_at TEXT,
    updated_at TEXT NOT NULL,
    finished_at TEXT
  );
  INSERT OR IGNORE INTO schema_version VALUES (11);
`;

export const migration011Meta: SchemaMigration = {
  version: 11,
  name: "011_migration_meta",
  checksumInput: migrationMetaSchema,
  up(ctx) {
    ctx.exec(migrationMetaSchema);
  },
  verify(sql) {
    for (const table of ["schema_migrations", "data_migrations"]) {
      const row = sql
        .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?")
        .get(table);
      if (!row) {
        throw new Error(`Migration verification failed: missing table ${table}`);
      }
    }
  },
};
