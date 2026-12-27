import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { rm } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import {
  PlatformStore,
  SCHEMA_MIGRATIONS,
  SchemaMigrator,
  type DataMigrationJob,
  type SchemaMigration,
} from "@agent-platform/store";
import { event, temporaryDirectory } from "./helpers.js";

const LATEST_COUNT = SCHEMA_MIGRATIONS.length;
const LATEST_VERSION = SCHEMA_MIGRATIONS.at(-1)!.version;
const LATEST_NAME = SCHEMA_MIGRATIONS.at(-1)!.name;

test("fresh database bootstraps consolidated v1 baseline idempotently", async () => {
  const directory = await temporaryDirectory("migrate-fresh");
  const path = join(directory, "platform.sqlite");
  try {
    const store = new PlatformStore(path, { appVersion: "0.18.0" });
    try {
      const status = store.migrationStatus;
      assert.equal(status.currentVersion, LATEST_VERSION);
      assert.equal(status.maxSupportedVersion, LATEST_VERSION);
      assert.equal(status.appliedCount, LATEST_COUNT);
      assert.equal(status.baselineBootstrapped, true);
      assert.equal(status.preMigrateBackupPath, null);
      assert.equal(status.applied.at(-1)?.name, LATEST_NAME);
      assert.equal(status.applied.at(-1)?.appVersion, "0.18.0");
      const msg = store.archive.ingest("mock", event(1));
      assert.ok(msg);
    } finally {
      store.close();
    }

    // Reopening is a no-op and produces no extra backups.
    const reopened = new PlatformStore(path, { appVersion: "0.18.0" });
    try {
      assert.equal(reopened.migrationStatus.currentVersion, LATEST_VERSION);
      assert.equal(reopened.migrationStatus.appliedCount, LATEST_COUNT);
      assert.equal(reopened.migrationStatus.baselineBootstrapped, false);
      assert.equal(reopened.migrationStatus.preMigrateBackupPath, null);
    } finally {
      reopened.close();
    }

    const raw = new DatabaseSync(path, { readOnly: true });
    try {
      const legacyTable = raw
        .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='schema_version'")
        .get();
      assert.equal(legacyTable, undefined);
    } finally {
      raw.close();
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("legacy database without schema_migrations is rejected with cutover instructions", async () => {
  const directory = await temporaryDirectory("migrate-legacy-cutover");
  const path = join(directory, "platform.sqlite");
  const raw = new DatabaseSync(path);
  try {
    raw.exec(
      "CREATE TABLE schema_version(version INTEGER PRIMARY KEY); INSERT INTO schema_version VALUES (13);",
    );
    raw.close();
    assert.throws(() => new PlatformStore(path), /v0\.17\.1/);
  } finally {
    try {
      raw.close();
    } catch {
      // already closed
    }
    await rm(directory, { recursive: true, force: true });
  }
});

test("SchemaMigrator plan(), status(), checksum guard, forward guard, and pre-migrate backup work", async () => {
  const directory = await temporaryDirectory("migrate-v2");
  const path = join(directory, "platform.sqlite");
  try {
    const store = new PlatformStore(path, { appVersion: "0.18.0" });
    store.close();

    const migrationV2: SchemaMigration = {
      version: LATEST_VERSION + 1,
      name: "002_test_extra_table",
      up(ctx) {
        ctx.exec("CREATE TABLE test_extra (id TEXT PRIMARY KEY, val TEXT NOT NULL);");
        ctx.addColumnIfMissing("test_extra", "note", "TEXT");
      },
      verify(sql) {
        const ok = sql
          .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='test_extra'")
          .get();
        if (!ok) throw new Error("missing test_extra");
      },
    };

    const raw = new DatabaseSync(path);
    try {
      const migrator = new SchemaMigrator([...SCHEMA_MIGRATIONS, migrationV2]);
      const planBefore = migrator.plan(raw);
      assert.equal(planBefore.currentVersion, LATEST_VERSION);
      assert.equal(planBefore.pending.length, 1);
      assert.equal(planBefore.pending[0]!.name, "002_test_extra_table");
      assert.equal(planBefore.checksumMismatches.length, 0);

      const applied = migrator.run(raw, { dbPath: path, appVersion: "0.18.1" });
      assert.equal(applied.currentVersion, LATEST_VERSION + 1);
      assert.ok(applied.preMigrateBackupPath);
      assert.ok(existsSync(applied.preMigrateBackupPath!));
      assert.equal(migrator.status(raw).appliedCount, LATEST_COUNT + 1);
      assert.equal(migrator.plan(raw).pending.length, 0);

      // Forward-compatibility guard: older migrator refuses newer DB.
      const olderMigrator = new SchemaMigrator(SCHEMA_MIGRATIONS);
      assert.throws(() => olderMigrator.run(raw), /高于当前程序支持上限/);

      // Tampered checksum is rejected.
      const tamperedV2: SchemaMigration = { ...migrationV2, checksumInput: "tampered" };
      const tamperedMigrator = new SchemaMigrator([...SCHEMA_MIGRATIONS, tamperedV2]);
      assert.equal(tamperedMigrator.plan(raw).checksumMismatches.length, 1);
      assert.throws(() => tamperedMigrator.run(raw), /checksum mismatch/i);
    } finally {
      raw.close();
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("failed migration rolls back cleanly while preserving pre-migrate snapshot", async () => {
  const directory = await temporaryDirectory("migrate-rollback");
  const path = join(directory, "platform.sqlite");
  try {
    const store = new PlatformStore(path);
    store.close();

    const failingV2: SchemaMigration = {
      version: LATEST_VERSION + 1,
      name: "002_boom",
      up(ctx) {
        ctx.exec("CREATE TABLE should_rollback (id TEXT PRIMARY KEY);");
        throw new Error("intentional boom");
      },
    };

    const raw = new DatabaseSync(path);
    try {
      const migrator = new SchemaMigrator([...SCHEMA_MIGRATIONS, failingV2]);
      assert.throws(() => migrator.run(raw, { dbPath: path }), /intentional boom/);
      const leaked = raw
        .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='should_rollback'")
        .get();
      assert.equal(leaked, undefined);
      assert.equal(migrator.status(raw).currentVersion, LATEST_VERSION);
    } finally {
      raw.close();
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("DataMigrationRunner pruneFinished and DataLifecycleRepository cleanupMigrationsAndHealth work", async () => {
  const directory = await temporaryDirectory("migrate-cleanup");
  const path = join(directory, "platform.sqlite");
  const backupDir = join(directory, "backups");
  try {
    mkdirSync(backupDir, { recursive: true });
    for (let i = 1; i <= 5; i++) {
      writeFileSync(
        join(backupDir, `snapshot-20261226T00000${i}Z-pre-migrate-v1-to-v2.sqlite`),
        "",
      );
    }
    const store = new PlatformStore(path);
    try {
      const job: DataMigrationJob = {
        id: "test.temp_done",
        description: "temp job",
        batchSize: 10,
        dryRun: () => ({ estimatedRows: 0 }),
        runBatch: () => ({ processed: 0, nextCursor: null }),
      };
      store.dataMigrations.register(job);
      await store.dataMigrations.runUntilDone("test.temp_done");

      // Insert an obsolete finished record representing a removed historical job.
      const raw = (store as unknown as { database: { sql: DatabaseSync } }).database.sql;
      raw
        .prepare(
          `INSERT INTO data_migrations (id, status, cursor, processed_rows, total_rows, attempts, last_error, started_at, updated_at, finished_at)
           VALUES ('backfill.legacy_removed', 'done', NULL, 10, 10, 1, NULL, '2026-12-01T00:00:00Z', '2026-12-01T00:00:00Z', '2026-12-01T00:00:00Z')`,
        )
        .run();

      const pruned = store.dataMigrations.pruneFinished();
      assert.deepEqual(pruned, ["backfill.legacy_removed"]);

      // Also verify unified cleanup prunes stale pre-migrate backups and checks integrity.
      const report = store.data.cleanupMigrationsAndHealth({
        keepPreMigrateBackups: 2,
        registeredJobIds: ["compact.execution_nodes_v1", "test.temp_done"],
      });
      assert.equal(report.prunedBackups.length, 3);
      assert.equal(report.foreignKeyViolations, 0);
      assert.equal(report.integrityOk, true);
      assert.equal(readdirSync(backupDir).length, 2);
    } finally {
      store.close();
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
