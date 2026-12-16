import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createApplication } from "../backends/server/src/app.js";
import { temporaryDirectory } from "./helpers.js";

test("usage summary separates production, mock, regression, agent and conversation totals with API-only cache rates", async () => {
  const directory = await temporaryDirectory("usage-analytics");
  const config = {
    host: "127.0.0.1",
    port: 3100,
    connectorUrl: "ws://127.0.0.1:1/ws",
    connectorToken: "",
    databasePath: join(directory, "platform.sqlite"),
    keyPath: join(directory, "master.key"),
    apiToken: "",
  };
  const instance = await createApplication(config);
  try {
    // 1. Empty state must not fabricate numbers
    const emptyRes = await instance.app.inject({ method: "GET", url: "/api/v1/usage/summary" });
    assert.equal(emptyRes.statusCode, 200);
    const empty = emptyRes.json();
    assert.equal(empty.overall.callCount, 0);
    assert.equal(empty.overall.totalTokens, null);
    assert.equal(empty.overall.cachedInputTokens, null);
    assert.equal(empty.overall.cacheReportedInputTokens, null);

    const nowIso = new Date().toISOString();
    const oldIso = new Date(Date.now() - 10 * 24 * 3_600_000).toISOString();

    // 2. Seed a production conversation (qq-official) with main + research.agent + in-flight main call
    const prodMsg = instance.store.archive.ingest("qq-conn", {
      v: 1,
      kind: "event",
      seq: 1,
      ts: nowIso,
      payload: {
        type: "message.created",
        self: false,
        message: {
          messageId: "m-prod-1",
          conversation: {
            platform: "qq-official",
            kind: "group",
            conversationId: "grp-1",
            name: "正式交流群",
          },
          sender: { platform: "qq-official", userId: "u1", nickname: "Alice" },
          segments: [{ type: "text", text: "帮我调研一下" }],
          sentAt: nowIso,
        },
      },
    })!;
    const prodRun = instance.store.runs.create(prodMsg);

    // Main call WITH API-reported cachedInput
    instance.store.executions.save({
      id: "node-prod-main-1",
      runId: prodRun.id,
      parentId: null,
      kind: "llm",
      name: "deepseek-flash",
      agentId: "chat.main",
      modelId: "m1",
      remoteModelId: "deepseek-flash",
      state: "done",
      startedAt: nowIso,
      endedAt: nowIso,
      durationMs: 420,
      usage: { input: 1000, output: 200, cachedInput: 800 },
      simulated: false,
    });
    // Subagent call WITHOUT API-reported cachedInput (must NOT enter cache denominator!)
    instance.store.executions.save({
      id: "node-prod-sub-1",
      runId: prodRun.id,
      parentId: "node-prod-main-1",
      kind: "llm",
      name: "deepseek-flash",
      agentId: "research.agent",
      modelId: "m1",
      remoteModelId: "deepseek-flash",
      state: "done",
      startedAt: nowIso,
      endedAt: nowIso,
      durationMs: 650,
      usage: { input: 500, output: 100 },
      simulated: false,
    });
    // In-flight main call with no usage yet (must NOT blank out contextTokens!)
    instance.store.executions.save({
      id: "node-prod-main-inflight",
      runId: prodRun.id,
      parentId: null,
      kind: "llm",
      name: "deepseek-flash",
      agentId: "chat.main",
      modelId: "m1",
      remoteModelId: "deepseek-flash",
      state: "running",
      startedAt: new Date(Date.now() + 1000).toISOString(),
      simulated: false,
    });

    // 3. Seed a mock conversation
    const mockMsg = instance.store.archive.ingest("mock-builtin", {
      v: 1,
      kind: "event",
      seq: 1,
      ts: nowIso,
      payload: {
        type: "message.created",
        self: false,
        message: {
          messageId: "m-mock-1",
          conversation: {
            platform: "mock",
            kind: "group",
            conversationId: "mock-g1",
            name: "调试会话",
          },
          sender: { platform: "mock", userId: "u2", nickname: "Tester" },
          segments: [{ type: "text", text: "测试" }],
          sentAt: nowIso,
        },
      },
    })!;
    const mockRun = instance.store.runs.create(mockMsg);
    instance.store.executions.save({
      id: "node-mock-main-1",
      runId: mockRun.id,
      parentId: null,
      kind: "llm",
      name: "mock-model",
      agentId: "chat.main",
      modelId: "m-mock",
      remoteModelId: "mock-model",
      state: "done",
      startedAt: nowIso,
      endedAt: nowIso,
      durationMs: 50,
      usage: { input: 300, output: 50, cachedInput: 150, estimated: true },
      simulated: true,
    });

    // 4. Write two regression reports (one recent, one 10 days old)
    const regDir = join(directory, "regression");
    await mkdir(regDir, { recursive: true });
    await writeFile(
      join(regDir, "recent.json"),
      JSON.stringify({
        version: 1,
        createdAt: nowIso,
        binding: { remoteModelId: "deepseek-flash" },
        results: [
          {
            id: "scenario-1",
            passed: true,
            metrics: {
              modelCalls: [
                {
                  agentId: "chat.main",
                  remoteModelId: "deepseek-flash",
                  simulated: false,
                  usage: { input: 2000, output: 400, cachedInput: 1500 },
                },
                {
                  agentId: "research.agent",
                  remoteModelId: "deepseek-flash",
                  simulated: false,
                  usage: { input: 1000, output: 200, cachedInput: 500 },
                },
              ],
            },
          },
        ],
      }),
    );
    await writeFile(
      join(regDir, "old.json"),
      JSON.stringify({
        version: 1,
        createdAt: oldIso,
        binding: { remoteModelId: "deepseek-flash" },
        results: [
          {
            id: "scenario-old",
            passed: false,
            metrics: {
              modelCalls: [
                {
                  agentId: "chat.main",
                  remoteModelId: "deepseek-flash",
                  simulated: false,
                  usage: { input: 4000, output: 1000, cachedInput: 2000 },
                },
              ],
            },
          },
        ],
      }),
    );

    // 5. Verify conversationUsage stays solid despite in-flight LLM node and includes main/subagent split
    const convRes = await instance.app.inject({
      method: "GET",
      url: `/api/v1/conversations/${encodeURIComponent(prodMsg.conversationKey)}/usage`,
    });
    assert.equal(convRes.statusCode, 200);
    const convUsage = convRes.json();
    assert.equal(convUsage.contextTokens, 1000);
    assert.equal(convUsage.mainInputTokens, 1000);
    assert.equal(convUsage.mainOutputTokens, 200);
    assert.equal(convUsage.subagentInputTokens, 500);
    assert.equal(convUsage.subagentOutputTokens, 100);
    assert.equal(convUsage.subagentCallCount, 1);
    assert.equal(convUsage.cachedInputTokens, 800);
    assert.equal(convUsage.cacheReportedInputTokens, 1000);
    assert.equal(convUsage.missingCacheCalls, 1); // only completed subagent without cachedInput (in-flight excluded!)

    // 6. Verify /api/v1/usage/summary (all)
    const allRes = await instance.app.inject({ method: "GET", url: "/api/v1/usage/summary" });
    assert.equal(allRes.statusCode, 200);
    const all = allRes.json();
    // Production: (1000+200) + (500+100) = 1800, cache 800/1000
    assert.equal(all.production.totalTokens, 1800);
    assert.equal(all.production.cachedInputTokens, 800);
    assert.equal(all.production.cacheReportedInputTokens, 1000);
    // Mock: 350, cache 150/300
    assert.equal(all.mockConversations.totalTokens, 350);
    assert.equal(all.mockConversations.cachedInputTokens, 150);
    // Regression: recent (2400 + 1200 = 3600) + old (5000) = 8600
    assert.equal(all.regression.reportCount, 2);
    assert.equal(all.regression.scenarioCount, 2);
    assert.equal(all.regression.passedCount, 1);
    assert.equal(all.regression.totalTokens, 8600);
    assert.equal(all.regression.cachedInputTokens, 4000);
    assert.equal(all.regression.cacheReportedInputTokens, 7000);
    // Overall: 1800 + 350 + 8600 = 10750
    assert.equal(all.overall.totalTokens, 10750);

    // By Agent
    const mainAgent = all.byAgent.find((a: { agentId: string }) => a.agentId === "chat.main");
    const researchAgent = all.byAgent.find(
      (a: { agentId: string }) => a.agentId === "research.agent",
    );
    assert.equal(mainAgent.productionTokens, 1200);
    assert.equal(mainAgent.testTokens, 350 + 2400 + 5000);
    assert.equal(researchAgent.isSubagent, true);
    assert.equal(researchAgent.productionTokens, 600);
    assert.equal(researchAgent.testTokens, 1200);

    // By Conversation
    const prodConv = all.byConversation.find(
      (c: { id: string }) => c.id === prodMsg.conversationKey,
    );
    assert.equal(prodConv.isTest, false);
    assert.equal(prodConv.mainTokens, 1200);
    assert.equal(prodConv.subagentTokens, 600);

    // 7. Verify range=24h excludes the 10-day-old regression report
    const dayRes = await instance.app.inject({
      method: "GET",
      url: "/api/v1/usage/summary?range=24h",
    });
    assert.equal(dayRes.statusCode, 200);
    const day = dayRes.json();
    assert.equal(day.regression.reportCount, 1);
    assert.equal(day.regression.totalTokens, 3600);
  } finally {
    await instance.app.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("batch conversation deletion (mock + external) and batch/scope memory deletion work cleanly", async () => {
  const directory = await temporaryDirectory("batch-delete");
  const config = {
    host: "127.0.0.1",
    port: 3100,
    connectorUrl: "ws://127.0.0.1:1/ws",
    connectorToken: "",
    databasePath: join(directory, "platform.sqlite"),
    keyPath: join(directory, "master.key"),
    apiToken: "",
  };
  const instance = await createApplication(config);
  try {
    const nowIso = new Date().toISOString();
    const recordMsg = (connectorId: string, platform: string, convId: string, msgId: string) =>
      instance.store.archive.ingest(connectorId, {
        v: 1,
        kind: "event",
        seq: 1,
        ts: nowIso,
        payload: {
          type: "message.created",
          self: false,
          message: {
            messageId: msgId,
            conversation: { platform, kind: "group", conversationId: convId, name: convId },
            sender: { platform, userId: "u1", nickname: "Alice" },
            segments: [{ type: "text", text: "hello" }],
            sentAt: nowIso,
          },
        },
      })!;

    const mockMsg = recordMsg("mock-builtin", "mock", "mock-room", "m1");
    const extMsg = recordMsg("shirobot-qq", "qq-official", "qq-room", "m2");
    // Mark replay archived so neither is treated as busy pending inbound
    instance.store.archive.deferUnprocessed();

    // Seed 3 group memories in extMsg conversation
    const mA = instance.store.memory.create(
      extMsg.conversationKey,
      { subject: "group", kind: "background", slot: "背景A" },
      "内容A",
    );
    const mB = instance.store.memory.create(
      extMsg.conversationKey,
      { subject: "group", kind: "decision", slot: "决定B" },
      "内容B",
    );
    const mC = instance.store.memory.create(
      extMsg.conversationKey,
      { subject: "group", kind: "consensus", slot: "共识C" },
      "内容C",
    );
    assert.ok(typeof mA === "object" && typeof mB === "object" && typeof mC === "object");

    // 1. Batch delete 2 of 3 memories
    const batchMemRes = await instance.app.inject({
      method: "POST",
      url: `/api/v1/conversations/${encodeURIComponent(extMsg.conversationKey)}/memory/batch-delete`,
      payload: { ids: [mA.id, mB.id] },
    });
    assert.equal(batchMemRes.statusCode, 200);
    assert.deepEqual(batchMemRes.json(), { deletedCount: 2 });
    assert.equal(instance.store.memory.list(extMsg.conversationKey).length, 1);

    // 2. Clear remaining conversation-scope memories
    const clearMemRes = await instance.app.inject({
      method: "DELETE",
      url: `/api/v1/conversations/${encodeURIComponent(extMsg.conversationKey)}/memory`,
    });
    assert.equal(clearMemRes.statusCode, 200);
    assert.deepEqual(clearMemRes.json(), { deletedCount: 1 });
    assert.equal(instance.store.memory.list(extMsg.conversationKey).length, 0);

    // 3. Batch delete both mock + external conversations + 1 nonexistent
    // Mark mockMsg & extMsg as having finished runs so they aren't considered pending inbound
    const r1 = instance.store.runs.create(mockMsg);
    instance.store.runs.save({ ...r1, state: "done" });
    const r2 = instance.store.runs.create(extMsg);
    instance.store.runs.save({ ...r2, state: "done" });

    const batchConvRes = await instance.app.inject({
      method: "POST",
      url: "/api/v1/conversations/batch-delete",
      payload: { ids: [mockMsg.conversationKey, extMsg.conversationKey, "nonexistent"] },
    });
    assert.equal(batchConvRes.statusCode, 200);
    const batchConv = batchConvRes.json();
    assert.deepEqual(batchConv.deletedIds, [mockMsg.conversationKey, extMsg.conversationKey]);
    assert.deepEqual(batchConv.skippedIds, [{ id: "nonexistent", reason: "missing" }]);
    assert.equal(instance.store.archive.conversations().length, 0);
  } finally {
    await instance.app.close();
    await rm(directory, { recursive: true, force: true });
  }
});
