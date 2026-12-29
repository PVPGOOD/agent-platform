import { migration001Initial } from "../migrations/001-initial.js";
import { migration002MemoryV2 } from "../migrations/002-memory-v2.js";
import { migration003SubagentSupervisor } from "../migrations/003-subagent-supervisor.js";
import { migration004MemorySensitive } from "../migrations/004-memory-sensitive.js";
import type { SchemaMigration } from "./types.js";

/**
 * Ordered list of versioned schema migrations starting from consolidated v1 baseline.
 * `schema_migrations` is the single source of truth; do NOT edit shipped migrations.
 */
export const SCHEMA_MIGRATIONS: readonly SchemaMigration[] = [
  migration001Initial,
  migration002MemoryV2,
  migration003SubagentSupervisor,
  migration004MemorySensitive,
];

export {
  SchemaMigrator,
  computeChecksum,
  computeMigrationChecksum,
  createMigrationContext,
  prunePreMigrateBackups,
} from "./runner.js";
export { DataMigrationRunner } from "./data-runner.js";
export type {
  AppliedMigration,
  DataCleanupReport,
  DataMigrationBatchContext,
  DataMigrationBatchResult,
  DataMigrationDryRun,
  DataMigrationJob,
  DataMigrationRecord,
  DataMigrationStatus,
  MigrationContext,
  SchemaMigration,
  SchemaMigrationPlan,
  SchemaMigrationStatus,
  StoreMigrationOptions,
} from "./types.js";
