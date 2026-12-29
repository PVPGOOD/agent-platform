import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import * as sqliteVec from "sqlite-vec";
import {
  SCHEMA_MIGRATIONS,
  SchemaMigrator,
  type SchemaMigrationStatus,
  type StoreMigrationOptions,
} from "./migrate/index.js";

export interface StoreDatabaseOptions extends Omit<StoreMigrationOptions, "dbPath"> {
  readOnly?: boolean;
}

export class StoreDatabase {
  readonly sql: DatabaseSync;
  readonly path: string;
  readonly vecAvailable: boolean;
  readonly readOnly: boolean;
  migrationStatus: SchemaMigrationStatus;

  constructor(path: string, options: StoreDatabaseOptions = {}) {
    this.path = path;
    this.readOnly = Boolean(options.readOnly);
    if (!this.readOnly && path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
    this.sql = this.readOnly
      ? new DatabaseSync(path, { readOnly: true })
      : new DatabaseSync(path, { allowExtension: true });
    try {
      if (this.readOnly) {
        this.sql.exec("PRAGMA busy_timeout=3000;");
        this.vecAvailable = false;
        this.migrationStatus = {
          currentVersion: 0,
          maxSupportedVersion: 0,
          appliedCount: 0,
          applied: [],
          baselineBootstrapped: false,
          preMigrateBackupPath: null,
        };
      } else {
        this.sql.exec("PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;");
        let loaded = false;
        try {
          sqliteVec.load(this.sql);
          loaded = true;
        } catch {
          loaded = false;
        }
        this.vecAvailable = loaded;
        this.migrationStatus = this.runMigrations(options);
      }
    } catch (error) {
      this.sql.close();
      throw error;
    }
  }

  runMigrations(options: Omit<StoreMigrationOptions, "dbPath"> = {}): SchemaMigrationStatus {
    const migrator = new SchemaMigrator(options.migrations ?? SCHEMA_MIGRATIONS);
    const status = migrator.run(this.sql, {
      ...options,
      dbPath: this.path,
    });
    this.migrationStatus = status;
    return status;
  }

  transaction<T>(operation: () => T): T {
    this.sql.exec("BEGIN IMMEDIATE");
    try {
      const result = operation();
      this.sql.exec("COMMIT");
      return result;
    } catch (error) {
      this.sql.exec("ROLLBACK");
      throw error;
    }
  }

  close(): void {
    if (!this.readOnly) {
      try {
        this.sql.exec("PRAGMA wal_checkpoint(TRUNCATE);");
      } catch {
        // Best-effort checkpoint on shutdown.
      }
    }
    this.sql.close();
  }
}
