import { createHash } from "node:crypto";
import { existsSync, mkdirSync, statfsSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { now } from "@agent-platform/protocol";
import {
  BASELINE_ENTRIES,
  BASELINE_SCHEMA_VERSION,
  BASELINE_SQL_SCRIPTS,
  LEGACY_MIN_SUPPORTED_VERSION,
} from "./baseline.js";
import type {
  AppliedMigration,
  MigrationContext,
  SchemaMigration,
  SchemaMigrationStatus,
  StoreMigrationOptions,
} from "./types.js";

const DEFAULT_MIN_FREE_BYTES = 50 * 1024 * 1024;

function escapeSqlString(value: string): string {
  return value.replaceAll("'", "''");
}

function backupStamp(): string {
  return new Date().toISOString().replace(/[-:]/g, "").slice(0, 15) + "Z";
}

function quoteIdent(name: string): string {
  return `"${name.replaceAll('"', '""')}"`;
}

export function computeChecksum(input: string): string {
  return createHash("sha256").update(input).digest("hex");
}

export function computeMigrationChecksum(migration: SchemaMigration): string {
  const source =
    migration.checksumInput ?? `${migration.version}:${migration.name}:${migration.up.toString()}`;
  return computeChecksum(source);
}

export function createMigrationContext(sql: DatabaseSync): MigrationContext {
  const hasTable = (name: string): boolean =>
    Boolean(sql.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name));
  const hasColumn = (table: string, column: string): boolean => {
    if (!hasTable(table)) return false;
    const cols = sql.prepare(`PRAGMA table_info(${quoteIdent(table)})`).all() as Array<{
      name: string;
    }>;
    return cols.some((col) => col.name === column);
  };
  const hasIndex = (name: string): boolean =>
    Boolean(sql.prepare("SELECT 1 FROM sqlite_master WHERE type='index' AND name=?").get(name));
  return {
    sql,
    exec(statement: string) {
      sql.exec(statement);
    },
    hasTable,
    hasColumn,
    hasIndex,
    addColumnIfMissing(table: string, column: string, definition: string): boolean {
      if (hasColumn(table, column)) return false;
      sql.exec(`ALTER TABLE ${quoteIdent(table)} ADD COLUMN ${quoteIdent(column)} ${definition}`);
      return true;
    },
  };
}

function readLegacyMaxVersion(sql: DatabaseSync): number {
  const hasTable = Boolean(
    sql.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='schema_version'").get(),
  );
  if (!hasTable) return 0;
  const row = sql.prepare("SELECT max(version) AS version FROM schema_version").get() as
    { version?: number | null } | undefined;
  return Number(row?.version ?? 0);
}

function readAppliedMigrations(sql: DatabaseSync): AppliedMigration[] {
  const hasTable = Boolean(
    sql
      .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='schema_migrations'")
      .get(),
  );
  if (!hasTable) return [];
  const rows = sql
    .prepare(
      `SELECT version, name, checksum, applied_at AS appliedAt, duration_ms AS durationMs, app_version AS appVersion
       FROM schema_migrations ORDER BY version ASC`,
    )
    .all() as Array<{
    version: number;
    name: string;
    checksum: string;
    appliedAt: string;
    durationMs: number;
    appVersion: string;
  }>;
  return rows.map((row) => ({
    version: Number(row.version),
    name: String(row.name),
    checksum: String(row.checksum),
    appliedAt: String(row.appliedAt),
    durationMs: Number(row.durationMs),
    appVersion: String(row.appVersion),
  }));
}

function validateMigrationList(migrations: readonly SchemaMigration[]): SchemaMigration[] {
  const sorted = [...migrations].sort((a, b) => a.version - b.version);
  const seenVersions = new Set<number>();
  const seenNames = new Set<string>();
  for (const migration of sorted) {
    if (!Number.isInteger(migration.version) || migration.version <= BASELINE_SCHEMA_VERSION) {
      throw new Error(
        `Invalid migration version ${migration.version} (${migration.name}): must be an integer > ${BASELINE_SCHEMA_VERSION}`,
      );
    }
    if (seenVersions.has(migration.version)) {
      throw new Error(`Duplicate migration version: ${migration.version}`);
    }
    if (seenNames.has(migration.name)) {
      throw new Error(`Duplicate migration name: ${migration.name}`);
    }
    seenVersions.add(migration.version);
    seenNames.add(migration.name);
  }
  return sorted;
}

function ensureDiskSpace(dir: string, dbBytes: number, minFreeBytes?: number): void {
  const required = Math.max(minFreeBytes ?? DEFAULT_MIN_FREE_BYTES, dbBytes * 2);
  try {
    const stats = statfsSync(dir);
    const available = Number(stats.bavail) * Number(stats.bsize);
    if (Number.isFinite(available) && available < required) {
      const needMiB = (required / 1048576).toFixed(1);
      const freeMiB = (available / 1048576).toFixed(1);
      throw new Error(
        `Insufficient disk space before migration: need at least ${needMiB} MiB free in ${dir}, only ${freeMiB} MiB available`,
      );
    }
  } catch (error) {
    if (error instanceof Error && error.message.startsWith("Insufficient disk space")) {
      throw error;
    }
    // statfs may be unsupported on exotic filesystems; proceed without blocking.
  }
}

function createPreMigrateBackup(
  sql: DatabaseSync,
  dbPath: string,
  fromVersion: number,
  toVersion: number,
  backupDirOverride?: string,
  minFreeBytes?: number,
): string {
  const backupDir = backupDirOverride ?? join(dirname(resolve(dbPath)), "backups");
  mkdirSync(backupDir, { recursive: true });
  const dbBytes = existsSync(dbPath) ? statSync(dbPath).size : 0;
  ensureDiskSpace(backupDir, dbBytes, minFreeBytes);

  const baseName = `snapshot-${backupStamp()}-pre-migrate-v${fromVersion}-to-v${toVersion}`;
  let fileName = `${baseName}.sqlite`;
  let suffix = 1;
  while (existsSync(join(backupDir, fileName))) {
    fileName = `${baseName}-${suffix++}.sqlite`;
  }
  const target = join(backupDir, fileName);
  sql.exec(`VACUUM INTO '${escapeSqlString(target)}'`);

  const stat = statSync(target);
  if (stat.size <= 0) {
    throw new Error(`Pre-migrate backup verification failed (empty file): ${target}`);
  }
  const probe = new DatabaseSync(target, { readOnly: true });
  try {
    const tableCheck = probe
      .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='schema_version'")
      .get();
    if (!tableCheck) {
      throw new Error(`Pre-migrate backup verification failed (missing schema_version): ${target}`);
    }
  } finally {
    probe.close();
  }
  return target;
}

function recordBaselineRows(sql: DatabaseSync, appVersion: string): void {
  const insert = sql.prepare(
    `INSERT OR IGNORE INTO schema_migrations (version, name, checksum, applied_at, duration_ms, app_version)
     VALUES (?, ?, ?, ?, ?, ?)`,
  );
  const at = now();
  for (const entry of BASELINE_ENTRIES) {
    insert.run(
      entry.version,
      entry.name,
      computeChecksum(`${entry.version}:${entry.name}:${entry.sql}`),
      at,
      0,
      appVersion,
    );
  }
}

function runInTransaction(sql: DatabaseSync, operation: () => void): void {
  sql.exec("BEGIN IMMEDIATE");
  try {
    operation();
    sql.exec("COMMIT");
  } catch (error) {
    sql.exec("ROLLBACK");
    throw error;
  }
}

function assertForeignKeysClean(sql: DatabaseSync, migrationName: string): void {
  const violations = sql.prepare("PRAGMA foreign_key_check").all() as Array<
    Record<string, unknown>
  >;
  if (violations.length > 0) {
    throw new Error(
      `Foreign key check failed after migration ${migrationName}: ${JSON.stringify(violations.slice(0, 5))}`,
    );
  }
}

export class SchemaMigrator {
  private readonly migrations: readonly SchemaMigration[];
  private readonly maxSupportedVersion: number;

  constructor(migrations: readonly SchemaMigration[]) {
    this.migrations = validateMigrationList(migrations);
    this.maxSupportedVersion = this.migrations.at(-1)?.version ?? BASELINE_SCHEMA_VERSION;
  }

  run(sql: DatabaseSync, options: StoreMigrationOptions = {}): SchemaMigrationStatus {
    const appVersion = options.appVersion ?? "";
    const verifyChecksums = options.verifyChecksums !== false;
    const legacyMax = readLegacyMaxVersion(sql);
    const hasLegacySchemaTable = Boolean(
      sql.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='schema_version'").get(),
    );

    // 1. Reject pre-ledger databases BEFORE modifying anything (preserves v0.13.0 upgrade gate).
    if (hasLegacySchemaTable && legacyMax < LEGACY_MIN_SUPPORTED_VERSION) {
      throw new Error("数据库版本过旧，请先使用 v0.13.0 完成升级并核对数据");
    }

    // 2. Forward-compatibility guard: refuse to open newer databases with older binaries.
    const existingApplied = readAppliedMigrations(sql);
    const appliedMax = existingApplied.at(-1)?.version ?? 0;
    const currentVersion = Math.max(legacyMax, appliedMax);
    if (currentVersion > this.maxSupportedVersion) {
      throw new Error(
        `数据库版本（v${currentVersion}）高于当前程序支持上限（v${this.maxSupportedVersion}），已拒绝启动以防数据损坏`,
      );
    }

    // 3. Verify checksums for already-applied migrations >= 11.
    const appliedByVersion = new Map(existingApplied.map((row) => [row.version, row]));
    if (verifyChecksums) {
      for (const migration of this.migrations) {
        const applied = appliedByVersion.get(migration.version);
        if (!applied) continue;
        const expected = computeMigrationChecksum(migration);
        if (applied.checksum !== expected) {
          throw new Error(
            `Migration checksum mismatch for v${migration.version} (${migration.name}): expected ${expected}, database has ${applied.checksum}`,
          );
        }
      }
    }

    // 4. Identify pending versioned migrations.
    const pending = this.migrations.filter((m) => !appliedByVersion.has(m.version));
    const needsFreshBaseline = !hasLegacySchemaTable;
    const needsBaselineAdoption = existingApplied.length === 0;

    // 5. Create an online VACUUM INTO backup before applying migrations to an existing file DB.
    let preMigrateBackupPath: string | null = null;
    const dbPath = options.dbPath ?? ":memory:";
    if (dbPath !== ":memory:" && !options.skipBackup && currentVersion > 0 && pending.length > 0) {
      preMigrateBackupPath = createPreMigrateBackup(
        sql,
        dbPath,
        currentVersion,
        pending.at(-1)!.version,
        options.backupDir,
        options.minFreeBytes,
      );
    }

    // 6. Initialize baseline schema for brand-new empty DBs (frozen 001..010).
    let baselineBootstrapped = false;
    if (needsFreshBaseline) {
      runInTransaction(sql, () => {
        for (const script of BASELINE_SQL_SCRIPTS) sql.exec(script);
      });
      baselineBootstrapped = true;
    }

    // 7. Apply each pending migration inside its own transaction + verify() + FK integrity check.
    const ctx = createMigrationContext(sql);
    const hasMetaTable = () => ctx.hasTable("schema_migrations");
    let baselineRowsRecorded = !needsBaselineAdoption;
    for (const migration of pending) {
      const started = performance.now();
      const checksum = computeMigrationChecksum(migration);
      const shouldDisableFk = Boolean(migration.disableForeignKeys);
      if (shouldDisableFk) sql.exec("PRAGMA foreign_keys=OFF");
      try {
        runInTransaction(sql, () => {
          migration.up(ctx);
          migration.verify?.(sql);
          if (hasMetaTable()) {
            // Adopt frozen 001..010 baseline rows once schema_migrations is created.
            if (!baselineRowsRecorded) {
              recordBaselineRows(sql, appVersion);
              baselineRowsRecorded = true;
              baselineBootstrapped = true;
            }
            const durationMs = Math.max(0, Math.round(performance.now() - started));
            sql
              .prepare(
                `INSERT INTO schema_migrations (version, name, checksum, applied_at, duration_ms, app_version)
                 VALUES (?, ?, ?, ?, ?, ?)`,
              )
              .run(migration.version, migration.name, checksum, now(), durationMs, appVersion);
          }
          sql.prepare("INSERT OR IGNORE INTO schema_version VALUES (?)").run(migration.version);
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        const backupHint = preMigrateBackupPath
          ? `；升级前安全快照已保留在：${preMigrateBackupPath}`
          : "";
        throw new Error(
          `数据库迁移 v${migration.version} (${migration.name}) 失败并已回滚：${message}${backupHint}`,
          { cause: error },
        );
      } finally {
        if (shouldDisableFk) sql.exec("PRAGMA foreign_keys=ON");
      }
      if (shouldDisableFk) {
        assertForeignKeysClean(sql, migration.name);
      }
    }

    // If a legacy DB already has schema_migrations created outside pending list, still record baseline once.
    if (!baselineRowsRecorded && hasMetaTable() && readAppliedMigrations(sql).length === 0) {
      runInTransaction(sql, () => {
        recordBaselineRows(sql, appVersion);
      });
      baselineBootstrapped = true;
    }

    const applied = readAppliedMigrations(sql);
    const finalVersion = Math.max(readLegacyMaxVersion(sql), applied.at(-1)?.version ?? 0);
    return {
      currentVersion: finalVersion,
      maxSupportedVersion: this.maxSupportedVersion,
      appliedCount: applied.length,
      applied,
      baselineBootstrapped,
      preMigrateBackupPath,
    };
  }
}
