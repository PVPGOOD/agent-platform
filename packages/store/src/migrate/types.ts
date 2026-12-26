import type { DatabaseSync } from "node:sqlite";

export interface MigrationContext {
  readonly sql: DatabaseSync;
  exec(statement: string): void;
  hasTable(name: string): boolean;
  hasColumn(table: string, column: string): boolean;
  hasIndex(name: string): boolean;
  addColumnIfMissing(table: string, column: string, definition: string): boolean;
}

export interface SchemaMigration {
  /** Strictly increasing version number. Frozen once shipped. */
  readonly version: number;
  /** Unique, stable migration name (e.g. "011_migration_meta"). */
  readonly name: string;
  /** Optional stable text hashed into checksum (defaults to name + version + up.toString()). */
  readonly checksumInput?: string;
  /** Request an extra pre-migrate backup even if global policy is relaxed. */
  readonly requiresBackup?: boolean;
  /** Temporarily disable foreign keys inside this migration, then run PRAGMA foreign_key_check. */
  readonly disableForeignKeys?: boolean;
  up(ctx: MigrationContext): void;
  /** Post-migration invariant checks executed inside the migration transaction. */
  verify?(sql: DatabaseSync): void;
}

export interface AppliedMigration {
  version: number;
  name: string;
  checksum: string;
  appliedAt: string;
  durationMs: number;
  appVersion: string;
}

export interface SchemaMigrationStatus {
  currentVersion: number;
  maxSupportedVersion: number;
  appliedCount: number;
  applied: AppliedMigration[];
  baselineBootstrapped: boolean;
  preMigrateBackupPath: string | null;
}

export interface SchemaMigrationPlan {
  currentVersion: number;
  maxSupportedVersion: number;
  applied: AppliedMigration[];
  pending: Array<{ version: number; name: string }>;
  checksumMismatches: Array<{ version: number; name: string }>;
}

export interface DataCleanupReport {
  prunedJobs: string[];
  prunedBackups: string[];
  foreignKeyViolations: number;
  integrityOk: boolean;
}

export interface StoreMigrationOptions {
  /** Database file path or ":memory:". */
  dbPath?: string;
  /** Application version recorded in schema_migrations. */
  appVersion?: string;
  /** Override migrations list (primarily for testing). */
  migrations?: readonly SchemaMigration[];
  /** Override pre-migrate backup directory. */
  backupDir?: string;
  /** Skip pre-migrate VACUUM INTO backup (e.g. tests or after an existing pre-restore snapshot). */
  skipBackup?: boolean;
  /** Enforce checksum verification for already-applied migrations (default true). */
  verifyChecksums?: boolean;
  /** Minimum free disk space in bytes required before running a snapshot + migration. */
  minFreeBytes?: number;
}

export type DataMigrationStatus = "pending" | "running" | "paused" | "done" | "failed";

export interface DataMigrationDryRun {
  estimatedRows: number;
  estimatedBytes?: number;
  notes?: string;
}

export interface DataMigrationBatchContext {
  readonly sql: DatabaseSync;
  readonly cursor: string | null;
  readonly batchSize: number;
  transaction<T>(operation: () => T): T;
}

export interface DataMigrationBatchResult {
  processed: number;
  /** Null indicates all rows have been migrated. */
  nextCursor: string | null;
}

export interface DataMigrationJob {
  readonly id: string;
  readonly description: string;
  readonly batchSize: number;
  dryRun(sql: DatabaseSync): DataMigrationDryRun;
  runBatch(ctx: DataMigrationBatchContext): DataMigrationBatchResult;
}

export interface DataMigrationRecord {
  id: string;
  status: DataMigrationStatus;
  cursor: string | null;
  processedRows: number;
  totalRows: number;
  attempts: number;
  lastError: string | null;
  startedAt: string | null;
  updatedAt: string;
  finishedAt: string | null;
}
