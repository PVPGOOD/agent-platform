import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { PlatformStore } from "@agent-platform/store";
import { dataOptimizeResultSchema } from "@agent-platform/api-contracts";
import { registerDataRoutes } from "../backends/server/src/http/routes/data.js";
import type { RouteContext } from "../backends/server/src/http/routes/shared.js";
import { dataBreakdown, dataOverview } from "../backends/server/src/controls/data-controls.js";
import type { ControlRuntime } from "../backends/server/src/controls/types.js";
import { event } from "./helpers.js";

function withTempStore(
  fn: (ctx: { dir: string; dbPath: string; store: PlatformStore }) => void | Promise<void>,
) {
  const dir = mkdtempSync(join(tmpdir(), "ap-slim-cold-"));
  const dbPath = join(dir, "platform.sqlite");
  const store = new PlatformStore(dbPath);
  return Promise.resolve()
    .then(() => fn({ dir, dbPath, store }))
    .finally(() => {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    });
}

test("execution_nodes strips inline dataBase64 on write, supports breakdown and slimming without losing usage stats", async () => {
  await withTempStore(({ store }) => {
    const msg = store.archive.ingest("mock", event(1))!;
    const run = store.runs.create(msg);
    const bigBase64 = "A".repeat(4096);
    const oldStartedAt = "2026-12-01T00:00:00.000Z";

    store.executions.save({
      id: "agent-1",
      runId: run.id,
      parentId: null,
      kind: "agent",
      name: "chat.main",
      agentId: "chat.main",
      state: "done",
      startedAt: oldStartedAt,
      request: { input: "hello" },
      output: "ok",
    });

    store.executions.save({
      id: "llm-1",
      runId: run.id,
      parentId: "agent-1",
      kind: "llm",
      name: "synth · 1",
      agentId: "chat.main",
      state: "done",
      startedAt: oldStartedAt,
      durationMs: 500,
      ttftMs: 100,
      ttftIncludesThinking: true,
      request: {
        modelId: "test-model",
        system: "S".repeat(8000),
        context: "C".repeat(4000),
        tools: [{ name: "a" }, { name: "b" }],
        messages: [
          {
            role: "user",
            content: "look at image",
            attachments: [{ kind: "image", mimeType: "image/png", dataBase64: bigBase64 }],
          },
        ],
      },
      output: { text: "reply", thinking: "T".repeat(1500) },
      usage: { input: 100, output: 50, cachedInput: 40 },
    });

    store.usage.record({
      executionNodeId: "llm-1",
      runId: run.id,
      conversationKey: msg.conversationKey,
      agentId: "chat.main",
      purpose: "synth",
      state: "done",
      startedAt: oldStartedAt,
      ttftMs: 100,
      durationMs: 500,
      input: 100,
      output: 50,
      cachedInput: 40,
    });

    store.executions.save({
      id: "tool-1",
      runId: run.id,
      parentId: "agent-1",
      kind: "tool",
      name: "web_search",
      agentId: "chat.main",
      state: "done",
      startedAt: oldStartedAt,
      request: { args: { query: "test" } },
      output: { recordId: "res_123", data: "X".repeat(3000) },
      modelOutput: { truncated: true, data: "Y".repeat(2000) },
    });

    // Base64 was stripped immediately on save.
    const savedLlm = store.executions.list(run.id).find((n) => n.id === "llm-1")!;
    assert.equal(JSON.stringify(savedLlm.request).includes(bigBase64), false);
    assert.match(JSON.stringify(savedLlm.request), /\[omitted:4096b:sha256:/);

    const breakdown = store.executions.breakdown();
    assert.equal(breakdown.totalNodes, 3);
    assert.ok(breakdown.llmRequestFields.systemBytes >= 8000);
    assert.equal(breakdown.llmRequestFields.base64Nodes, 0);

    // Dry-run and apply slim_tool_output.
    const preview = store.executions.compactOldNodes({
      olderThanDays: 1,
      mode: "slim_tool_output",
      dryRun: true,
    });
    assert.ok(preview.matchedNodes >= 2);
    assert.ok(preview.estimatedSavedBytes > 10_000);

    const applied = store.executions.compactOldNodes({
      olderThanDays: 1,
      mode: "slim_tool_output",
      dryRun: false,
    });
    assert.ok(applied.savedBytes > 10_000);
    const slimTool = store.executions.list(run.id).find((n) => n.id === "tool-1")!;
    assert.deepEqual(slimTool.request, { args: { query: "test" } });
    assert.equal((slimTool.output as { recordId?: string }).recordId, "res_123");
    assert.equal(slimTool.modelOutput, undefined);

    // Prune all old nodes while backfilling llm_usage_events telemetry columns.
    const pruned = store.executions.compactOldNodes({
      olderThanDays: 1,
      mode: "prune_all",
      dryRun: false,
    });
    assert.equal(pruned.affectedNodes, 3);
    assert.equal(store.executions.list(run.id).length, 0);

    const usageEvents = store.usage.list();
    assert.equal(usageEvents.length, 1);
    assert.equal(usageEvents[0]?.agentExecutionId, "agent-1");
    assert.equal(usageEvents[0]?.hasThinking, true);
    assert.equal(usageEvents[0]?.ttftIncludesThinking, true);
  });
});

test("ColdChatArchive losslessly compresses per-day chat shards, preserves foreign keys, and reads transparently", async () => {
  await withTempStore(({ dbPath, store }) => {
    const ev1 = event(1);
    ev1.payload.message.sentAt = "2026-12-01T08:00:00.000Z";
    ev1.payload.message.segments = [{ type: "text", text: "第一天的关键决定：保留全部原话" }];
    const m1 = store.archive.ingest("mock", ev1)!;

    const ev2 = event(2);
    ev2.payload.message.sentAt = "2026-12-02T09:00:00.000Z";
    ev2.payload.message.segments = [{ type: "text", text: "第二天的热消息内容" }];
    const m2 = store.archive.ingest("mock", ev2)!;

    // Attach run + memory_evidence referencing m1 to verify FK integrity.
    store.runs.create(m1);
    const userId = m1.userId!;
    const raw = new DatabaseSync(dbPath);
    try {
      raw
        .prepare(
          "INSERT INTO memory_items(id, conversation_key, subject, kind, slot) VALUES (?,?,?,?,?)",
        )
        .run("mem-fk-1", m1.conversationKey, userId, "preference", "keep");
      raw
        .prepare(
          "INSERT INTO memory_versions(item_id, revision, content, status, source, evidence_id, valid_from) VALUES (?,?,?,?,?,?,?)",
        )
        .run(
          "mem-fk-1",
          1,
          "keep full history",
          "active",
          "self",
          m1.id,
          ev1.payload.message.sentAt,
        );
      raw
        .prepare("INSERT INTO memory_evidence(item_id, revision, message_id) VALUES (?,?,?)")
        .run("mem-fk-1", 1, m1.id);
    } finally {
      raw.close();
    }

    const preview = store.coldChat.previewArchive("2026-12-02");
    assert.equal(preview.totalRows, 1);
    assert.equal(preview.days[0]?.dayKey, "2026-12-01");

    const archived = store.coldChat.archiveBefore("2026-12-02");
    assert.deepEqual(archived.archivedDays, ["2026-12-01"]);
    assert.equal(archived.archivedRows, 1);
    assert.ok(archived.compressedBytes > 0);

    // Hot row keeps PK & cold_ref stub; memory_evidence FK stays intact.
    const check = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const row = check.prepare("SELECT cold_ref, data FROM messages WHERE id = ?").get(m1.id) as {
        cold_ref: string;
        data: string;
      };
      assert.equal(row.cold_ref, `2026-12-01#${m1.id}`);
      assert.equal(JSON.parse(row.data).cold, true);
      assert.equal(check.prepare("SELECT count(*) AS n FROM memory_evidence").get()?.n, 1);
    } finally {
      check.close();
    }

    // Transparent reads return the exact full message from the cold shard.
    const readBack = store.archive.messageById(m1.conversationKey, m1.id)!;
    assert.deepEqual(readBack.message.segments, ev1.payload.message.segments);

    const queried = store.archive.queryMessages(m1.conversationKey, {
      limit: 10,
      date: "2026-12-01",
      query: "关键决定",
    });
    assert.equal(queried.length, 1);
    assert.equal(queried[0]?.id, m1.id);

    // Per-day filtered export with includeCold=true restores full message payload.
    const exported = store.data.exportDomainData(["chat"], {
      startDate: "2026-12-01",
      endDate: "2026-12-01",
      includeCold: true,
    });
    const expMsgs = exported.domains.chat!.messages!;
    assert.equal(expMsgs.length, 1);
    assert.equal(expMsgs[0]?.cold_ref, null);
    assert.match(String(expMsgs[0]?.data), /关键决定/);

    // Rehydrate back to hot storage works seamlessly.
    const rehydrated = store.coldChat.rehydrateDay("2026-12-01");
    assert.equal(rehydrated.restoredRows, 1);
    assert.equal(store.archive.messageById(m2.conversationKey, m2.id)?.id, m2.id);
  });
});

test("data overview, breakdown redaction, optimize route, and audit pruning work end-to-end", async () => {
  await withTempStore(async ({ store }) => {
    store.settings.set("configuration", { apiKey: "sk-super-secret-value" });
    store.settings.set("pricing.models_dev_cache_v1", { blob: "P".repeat(2000) });
    store.audit.recordRequest({
      method: "GET",
      path: "/api/v1/test",
      route: "/api/v1/test",
      statusCode: 200,
      durationMs: 12,
    });
    store.settings.audit("memory.organized", { messageId: "m1" });
    store.settings.audit("provider.updated", { id: "p1" });

    // Agent overview & breakdown never leak secrets.
    const rt = { store } as ControlRuntime;
    const overview = dataOverview(rt);
    assert.equal(overview.schemaVersion, store.migrationStatus.currentVersion);
    assert.ok(overview.domains.some((d) => d.domain === "audit"));
    assert.equal(JSON.stringify(overview).includes("sk-super-secret-value"), false);

    const settingsDrill = dataBreakdown(rt, { scope: "settings", limit: 10 });
    assert.equal(JSON.stringify(settingsDrill).includes("sk-super-secret-value"), false);
    assert.ok(
      "keys" in settingsDrill &&
        settingsDrill.keys.some(
          (k) => k.key === "pricing.models_dev_cache_v1" && k.category === "cache",
        ),
    );

    // /data/optimize route supports dry-run and apply.
    const handlers = new Map<string, (req: { body?: unknown }) => Promise<unknown>>();
    registerDataRoutes({
      app: {} as RouteContext["app"],
      route: (method, path, response, handler) => {
        handlers.set(`${method} ${path}`, async (req) =>
          response.parse(await handler(req as Parameters<typeof handler>[0])),
        );
      },
      id: () => "",
      cursor: () => undefined,
      paths: {},
      deps: { store } as RouteContext["deps"],
      enrichRuns: ((runs: unknown) => runs) as RouteContext["enrichRuns"],
    });

    const dry = dataOptimizeResultSchema.parse(
      await handlers.get("POST /data/optimize")!({
        body: { action: "prune_audit", olderThanDays: 0, dryRun: true },
      }),
    );
    assert.equal(dry.dryRun, true);
    assert.equal(dry.affectedRecords, 2); // memory.organized + api request (provider.updated preserved!)

    const applied = dataOptimizeResultSchema.parse(
      await handlers.get("POST /data/optimize")!({
        body: { action: "prune_audit", olderThanDays: 0, dryRun: false },
      }),
    );
    assert.equal(applied.affectedRecords, 2);
    const remaining = store.audit.auditEventsBreakdown();
    assert.deepEqual(remaining.map((r) => r.kind).sort(), [
      "data.optimize.audit",
      "provider.updated",
    ]);

    // Protected table clear must fail closed.
    assert.throws(() => store.data.clearTable("settings", { dryRun: false }));
    assert.throws(() => store.data.clearTable("messages", { dryRun: false }));

    // Individual reclaimable table clear works with dry-run and apply.
    const msg = store.archive.ingest("mock", event(1))!;
    assert.ok(msg);
    const clearDry = (await handlers.get("POST /data/tables/clear")!({
      body: { table: "events", dryRun: true, createBackup: false },
    })) as { dryRun: boolean; affectedRecords: number };
    assert.equal(clearDry.dryRun, true);
    assert.equal(clearDry.affectedRecords, 1);

    const clearApplied = (await handlers.get("POST /data/tables/clear")!({
      body: { table: "events", dryRun: false, createBackup: false },
    })) as { dryRun: boolean; affectedRecords: number };
    assert.equal(clearApplied.dryRun, false);
    assert.equal(clearApplied.affectedRecords, 1);
    assert.equal(
      store.data.status({ bypassCache: true }).domains.find((d) => d.domain === "chat")?.tables
        .events,
      0,
    );
  });
});
