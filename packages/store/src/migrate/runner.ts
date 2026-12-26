import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, rmSync, statfsSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { now } from "@agent-platform/protocol";
import type {
  AppliedMigration,
  MigrationContext,
  SchemaMigration,
  SchemaMigrationPlan,
  SchemaMigrationStatus,
  StoreMigrationOptions,
} from "./types.js";

const DEFAULT_MIN_FREE_BYTES = 50 * 1024 * 1024;
const PRE_MIGRATE_BACKUP_RE = /^snapshot-.*-pre-migrate-v\d+-to-v\d+(?:-\d+)?\.sqlite$/;
const LEGACY_TABLES = ["schema_version", "settings", "messages", "runs", "platform_users"];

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

function hasMetaTable(sql: DatabaseSync): boolean {
  return Boolean(
    sql
      .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='schema_migrations'")
      .get(),
  );
}

function hasLegacyTables(sql: DatabaseSync): boolean {
  for (const name of LEGACY_TABLES) {
    if (sql.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name)) {
      return true;
    }
  }
  return false;
}

function hasLegacySchemaVersionTable(sql: DatabaseSync): boolean {
  return Boolean(
    sql.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='schema_version'").get(),
  );
}

function readAppliedMigrations(sql: DatabaseSync): AppliedMigration[] {
  if (!hasMetaTable(sql)) return [];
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
    if (!Number.isInteger(migration.version) || migration.version < 1) {
      throw new Error(
        `Invalid migration version ${migration.version} (${migration.name}): must be an integer >= 1`,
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
    if (!hasMetaTable(probe)) {
      throw new Error(
        `Pre-migrate backup verification failed (missing schema_migrations): ${target}`,
      );
    }
  } finally {
    probe.close();
  }
  return target;
}

/**
 * Deletes older `*-pre-migrate-*.sqlite` snapshots, keeping the newest `keepCount` files.
 */
export function prunePreMigrateBackups(backupDir: string, keepCount = 3): string[] {
  if (!existsSync(backupDir)) return [];
  const keep = Math.max(0, Math.floor(keepCount));
  const files = readdirSync(backupDir)
    .filter((name) => PRE_MIGRATE_BACKUP_RE.test(name))
    .map((name) => {
      const fullPath = join(backupDir, name);
      return { name, fullPath, mtimeMs: statSync(fullPath).mtimeMs };
    })
    .sort((a, b) => b.mtimeMs - a.mtimeMs || b.name.localeCompare(a.name));
  const removed: string[] = [];
  for (const file of files.slice(keep)) {
    rmSync(file.fullPath, { force: true });
    removed.push(file.name);
  }
  return removed;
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

function assertNotLegacyCutoverDatabase(sql: DatabaseSync): void {
  const legacyMarker = hasLegacySchemaVersionTable(sql);
  const metaExists = hasMetaTable(sql);
  if (legacyMarker || (!metaExists && hasLegacyTables(sql))) {
    throw new Error(
      [
        "检测到旧版数据库结构（存在遗留表或 schema_version，尚未切换至统一 v1 基线），已拒绝启动以防数据损坏。",
        "过渡步骤：",
        "1. 先使用 v0.17.1 启动并导出全量 .json.gz 备份包（勾选「包含密钥与凭据」）；",
        "2. 停止服务，将旧 platform.sqlite（及 -wal/-shm）移至备份位置，保留同一份 master.key；",
        "3. 启动当前版本自动初始化干净的 v1 基线库；",
        "4. 在控制台导入备份包（兼容旧基线 schemaVersion，按列对齐导入）。",
      ].join("\n"),
    );
  }
}

export class SchemaMigrator {
  private readonly migrations: readonly SchemaMigration[];
  private readonly maxSupportedVersion: number;

  constructor(migrations: readonly SchemaMigration[]) {
    this.migrations = validateMigrationList(migrations);
    this.maxSupportedVersion = this.migrations.at(-1)?.version ?? 0;
  }

  /**
   * Read-only preview of applied vs. pending migrations without mutating the database.
   */
  plan(sql: DatabaseSync): SchemaMigrationPlan {
    const applied = readAppliedMigrations(sql);
    const appliedByVersion = new Map(applied.map((row) => [row.version, row]));
    const currentVersion = applied.at(-1)?.version ?? 0;
    const pending = this.migrations
      .filter((m) => !appliedByVersion.has(m.version))
      .map((m) => ({ version: m.version, name: m.name }));
    const checksumMismatches = this.migrations
      .filter((m) => {
        const existing = appliedByVersion.get(m.version);
        return existing !== undefined && existing.checksum !== computeMigrationChecksum(m);
      })
      .map((m) => ({ version: m.version, name: m.name }));
    return {
      currentVersion,
      maxSupportedVersion: this.maxSupportedVersion,
      applied,
      pending,
      checksumMismatches,
    };
  }

  /**
   * Read-only status snapshot of recorded migrations.
   */
  status(sql: DatabaseSync): SchemaMigrationStatus {
    const applied = readAppliedMigrations(sql);
    return {
      currentVersion: applied.at(-1)?.version ?? 0,
      maxSupportedVersion: this.maxSupportedVersion,
      appliedCount: applied.length,
      applied,
      baselineBootstrapped: false,
      preMigrateBackupPath: null,
    };
  }

  run(sql: DatabaseSync, options: StoreMigrationOptions = {}): SchemaMigrationStatus {
    const appVersion = options.appVersion ?? "";
    const verifyChecksums = options.verifyChecksums !== false;

    // 1. Refuse pre-reset legacy databases before touching anything (updater auto-rolls back cleanly).
    assertNotLegacyCutoverDatabase(sql);

    // 2. Forward-compatibility guard: refuse to open newer databases with older binaries.
    const existingApplied = readAppliedMigrations(sql);
    const currentVersion = existingApplied.at(-1)?.version ?? 0;
    if (currentVersion > this.maxSupportedVersion) {
      throw new Error(
        `数据库版本（v${currentVersion}）高于当前程序支持上限（v${this.maxSupportedVersion}），已拒绝启动以防数据损坏`,
      );
    }

    // 3. Verify checksums for all already-applied migrations.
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
    const isFreshDatabase = currentVersion === 0 && existingApplied.length === 0;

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

    // 6. Apply each pending migration inside its own transaction + verify() + FK integrity check.
    const ctx = createMigrationContext(sql);
    for (const migration of pending) {
      const started = performance.now();
      const checksum = computeMigrationChecksum(migration);
      const shouldDisableFk = Boolean(migration.disableForeignKeys);
      if (shouldDisableFk) sql.exec("PRAGMA foreign_keys=OFF");
      try {
        runInTransaction(sql, () => {
          migration.up(ctx);
          migration.verify?.(sql);
          if (!hasMetaTable(sql)) {
            throw new Error(
              `Migration v${migration.version} (${migration.name}) did not initialize schema_migrations`,
            );
          }
          const durationMs = Math.max(0, Math.round(performance.now() - started));
          sql
            .prepare(
              `INSERT INTO schema_migrations (version, name, checksum, applied_at, duration_ms, app_version)
               VALUES (?, ?, ?, ?, ?, ?)`,
            )
            .run(migration.version, migration.name, checksum, now(), durationMs, appVersion);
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

    const applied = readAppliedMigrations(sql);
    return {
      currentVersion: applied.at(-1)?.version ?? 0,
      maxSupportedVersion: this.maxSupportedVersion,
      appliedCount: applied.length,
      applied,
      baselineBootstrapped: isFreshDatabase && pending.length > 0,
      preMigrateBackupPath,
    };
  }
}
