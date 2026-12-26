import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { rm } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import {
  PlatformStore,
  SCHEMA_MIGRATIONS,
  type DataMigrationJob,
  type SchemaMigration,
} from "@agent-platform/store";
import { initialSchema } from "../packages/store/src/migrations/001-initial.js";
import { executionSchema } from "../packages/store/src/migrations/002-execution-nodes.js";
import { memorySchema } from "../packages/store/src/migrations/004-memory.js";
import { researchSchema } from "../packages/store/src/migrations/005-research.js";
import { usersAndGroupsSchema } from "../packages/store/src/migrations/006-users-and-groups.js";
import { llmUsageSchema } from "../packages/store/src/migrations/007-llm-usage.js";
import { knowledgeSchema } from "../packages/store/src/migrations/008-knowledge.js";
import { subagentSchema } from "../packages/store/src/migrations/009-subagents.js";
import { authSchema } from "../packages/store/src/migrations/010-auth.js";
import { event, temporaryDirectory } from "./helpers.js";

function seedLegacyV10Database(path: string): void {
  const db = new DatabaseSync(path);
  try {
    db.exec("PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON;");
    for (const schema of [
      initialSchema,
      executionSchema,
      memorySchema,
      researchSchema,
      usersAndGroupsSchema,
      llmUsageSchema,
      knowledgeSchema,
      subagentSchema,
      authSchema,
    ]) {
      db.exec(schema);
    }
    // Mirror real production drift: v3 marker exists, v5 is absent, plus legacy identity tables.
    db.exec(`
      INSERT OR IGNORE INTO schema_version VALUES (3);
      DELETE FROM schema_version WHERE version = 5;
      CREATE TABLE IF NOT EXISTS observed_identities (id TEXT PRIMARY KEY, label TEXT NOT NULL);
      INSERT INTO observed_identities VALUES ('obs-1', 'legacy-user');
      CREATE TABLE IF NOT EXISTS identities (id TEXT PRIMARY KEY, role TEXT NOT NULL);
      INSERT INTO identities VALUES ('id-1', 'member');
    `);
  } finally {
    db.close();
  }
}

const LATEST_VERSION = SCHEMA_MIGRATIONS.at(-1)!.version;
const LATEST_NAME = SCHEMA_MIGRATIONS.at(-1)!.name;

test("fresh database bootstraps baseline and records versioned migrations idempotently", async () => {
  const directory = await temporaryDirectory("migrate-fresh");
  const path = join(directory, "platform.sqlite");
  try {
    const store = new PlatformStore(path, { appVersion: "0.16.5" });
    try {
      const status = store.migrationStatus;
      assert.equal(status.currentVersion, LATEST_VERSION);
      assert.equal(status.maxSupportedVersion, LATEST_VERSION);
      assert.equal(status.appliedCount, LATEST_VERSION);
      assert.equal(status.baselineBootstrapped, true);
      assert.equal(status.preMigrateBackupPath, null);
      assert.equal(status.applied.at(-1)?.name, LATEST_NAME);
      assert.equal(status.applied.at(-1)?.appVersion, "0.16.5");
    } finally {
      store.close();
    }

    // Reopening is a no-op and produces no extra backups.
    const reopened = new PlatformStore(path, { appVersion: "0.16.5" });
    try {
      assert.equal(reopened.migrationStatus.currentVersion, LATEST_VERSION);
      assert.equal(reopened.migrationStatus.appliedCount, LATEST_VERSION);
      assert.equal(reopened.migrationStatus.baselineBootstrapped, false);
      assert.equal(reopened.migrationStatus.preMigrateBackupPath, null);
    } finally {
      reopened.close();
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("legacy production-like v10 database adopts baseline, preserves extra tables, and backs up before migrating", async () => {
  const directory = await temporaryDirectory("migrate-legacy-v10");
  const path = join(directory, "platform.sqlite");
  try {
    seedLegacyV10Database(path);

    const store = new PlatformStore(path, { appVersion: "0.17.0" });
    try {
      const status = store.migrationStatus;
      assert.equal(status.currentVersion, LATEST_VERSION);
      assert.equal(status.appliedCount, LATEST_VERSION);
      assert.equal(status.baselineBootstrapped, true);
      assert.ok(status.preMigrateBackupPath, "expected pre-migrate backup path");
      assert.ok(existsSync(status.preMigrateBackupPath!), "expected pre-migrate backup on disk");
      assert.ok(status.preMigrateBackupPath!.includes(`pre-migrate-v10-to-v${LATEST_VERSION}`));
      const msg = store.archive.ingest("mock", event(1));
      assert.ok(msg);
    } finally {
      store.close();
    }

    // Legacy production tables and rows must remain intact.
    const raw = new DatabaseSync(path, { readOnly: true });
    try {
      assert.equal(raw.prepare("SELECT count(*) AS n FROM observed_identities").get()?.n, 1);
      assert.equal(raw.prepare("SELECT count(*) AS n FROM identities").get()?.n, 1);
      assert.equal(
        raw.prepare("SELECT count(*) AS n FROM schema_migrations").get()?.n,
        LATEST_VERSION,
      );
      assert.equal(raw.prepare("SELECT count(*) AS n FROM messages").get()?.n, 1);
    } finally {
      raw.close();
    }

    // Second open creates no duplicate backup.
    const backupsBefore = readdirSync(join(directory, "backups")).length;
    const reopened = new PlatformStore(path, { appVersion: "0.17.0" });
    reopened.close();
    assert.equal(readdirSync(join(directory, "backups")).length, backupsBefore);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("forward-incompatible newer database version is rejected before mutating data", async () => {
  const directory = await temporaryDirectory("migrate-forward-guard");
  const path = join(directory, "platform.sqlite");
  try {
    const store = new PlatformStore(path);
    store.close();

    const raw = new DatabaseSync(path);
    try {
      raw.exec("INSERT INTO schema_version VALUES (999)");
    } finally {
      raw.close();
    }

    assert.throws(() => new PlatformStore(path), /v999/);

    const check = new DatabaseSync(path, { readOnly: true });
    try {
      assert.equal(check.prepare("SELECT max(version) AS v FROM schema_version").get()?.v, 999);
    } finally {
      check.close();
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("checksum drift on an already-applied migration is rejected", async () => {
  const directory = await temporaryDirectory("migrate-checksum");
  const path = join(directory, "platform.sqlite");
  try {
    const store = new PlatformStore(path);
    store.close();

    const raw = new DatabaseSync(path);
    try {
      raw.exec("UPDATE schema_migrations SET checksum = 'tampered' WHERE version = 11");
    } finally {
      raw.close();
    }

    assert.throws(() => new PlatformStore(path), /checksum mismatch/i);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("failing migration rolls back atomically, leaves pre-migrate snapshot, and does not record version", async () => {
  const directory = await temporaryDirectory("migrate-rollback");
  const path = join(directory, "platform.sqlite");
  try {
    const initial = new PlatformStore(path);
    initial.settings.set("keep.me", { ok: true });
    initial.close();

    const nextVer = LATEST_VERSION + 1;
    const failingNext: SchemaMigration = {
      version: nextVer,
      name: `${nextVer}_failing_test`,
      up(ctx) {
        ctx.exec("CREATE TABLE partial_should_rollback (id TEXT PRIMARY KEY)");
        ctx.exec("INSERT INTO partial_should_rollback VALUES ('x')");
        throw new Error(`boom during v${nextVer}`);
      },
    };

    assert.throws(
      () =>
        new PlatformStore(path, {
          migrations: [...SCHEMA_MIGRATIONS, failingNext],
        }),
      new RegExp(`pre-migrate-v${LATEST_VERSION}-to-v${nextVer}`),
    );

    const raw = new DatabaseSync(path, { readOnly: true });
    try {
      assert.equal(
        raw
          .prepare("SELECT count(*) AS n FROM sqlite_master WHERE name='partial_should_rollback'")
          .get()?.n,
        0,
      );
      assert.equal(
        raw.prepare("SELECT max(version) AS v FROM schema_migrations").get()?.v,
        LATEST_VERSION,
      );
      assert.equal(
        raw.prepare("SELECT max(version) AS v FROM schema_version").get()?.v,
        LATEST_VERSION,
      );
    } finally {
      raw.close();
    }

    const backups = readdirSync(join(directory, "backups"));
    assert.ok(
      backups.some((name) => name.includes(`pre-migrate-v${LATEST_VERSION}-to-v${nextVer}`)),
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("custom addColumnIfMissing migration and verify hook succeed cleanly", async () => {
  const directory = await temporaryDirectory("migrate-add-col");
  const path = join(directory, "platform.sqlite");
  try {
    const nextVer = LATEST_VERSION + 1;
    const customMigration: SchemaMigration = {
      version: nextVer,
      name: `${nextVer}_add_extra_col_test`,
      up(ctx) {
        assert.equal(ctx.addColumnIfMissing("messages", "extra_tag", "TEXT"), true);
        assert.equal(ctx.addColumnIfMissing("messages", "extra_tag", "TEXT"), false);
        ctx.exec("CREATE INDEX IF NOT EXISTS idx_messages_extra_tag ON messages(extra_tag)");
      },
      verify(sql) {
        const cols = sql.prepare("PRAGMA table_info(messages)").all() as Array<{ name: string }>;
        assert.ok(cols.some((c) => c.name === "extra_tag"));
      },
    };

    const store = new PlatformStore(path, {
      migrations: [...SCHEMA_MIGRATIONS, customMigration],
      skipBackup: true,
    });
    try {
      assert.equal(store.migrationStatus.currentVersion, nextVer);
      assert.equal(store.migrationStatus.appliedCount, nextVer);
    } finally {
      store.close();
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("DataMigrationRunner supports batching, pause/resume, failure recording, and crash recovery from cursor", async () => {
  const store = new PlatformStore(":memory:");
  try {
    for (let seq = 1; seq <= 5; seq++) {
      store.archive.ingest("mock", event(seq));
    }

    let failOnce = true;
    const seenIds: string[] = [];
    const job: DataMigrationJob = {
      id: "backfill.test_tag_v1",
      description: "Tag archived messages in batches of 2",
      batchSize: 2,
      dryRun(sql) {
        const row = sql.prepare("SELECT count(*) AS n FROM messages").get() as { n: number };
        return { estimatedRows: Number(row.n) };
      },
      runBatch({ sql, cursor, batchSize }) {
        const afterRowid = cursor ? Number(cursor) : 0;
        const rows = sql
          .prepare("SELECT rowid, id FROM messages WHERE rowid > ? ORDER BY rowid ASC LIMIT ?")
          .all(afterRowid, batchSize) as Array<{ rowid: number; id: string }>;
        if (rows.length === 0) return { processed: 0, nextCursor: null };
        if (failOnce && afterRowid === 2) {
          failOnce = false;
          throw new Error("transient batch failure");
        }
        for (const r of rows) seenIds.push(String(r.id));
        const lastRowid = Number(rows.at(-1)!.rowid);
        const remaining = sql
          .prepare("SELECT count(*) AS n FROM messages WHERE rowid > ?")
          .get(lastRowid) as { n: number };
        return {
          processed: rows.length,
          nextCursor: Number(remaining.n) > 0 ? String(lastRowid) : null,
        };
      },
    };

    store.dataMigrations.register(job);
    assert.equal(store.dataMigrations.dryRun(job.id).estimatedRows, 5);
    assert.equal(store.dataMigrations.get(job.id)?.status, "pending");

    // Batch 1 succeeds (rows 1..2).
    const first = store.dataMigrations.runBatch(job.id);
    assert.equal(first.processed, 2);
    assert.equal(first.done, false);
    assert.equal(first.record.cursor, "2");
    assert.equal(first.record.processedRows, 2);

    // Pause prevents advancing.
    store.dataMigrations.pause(job.id);
    const paused = store.dataMigrations.runBatch(job.id);
    assert.equal(paused.processed, 0);
    assert.equal(paused.record.status, "paused");

    // Resume and hit simulated failure; cursor remains at 2 and error is persisted.
    store.dataMigrations.resume(job.id);
    assert.throws(() => store.dataMigrations.runBatch(job.id), /transient batch failure/);
    const failed = store.dataMigrations.get(job.id)!;
    assert.equal(failed.status, "failed");
    assert.equal(failed.cursor, "2");
    assert.equal(failed.processedRows, 2);
    assert.match(failed.lastError ?? "", /transient batch failure/);

    // Re-running finishes cleanly from cursor 2 without duplicating rows 1..2.
    const finalRecord = await store.dataMigrations.runUntilDone(job.id, {
      yieldToEventLoop: false,
    });
    assert.equal(finalRecord.status, "done");
    assert.equal(finalRecord.processedRows, 5);
    assert.equal(finalRecord.cursor, null);
    assert.ok(finalRecord.finishedAt);
    assert.equal(seenIds.length, 5);
    assert.equal(new Set(seenIds).size, 5);
  } finally {
    store.close();
  }
});

test("restoreBackup restores a legacy v10 snapshot cleanly while keeping schema_migrations intact", async () => {
  const directory = await temporaryDirectory("migrate-restore-v10");
  const path = join(directory, "platform.sqlite");
  const backupsDir = join(directory, "backups");
  try {
    const store = new PlatformStore(path);
    try {
      store.settings.set("app.marker", { version: "new" });
      mkdirSync(backupsDir, { recursive: true });
      const snapshotV10Path = join(backupsDir, "snapshot-20261201T000000Z-legacy.sqlite");
      seedLegacyV10Database(snapshotV10Path);
      const rawSnap = new DatabaseSync(snapshotV10Path);
      try {
        rawSnap
          .prepare("INSERT OR REPLACE INTO settings(key, data) VALUES (?, ?)")
          .run("app.marker", JSON.stringify({ version: "old" }));
      } finally {
        rawSnap.close();
      }

      const restored = store.data.restoreBackup("snapshot-20261201T000000Z-legacy.sqlite");
      assert.equal(restored.restoredId, "snapshot-20261201T000000Z-legacy.sqlite");
      assert.deepEqual(store.settings.get("app.marker"), { version: "old" });
      assert.equal(store.migrationStatus.currentVersion, LATEST_VERSION);
      assert.equal(store.migrationStatus.appliedCount, LATEST_VERSION);
    } finally {
      store.close();
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
