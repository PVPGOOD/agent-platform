import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { PlatformStore, sha256Json } from "@agent-platform/store";
import {
  dataExportBundleSchema,
  dataResetResultSchema,
  dataStatusSchema,
} from "@agent-platform/api-contracts";
import { registerDataRoutes } from "../backends/server/src/http/routes/data.js";
import { CredentialVault } from "../backends/server/src/credentials.js";
import type { RouteContext } from "../backends/server/src/http/routes/shared.js";

function withTempStore(
  fn: (ctx: { dir: string; dbPath: string; store: PlatformStore }) => void | Promise<void>,
) {
  const dir = mkdtempSync(join(tmpdir(), "ap-data-lifecycle-"));
  const dbPath = join(dir, "platform.sqlite");
  const store = new PlatformStore(dbPath);
  return Promise.resolve()
    .then(() => fn({ dir, dbPath, store }))
    .finally(() => {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    });
}

function seedAllDomains(dir: string, dbPath: string, store: PlatformStore): void {
  // Config (providers, encrypted API key, MCP)
  store.settings.set("configuration", {
    providers: [{ id: "prov-1", name: "OpenAI", apiKeyEncrypted: "enc-secret-value-123" }],
    models: [{ id: "model-1", name: "gpt-test" }],
    agents: [],
  });
  store.settings.set("mcp:search", { revision: 1, apiKey: "sk-mcp-secret" });

  // Identities
  const user = store.users.create({ displayName: "Alice", role: "owner" });
  if (user === "duplicate_name") throw new Error("unexpected duplicate user");
  store.users.bindAccount(user.id, "mock:alice");

  // Seed chat, usage, memory, and knowledge rows with real FK constraints
  const sql = new DatabaseSync(dbPath);
  try {
    sql
      .prepare(
        "INSERT INTO messages(id, connector_id, external_id, conversation_key, data) VALUES (?,?,?,?,?)",
      )
      .run(
        "msg-1",
        "mock",
        "ext-1",
        "mock:group:g1",
        JSON.stringify({ id: "msg-1", text: "hello" }),
      );
    sql
      .prepare("INSERT INTO runs(id, message_id, data) VALUES (?,?,?)")
      .run(
        "run-1",
        "msg-1",
        JSON.stringify({ id: "run-1", status: "completed", responseText: "world" }),
      );
    sql
      .prepare(
        "INSERT INTO knowledge_answers(run_id, conversation_key, question, summary, citations, indexed_at) VALUES (?,?,?,?,?,?)",
      )
      .run("run-1", "mock:group:g1", "what is hello?", "world", "[]", "2026-12-22T00:00:01.000Z");
    sql
      .prepare(
        "INSERT INTO llm_usage_events(id, run_id, agent_id, purpose, provider_id, model_id, input_tokens, output_tokens, cached_input_tokens, duration_ms, started_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)",
      )
      .run(
        "usage-1",
        "run-1",
        "chat.main",
        "chat",
        "prov-1",
        "model-1",
        10,
        5,
        0,
        120,
        "2026-12-22T00:00:01.000Z",
      );
    sql
      .prepare(
        "INSERT INTO memory_items(id, conversation_key, subject, kind, slot) VALUES (?,?,?,?,?)",
      )
      .run("mem-1", "mock:group:g1", user.id, "preference", "pref");
    sql
      .prepare(
        "INSERT INTO memory_versions(item_id, revision, content, status, source, evidence_id, valid_from) VALUES (?,?,?,?,?,?,?)",
      )
      .run(
        "mem-1",
        1,
        "Likes concise answers",
        "active",
        "manual",
        "msg-1",
        "2026-12-22T00:00:00.000Z",
      );
    sql
      .prepare("INSERT INTO memory_evidence(item_id, revision, message_id) VALUES (?,?,?)")
      .run("mem-1", 1, "msg-1");
  } finally {
    sql.close();
  }

  // Research file on disk
  const researchDir = join(dir, "research");
  mkdirSync(researchDir, { recursive: true });
  writeFileSync(join(researchDir, "sample.jsonl"), '{"title":"cached"}\n', "utf8");
}

test("data lifecycle: selective reset preserves config, identities, and memory items", async () => {
  await withTempStore(({ dir, dbPath, store }) => {
    seedAllDomains(dir, dbPath, store);

    const before = store.data.status();
    assert.equal(before.schemaVersion, store.migrationStatus.currentVersion);
    const byDomainBefore = new Map(before.domains.map((d) => [d.domain, d]));
    assert.equal(byDomainBefore.get("config")?.protected, true);
    assert.equal(byDomainBefore.get("identities")?.protected, true);
    assert.ok((byDomainBefore.get("config")?.records ?? 0) >= 2);
    assert.ok((byDomainBefore.get("chat")?.records ?? 0) >= 2);
    assert.equal(byDomainBefore.get("knowledge")?.files, 1);

    // Protected domain without confirmation must fail
    assert.throws(() => store.data.applyReset(["config"], { confirmProtected: false }));

    // Preview non-protected reset should warn about knowledge_answers & memory_evidence
    const preview = store.data.previewReset(["chat", "usage", "knowledge"]);
    assert.equal(preview.requiresProtectedConfirm, false);
    assert.ok(preview.warnings.some((w) => w.includes("记忆本体")));

    // Apply reset with auto-backup
    const result = store.data.applyReset(["chat", "usage", "knowledge"], { createBackup: true });
    assert.ok(result.backup);
    assert.equal(result.deletedFiles, 1);
    assert.ok(result.deletedRecords > 0);
    assert.equal(existsSync(join(dir, "research", "sample.jsonl")), false);

    // Verify config, identities, and memory items are intact
    const after = store.data.status();
    const byDomainAfter = new Map(after.domains.map((d) => [d.domain, d]));
    assert.equal(byDomainAfter.get("chat")?.records, 0);
    assert.equal(byDomainAfter.get("usage")?.records, 0);
    assert.equal(byDomainAfter.get("knowledge")?.records, 0);
    assert.equal(byDomainAfter.get("config")?.records, byDomainBefore.get("config")?.records);
    assert.equal(
      byDomainAfter.get("identities")?.records,
      byDomainBefore.get("identities")?.records,
    );
    assert.equal(byDomainAfter.get("memory")?.tables.memory_items, 1);
    assert.equal(byDomainAfter.get("memory")?.tables.memory_evidence, 0);

    // Restore from auto-created backup should bring back chat/usage/knowledge
    const restored = store.data.restoreBackup(result.backup!.id);
    assert.equal(restored.restoredId, result.backup!.id);
    assert.ok(restored.safetyBackup.id.includes("pre-restore"));
    const restoredStatus = store.data.status();
    const byDomainRestored = new Map(restoredStatus.domains.map((d) => [d.domain, d]));
    assert.equal(byDomainRestored.get("chat")?.records, byDomainBefore.get("chat")?.records);
    assert.equal(byDomainRestored.get("usage")?.records, byDomainBefore.get("usage")?.records);
  });
});

test("data routes: sanitized export redacts secrets and computes valid checksums", async () => {
  await withTempStore(async ({ dir, dbPath, store }) => {
    seedAllDomains(dir, dbPath, store);
    const handlers = new Map<
      string,
      (req: { body?: unknown; params?: Record<string, string> }) => Promise<unknown>
    >();
    const route: RouteContext["route"] = (method, path, response, handler) => {
      handlers.set(`${method} ${path}`, async (req) =>
        response.parse(await handler(req as Parameters<typeof handler>[0])),
      );
    };
    registerDataRoutes({
      app: {} as RouteContext["app"],
      route,
      id: (req) => String((req.params as Record<string, unknown>).id),
      cursor: () => undefined,
      paths: {},
      deps: { store } as RouteContext["deps"],
      enrichRuns: ((runs: unknown) => runs) as RouteContext["enrichRuns"],
    });

    const status = dataStatusSchema.parse(await handlers.get("GET /data/status")!({}));
    assert.equal(status.domains.length, 7);
    const auditDomain = status.domains.find((d) => d.domain === "audit");
    assert.equal(auditDomain?.protected, false);
    const configDomain = status.domains.find((d) => d.domain === "config");
    assert.equal(configDomain?.protected, true);
    assert.equal("audit_events" in (configDomain?.tables ?? {}), false);

    const bundle = dataExportBundleSchema.parse(
      await handlers.get("POST /data/export")!({
        body: { domains: ["config", "identities", "memory"] },
      }),
    );
    assert.equal(bundle.format, "agent-platform-bundle/v1");
    assert.equal(bundle.sanitized, true);

    // Ensure raw secrets never appear in exported payload, while booleans/numbers stay typed
    const text = JSON.stringify(bundle.domains);
    assert.equal(text.includes("enc-secret-value-123"), false);
    assert.equal(text.includes("sk-mcp-secret"), false);
    assert.equal(text.includes("[REDACTED]"), true);
    assert.equal(text.includes('"hasCredential":"[REDACTED]"'), false);

    // Unredacted export with includeSecrets=true preserves stored secret fields verbatim
    const rawBundle = dataExportBundleSchema.parse(
      await handlers.get("POST /data/export")!({
        body: { domains: ["config"], includeSecrets: true },
      }),
    );
    assert.equal(rawBundle.sanitized, false);
    assert.equal(JSON.stringify(rawBundle.domains).includes("enc-secret-value-123"), true);

    // Verify checksum integrity
    assert.equal(bundle.checksums["config/settings"], sha256Json(bundle.domains.config!.settings));

    // Reset via route handler
    const reset = dataResetResultSchema.parse(
      await handlers.get("POST /data/reset/apply")!({
        body: { domains: ["usage"], createBackup: false },
      }),
    );
    assert.equal(reset.deletedRecords, 1);

    // Protected reset without confirmProtected throws HttpError 400
    await assert.rejects(
      () =>
        handlers.get("POST /data/reset/apply")!({
          body: { domains: ["config"], createBackup: false, confirmProtected: false },
        }),
      (err: { status?: number }) => err.status === 400,
    );

    // Import protected domain without confirmProtected must fail
    await assert.rejects(
      () =>
        handlers.get("POST /data/import")!({
          body: { bundle, domains: ["config"], mode: "merge", createBackup: false },
        }),
      (err: { status?: number }) => err.status === 400,
    );

    // Tampered checksum must be rejected
    const tampered = structuredClone(bundle);
    tampered.checksums["config/settings"] = "deadbeef";
    await assert.rejects(
      () =>
        handlers.get("POST /data/import")!({
          body: {
            bundle: tampered,
            domains: ["config"],
            mode: "merge",
            createBackup: false,
            confirmProtected: true,
          },
        }),
      (err: { code?: string }) => err.code === "CHECKSUM_MISMATCH",
    );

    // Valid merge import preserves existing local secrets when bundle has [REDACTED]
    const imported = (await handlers.get("POST /data/import")!({
      body: {
        bundle,
        domains: ["config", "memory"],
        mode: "merge",
        createBackup: true,
        confirmProtected: true,
      },
    })) as { importedRecords: number; backup: { id: string } | null; warnings: string[] };
    assert.ok(imported.importedRecords > 0);
    assert.ok(imported.backup?.id.includes("pre-import"));
    assert.ok(imported.warnings.some((w) => w.includes("[REDACTED]")));
    const afterConfig = store.settings.get<Record<string, unknown>>("configuration");
    assert.equal(JSON.stringify(afterConfig).includes("enc-secret-value-123"), true);
    assert.equal(JSON.stringify(afterConfig).includes("[REDACTED]"), false);

    // Replace import on memory clears old rows and restores exported rows without touching config
    store.data.applyReset(["memory"], { createBackup: false });
    assert.equal(store.data.status().domains.find((d) => d.domain === "memory")?.records, 0);
    const restoredMem = (await handlers.get("POST /data/import")!({
      body: {
        bundle,
        domains: ["memory"],
        mode: "replace",
        createBackup: false,
      },
    })) as { importedRecords: number };
    assert.ok(restoredMem.importedRecords > 0);
    assert.equal(
      store.data.status().domains.find((d) => d.domain === "memory")?.tables.memory_items,
      1,
    );

    // Cross-machine 1-click migration: export with source vault -> plaintext -> import re-encrypted with target vault
    const srcVault = new CredentialVault(join(dir, "src-master.key"));
    const dstVault = new CredentialVault(join(dir, "dst-master.key"));
    store.settings.set("mcp-plugin:github:config", {
      revision: 1,
      enabled: true,
      encryptedSecrets: {
        "github.token": srcVault.encrypt("ghp_portable_test_token"),
      },
    });
    const srcHandlers = new Map<
      string,
      (req: { body?: unknown; params?: Record<string, string> }) => Promise<unknown>
    >();
    registerDataRoutes({
      app: {} as RouteContext["app"],
      route: (method, path, response, handler) => {
        srcHandlers.set(`${method} ${path}`, async (req) =>
          response.parse(await handler(req as Parameters<typeof handler>[0])),
        );
      },
      id: (req) => String((req.params as Record<string, unknown>).id),
      cursor: () => undefined,
      paths: {},
      deps: { store, vault: srcVault } as RouteContext["deps"],
      enrichRuns: ((runs: unknown) => runs) as RouteContext["enrichRuns"],
    });
    const portable = dataExportBundleSchema.parse(
      await srcHandlers.get("POST /data/export")!({
        body: { domains: ["config"], includeSecrets: true },
      }),
    );
    assert.equal(portable.secretEncoding, "plain");
    assert.equal(JSON.stringify(portable.domains).includes("ghp_portable_test_token"), true);

    const dstHandlers = new Map<
      string,
      (req: { body?: unknown; params?: Record<string, string> }) => Promise<unknown>
    >();
    registerDataRoutes({
      app: {} as RouteContext["app"],
      route: (method, path, response, handler) => {
        dstHandlers.set(`${method} ${path}`, async (req) =>
          response.parse(await handler(req as Parameters<typeof handler>[0])),
        );
      },
      id: (req) => String((req.params as Record<string, unknown>).id),
      cursor: () => undefined,
      paths: {},
      deps: { store, vault: dstVault } as RouteContext["deps"],
      enrichRuns: ((runs: unknown) => runs) as RouteContext["enrichRuns"],
    });
    await dstHandlers.get("POST /data/import")!({
      body: {
        bundle: portable,
        domains: ["config"],
        mode: "merge",
        createBackup: false,
        confirmProtected: true,
      },
    });
    const reencrypted = store.settings.get<{ encryptedSecrets: Record<string, string> }>(
      "mcp-plugin:github:config",
    )!;
    assert.equal(
      dstVault.decrypt(reencrypted.encryptedSecrets["github.token"]!),
      "ghp_portable_test_token",
    );
  });
});

test("importDomainData toggles foreign_keys outside transaction so chunked memory-before-chat succeeds", async () => {
  const srcDir = mkdtempSync(join(tmpdir(), "ap-fk-src-"));
  const dstDir = mkdtempSync(join(tmpdir(), "ap-fk-dst-"));
  const srcPath = join(srcDir, "platform.sqlite");
  const dstPath = join(dstDir, "platform.sqlite");
  const srcStore = new PlatformStore(srcPath);
  const dstStore = new PlatformStore(dstPath);
  try {
    seedAllDomains(srcDir, srcPath, srcStore);
    const exported = srcStore.data.exportDomainData(["config", "identities", "memory", "chat"]);

    // Import memory BEFORE chat (reproducing chunked large-bundle import)
    const memRes = dstStore.data.importDomainData(["memory"], exported.domains, {
      mode: "merge",
      createBackup: false,
    });
    assert.ok(memRes.importedRecords > 0);

    // Import remaining domains; FK integrity must be completely clean afterwards
    dstStore.data.importDomainData(["config", "identities", "chat"], exported.domains, {
      mode: "merge",
      createBackup: false,
      confirmProtected: true,
    });

    // Ensure foreign_keys was re-enabled after import and no dangling references remain
    const db = new DatabaseSync(dstPath);
    try {
      const violations = db.prepare("PRAGMA foreign_key_check").all();
      assert.equal(violations.length, 0);
    } finally {
      db.close();
    }
    const rawStore = dstStore as unknown as { database: { sql: DatabaseSync } };
    const fkAfter = rawStore.database.sql.prepare("PRAGMA foreign_keys").get() as {
      foreign_keys: number;
    };
    assert.equal(fkAfter.foreign_keys, 1);

    // Verify restoreBackup also succeeds with foreign_keys restored
    const backup = dstStore.data.createBackup("pre-restore-test");
    const restored = dstStore.data.restoreBackup(backup.id);
    assert.equal(restored.restoredId, backup.fileName);
    const fkAfterRestore = rawStore.database.sql.prepare("PRAGMA foreign_keys").get() as {
      foreign_keys: number;
    };
    assert.equal(fkAfterRestore.foreign_keys, 1);
  } finally {
    srcStore.close();
    dstStore.close();
    rmSync(srcDir, { recursive: true, force: true });
    rmSync(dstDir, { recursive: true, force: true });
  }
});

test("importDomainData reconciles cross-instance duplicate users by account_id without orphaning memories", () => {
  const localDir = mkdtempSync(join(tmpdir(), "ap-merge-local-"));
  const srcDir = mkdtempSync(join(tmpdir(), "ap-merge-src-"));
  const localPath = join(localDir, "platform.sqlite");
  const srcPath = join(srcDir, "platform.sqlite");
  const localStore = new PlatformStore(localPath);
  const srcStore = new PlatformStore(srcPath);
  try {
    const localUser = localStore.users.create({ displayName: "Bob", role: "member" });
    if (localUser === "duplicate_name") throw new Error("unexpected duplicate");
    const localRaw = (localStore as unknown as { database: { sql: DatabaseSync } }).database.sql;
    localRaw
      .prepare(
        "INSERT INTO user_accounts (account_id, platform_user_id, platform, external_user_id, nickname, last_seen_at) VALUES (?,?,?,?,?,?)",
      )
      .run(
        '["qq-official","999"]',
        localUser.id,
        "qq-official",
        "999",
        "Bob",
        "2026-12-25T00:00:00.000Z",
      );
    localRaw
      .prepare(
        "INSERT INTO memory_items (id, conversation_key, subject, kind, slot, horizon, activation, scope_mode, tags, meta_version) VALUES (?,?,?,?,?,?,?,?,?,?)",
      )
      .run(
        "mem-local-1",
        "conv:1",
        localUser.id,
        "profile",
        "shared-slot",
        "long",
        "global",
        "global",
        "[]",
        0,
      );
    localRaw
      .prepare(
        "INSERT INTO memory_versions (item_id, revision, content, status, source, evidence_id, valid_from, valid_to) VALUES (?,?,?,?,?,?,?,?)",
      )
      .run(
        "mem-local-1",
        1,
        "local memory content",
        "active",
        "self",
        null,
        "2026-12-25T00:00:00.000Z",
        null,
      );

    const srcUser = srcStore.users.create({ displayName: "Bob", role: "member" });
    if (srcUser === "duplicate_name") throw new Error("unexpected duplicate");
    const srcRaw = (srcStore as unknown as { database: { sql: DatabaseSync } }).database.sql;
    srcRaw
      .prepare(
        "INSERT INTO user_accounts (account_id, platform_user_id, platform, external_user_id, nickname, last_seen_at) VALUES (?,?,?,?,?,?)",
      )
      .run(
        '["qq-official","999"]',
        srcUser.id,
        "qq-official",
        "999",
        "Bob",
        "2026-12-26T00:00:00.000Z",
      );
    srcRaw
      .prepare(
        "INSERT INTO memory_items (id, conversation_key, subject, kind, slot, horizon, activation, scope_mode, tags, meta_version) VALUES (?,?,?,?,?,?,?,?,?,?)",
      )
      .run(
        "mem-src-conflict",
        "conv:1",
        srcUser.id,
        "profile",
        "shared-slot",
        "long",
        "global",
        "global",
        "[]",
        0,
      );
    srcRaw
      .prepare(
        "INSERT INTO memory_versions (item_id, revision, content, status, source, evidence_id, valid_from, valid_to) VALUES (?,?,?,?,?,?,?,?)",
      )
      .run(
        "mem-src-conflict",
        1,
        "incoming conflicting content",
        "active",
        "self",
        null,
        "2026-12-26T00:00:00.000Z",
        null,
      );
    srcRaw
      .prepare(
        "INSERT INTO memory_items (id, conversation_key, subject, kind, slot, horizon, activation, scope_mode, tags, meta_version) VALUES (?,?,?,?,?,?,?,?,?,?)",
      )
      .run(
        "mem-src-extra",
        "conv:1",
        srcUser.id,
        "profile",
        "extra-slot",
        "long",
        "global",
        "global",
        "[]",
        0,
      );
    srcRaw
      .prepare(
        "INSERT INTO memory_versions (item_id, revision, content, status, source, evidence_id, valid_from, valid_to) VALUES (?,?,?,?,?,?,?,?)",
      )
      .run(
        "mem-src-extra",
        1,
        "incoming unique content",
        "active",
        "self",
        null,
        "2026-12-26T00:00:00.000Z",
        null,
      );

    const exported = srcStore.data.exportDomainData(["identities", "memory"]);
    const res = localStore.data.importDomainData(["identities", "memory"], exported.domains, {
      mode: "merge",
      createBackup: false,
      confirmProtected: true,
    });

    assert.ok(res.warnings.some((w) => w.includes("自动归并")));
    const raw = (localStore as unknown as { database: { sql: DatabaseSync } }).database.sql;
    const users = raw.prepare("SELECT id FROM platform_users").all() as Array<{ id: string }>;
    assert.equal(users.length, 1);
    assert.equal(users[0]!.id, localUser.id);

    const accts = raw.prepare("SELECT platform_user_id FROM user_accounts").all() as Array<{
      platform_user_id: string;
    }>;
    assert.equal(accts.length, 1);
    assert.equal(accts[0]!.platform_user_id, localUser.id);

    const items = raw
      .prepare("SELECT id, subject, slot FROM memory_items ORDER BY slot ASC")
      .all() as Array<{ id: string; subject: string; slot: string }>;
    assert.equal(items.length, 2);
    assert.equal(items[0]!.subject, localUser.id);
    assert.equal(items[0]!.slot, "extra-slot");
    assert.equal(items[1]!.subject, localUser.id);
    assert.equal(items[1]!.slot, "shared-slot");

    const localSharedVersion = raw
      .prepare("SELECT content FROM memory_versions WHERE item_id = ? AND valid_to IS NULL")
      .get(items[1]!.id) as { content: string };
    assert.equal(localSharedVersion.content, "local memory content");
    assert.equal(raw.prepare("PRAGMA foreign_key_check").all().length, 0);
  } finally {
    localStore.close();
    srcStore.close();
    rmSync(localDir, { recursive: true, force: true });
    rmSync(srcDir, { recursive: true, force: true });
  }
});
