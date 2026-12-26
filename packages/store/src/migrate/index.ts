import { migration011Meta } from "../migrations/011-migration-meta.js";
import { migration012UsageDecouple } from "../migrations/012-usage-decouple.js";
import { migration013MessagesDayIndex } from "../migrations/013-messages-day-index.js";
import type { SchemaMigration } from "./types.js";

/**
 * Ordered list of versioned schema migrations (>= 11).
 * Frozen legacy scripts 001..010 live in ./baseline.ts.
 */
export const SCHEMA_MIGRATIONS: readonly SchemaMigration[] = [
  migration011Meta,
  migration012UsageDecouple,
  migration013MessagesDayIndex,
];

export {
  BASELINE_ENTRIES,
  BASELINE_SCHEMA_VERSION,
  LEGACY_MIN_SUPPORTED_VERSION,
} from "./baseline.js";
export {
  SchemaMigrator,
  computeChecksum,
  computeMigrationChecksum,
  createMigrationContext,
} from "./runner.js";
export { DataMigrationRunner } from "./data-runner.js";
export type {
  AppliedMigration,
  DataMigrationBatchContext,
  DataMigrationBatchResult,
  DataMigrationDryRun,
  DataMigrationJob,
  DataMigrationRecord,
  DataMigrationStatus,
  MigrationContext,
  SchemaMigration,
  SchemaMigrationStatus,
  StoreMigrationOptions,
} from "./types.js";
