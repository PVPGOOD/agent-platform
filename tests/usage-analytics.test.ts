import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { computeDecodeDurationMs } from "@agent-platform/api-contracts";
import { createApplication } from "../backends/server/src/app.js";
import {
  computeCallCost,
  ModelPricingCatalog,
  parseModelsDevPayload,
} from "../backends/server/src/pricing-catalog.js";
import { PlatformStore } from "@agent-platform/store";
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

    // Main call WITH API-reported cachedInput + TTFT
    instance.store.executions.save({
      id: "node-prod-main-1",
      runId: prodRun.id,
      parentId: null,
      kind: "llm",
      name: "deepseek-flash",
      agentId: "chat.main",
      providerId: "mock",
      modelId: "m1",
      remoteModelId: "deepseek-flash",
      state: "done",
      startedAt: nowIso,
      endedAt: nowIso,
      ttftMs: 220,
      durationMs: 1220,
      usage: { input: 1000, output: 200, cachedInput: 800 },
      simulated: false,
    });
    instance.store.usage.record({
      executionNodeId: "node-prod-main-1",
      runId: prodRun.id,
      conversationKey: prodMsg.conversationKey,
      connectorId: "qq-conn",
      platform: "qq-official",
      agentId: "chat.main",
      purpose: "synth",
      providerId: "mock",
      modelId: "m1",
      remoteModelId: "deepseek-flash",
      state: "done",
      simulated: false,
      startedAt: nowIso,
      ttftMs: 220,
      durationMs: 1220,
      input: 1000,
      output: 200,
      cachedInput: 800,
      estimated: false,
    });
    // Subagent call WITHOUT API-reported cachedInput (must NOT enter cache denominator!)
    instance.store.executions.save({
      id: "node-prod-sub-1",
      runId: prodRun.id,
      parentId: "node-prod-main-1",
      kind: "llm",
      name: "deepseek-flash",
      agentId: "research.agent",
      providerId: "mock",
      modelId: "m1",
      remoteModelId: "deepseek-flash",
      state: "done",
      startedAt: nowIso,
      endedAt: nowIso,
      ttftMs: 150,
      durationMs: 650,
      usage: { input: 500, output: 100 },
      simulated: false,
    });
    instance.store.usage.record({
      executionNodeId: "node-prod-sub-1",
      runId: prodRun.id,
      conversationKey: prodMsg.conversationKey,
      connectorId: "qq-conn",
      platform: "qq-official",
      agentId: "research.agent",
      purpose: "synth",
      providerId: "mock",
      modelId: "m1",
      remoteModelId: "deepseek-flash",
      state: "done",
      simulated: false,
      startedAt: nowIso,
      ttftMs: 150,
      durationMs: 650,
      input: 500,
      output: 100,
      estimated: false,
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
    instance.store.usage.record({
      executionNodeId: "node-mock-main-1",
      runId: mockRun.id,
      conversationKey: mockMsg.conversationKey,
      connectorId: "mock-builtin",
      platform: "mock",
      agentId: "chat.main",
      purpose: "synth",
      modelId: "m-mock",
      remoteModelId: "mock-model",
      state: "done",
      simulated: true,
      startedAt: nowIso,
      durationMs: 50,
      input: 300,
      output: 50,
      cachedInput: 150,
      estimated: true,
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

    // By Model (with provider name, TTFT and decode tok/s)
    const deepseekModel = all.byModel.find(
      (m: { remoteModelId: string; providerId: string }) =>
        m.remoteModelId === "deepseek-flash" && m.providerId === "mock",
    );
    assert.ok(deepseekModel);
    assert.equal(deepseekModel.providerName, "本地 Mock");
    assert.equal(deepseekModel.avgTtftMs, 185);
    assert.equal(deepseekModel.tokensPerSec, 200);

    // Enriched GET /runs includes connector, message excerpt, TTFT and tok/s
    const runsRes = await instance.app.inject({ method: "GET", url: "/api/v1/runs" });
    assert.equal(runsRes.statusCode, 200);
    const enrichedProdRun = runsRes.json().items.find((r: { id: string }) => r.id === prodRun.id);
    assert.equal(enrichedProdRun.connectorId, "qq-conn");
    assert.equal(enrichedProdRun.conversationName, "正式交流群");
    assert.equal(enrichedProdRun.senderName, "Alice");
    assert.equal(enrichedProdRun.messageExcerpt, "帮我调研一下");
    assert.equal(enrichedProdRun.ttftMs, 220);
    assert.equal(enrichedProdRun.tokensPerSec, 200);
    assert.equal(enrichedProdRun.providerName, "本地 Mock");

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
    // The execution timeline only resolves IDs within the run's own conversation.
    instance.store.runs.save({
      ...r1,
      state: "done",
      mergedInputs: [{ messageId: extMsg.id, kind: "append", at: nowIso }],
    });
    const timeline = await instance.app.inject({
      method: "GET",
      url: "/api/v1/runs/" + r1.id + "/execution",
    });
    assert.equal(timeline.statusCode, 200);
    assert.deepEqual(
      timeline.json().prompts.map((p: { id: string }) => p.id),
      [mockMsg.id],
    );
    for (const run of [r1, r2]) {
      instance.store.subagents.save(
        {
          sessionId: "session-" + run.id,
          runId: run.id,
          template: "coding",
          role: "member",
          rounds: [],
        },
        run.conversationKey,
        run.actorId,
      );
    }

    const batchConvRes = await instance.app.inject({
      method: "POST",
      url: "/api/v1/conversations/batch-delete",
      payload: { ids: [mockMsg.conversationKey, extMsg.conversationKey, "nonexistent"] },
    });
    assert.equal(batchConvRes.statusCode, 200);
    assert.equal(instance.store.subagents.managed(r1.id), false);
    assert.equal(instance.store.subagents.managed(r2.id), false);
    const batchConv = batchConvRes.json();
    assert.deepEqual(batchConv.deletedIds, [mockMsg.conversationKey, extMsg.conversationKey]);
    assert.deepEqual(batchConv.skippedIds, [{ id: "nonexistent", reason: "missing" }]);
    assert.equal(instance.store.archive.conversations().length, 0);
  } finally {
    await instance.app.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("legacy maintenance scans and cleans removed agent executions/regression calls and diagnostics endpoint exposes raw failed runs and recent conversations", async () => {
  const directory = await temporaryDirectory("legacy-and-diagnostics");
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
    const msg = instance.store.archive.ingest("qq-conn", {
      v: 1,
      kind: "event",
      seq: 1,
      ts: nowIso,
      payload: {
        type: "message.created",
        self: false,
        message: {
          messageId: "m-diag-1",
          conversation: {
            platform: "qq-official",
            kind: "group",
            conversationId: "grp-diag",
            name: "调试排查群",
          },
          sender: { platform: "qq-official", userId: "u1", nickname: "Bob" },
          segments: [{ type: "text", text: "帮我查一下最近提交" }],
          sentAt: nowIso,
        },
      },
    })!;
    const run = instance.store.runs.create(msg);
    instance.store.runs.save({
      ...run,
      state: "failed",
      error: "上游工具调用超时",
    });
    // Seed a legacy agent execution node (research.dig) and a failed tool node with raw request/output
    instance.store.executions.save({
      id: "legacy-dig-node",
      runId: run.id,
      parentId: null,
      kind: "llm",
      name: "deepseek-flash",
      agentId: "research.dig",
      remoteModelId: "deepseek-flash",
      state: "done",
      startedAt: nowIso,
      endedAt: nowIso,
      durationMs: 500,
      usage: { input: 200, output: 50 },
      simulated: false,
    });
    instance.store.usage.record({
      executionNodeId: "legacy-dig-node",
      runId: run.id,
      conversationKey: msg.conversationKey,
      connectorId: "qq-conn",
      platform: "qq-official",
      agentId: "research.dig",
      purpose: "synth",
      remoteModelId: "deepseek-flash",
      state: "done",
      simulated: false,
      startedAt: nowIso,
      durationMs: 500,
      input: 200,
      output: 50,
      estimated: false,
    });
    instance.store.executions.save({
      id: "failed-tool-node",
      runId: run.id,
      parentId: null,
      kind: "tool",
      name: "github_get_commit",
      agentId: "research.agent",
      state: "failed",
      startedAt: nowIso,
      endedAt: nowIso,
      durationMs: 320,
      request: { owner: "demo", repo: "app", sha: "nonexistent" },
      output: { status: 422 },
      error: "HTTP 422",
    });
    // Orphan contract version key + legacy regression report
    instance.store.settings.set("prompt.contractVersion:deleted-conv", "oldhash");
    const regDir = join(directory, "regression");
    await mkdir(regDir, { recursive: true });
    await writeFile(
      join(regDir, "legacy-reg.json"),
      JSON.stringify({
        version: 1,
        createdAt: nowIso,
        results: [
          {
            id: "s1",
            passed: true,
            metrics: {
              modelCalls: [
                {
                  agentId: "research.dig",
                  remoteModelId: "deepseek-flash",
                  usage: { input: 100, output: 20 },
                },
              ],
            },
          },
        ],
      }),
    );

    // 1. Diagnostics API returns failed runs + raw tool request/output + recent conversations
    const diagRes = await instance.app.inject({
      method: "GET",
      url: "/api/v1/diagnostics/recent?connectorId=qq-conn",
    });
    assert.equal(diagRes.statusCode, 200);
    const diag = diagRes.json();
    assert.equal(diag.failedRuns.length, 1);
    assert.equal(diag.failedRuns[0].run.id, run.id);
    assert.equal(diag.failedRuns[0].failedNodes.length, 1);
    assert.deepEqual(diag.failedRuns[0].failedNodes[0].request, {
      owner: "demo",
      repo: "app",
      sha: "nonexistent",
    });
    assert.equal(diag.recentConversations.length, 1);
    assert.equal(diag.recentConversations[0].name, "调试排查群");
    assert.equal(diag.recentConversations[0].messages[0].text, "帮我查一下最近提交");

    // includeRaw=0 strips request/output payloads
    const compactDiag = (
      await instance.app.inject({
        method: "GET",
        url: "/api/v1/diagnostics/recent?includeRaw=0",
      })
    ).json();
    assert.equal(compactDiag.failedRuns[0].failedNodes[0].request, undefined);

    // 2. Legacy scan detects research.dig in SQLite, regression report, and orphan contract version
    const scan = (
      await instance.app.inject({ method: "GET", url: "/api/v1/maintenance/legacy" })
    ).json();
    assert.ok(
      scan.items.some((item: { id: string }) => item.id === "agent_executions:research.dig"),
    );
    assert.ok(
      scan.items.some((item: { id: string }) => item.id === "regression_agents:research.dig"),
    );
    assert.ok(scan.items.some((item: { id: string }) => item.id === "contract_versions:orphans"));

    // Usage summary flags research.dig as isLegacy=true
    const beforeUsage = (
      await instance.app.inject({ method: "GET", url: "/api/v1/usage/summary" })
    ).json();
    assert.equal(
      beforeUsage.byAgent.find((a: { agentId: string }) => a.agentId === "research.dig")?.isLegacy,
      true,
    );

    // 3. One-click cleanup removes all legacy data cleanly
    const cleanRes = await instance.app.inject({
      method: "POST",
      url: "/api/v1/maintenance/legacy/cleanup",
      payload: {},
    });
    assert.equal(cleanRes.statusCode, 200);
    const cleaned = cleanRes.json();
    assert.ok(cleaned.cleanedCount >= 3);
    assert.equal(cleaned.remaining.items.length, 0);

    // research.dig is gone from Usage summary
    const afterUsage = (
      await instance.app.inject({ method: "GET", url: "/api/v1/usage/summary" })
    ).json();
    assert.equal(
      afterUsage.byAgent.find((a: { agentId: string }) => a.agentId === "research.dig"),
      undefined,
    );
  } finally {
    await instance.app.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("computeDecodeDurationMs prevents inflated tok/s on legacy thinking and buffered tail bursts", () => {
  // Legacy thinking node: ttftMs was stamped AFTER 21s of thinking, leaving only 589ms.
  // Must fall back to full durationMs (22854ms -> ~303 tok/s) instead of 589ms (~11760 tok/s).
  assert.equal(
    computeDecodeDurationMs(22_854, 22_265, 6927, {
      hasThinking: true,
      ttftIncludesThinking: false,
    }),
    22_854,
  );

  // New thinking node: first_token fired at the start of thinking_delta (prefill=1200ms).
  // Must use exact decode window durationMs - ttftMs (21654ms).
  assert.equal(
    computeDecodeDurationMs(22_854, 1_200, 6927, {
      hasThinking: true,
      ttftIncludesThinking: true,
    }),
    21_654,
  );

  // Buffered gateway burst: 282 tokens flushed in 116ms at end of a 2557ms call.
  assert.equal(
    computeDecodeDurationMs(2_557, 2_441, 282, {
      hasThinking: false,
      ttftIncludesThinking: true,
    }),
    2_557,
  );

  // Normal streaming non-thinking call: exact decode window durationMs - ttftMs.
  assert.equal(
    computeDecodeDurationMs(4_000, 1_000, 300, {
      hasThinking: false,
      ttftIncludesThinking: true,
    }),
    3_000,
  );
});

test("outbound LLM usage ledger captures system.memory/router/health and supports individual & full deletion without touching history", async () => {
  const directory = await temporaryDirectory("usage-ledger-delete");
  const config = {
    host: "127.0.0.1",
    port: 3100,
    connectorUrl: "ws://127.0.0.1:1/ws",
    connectorToken: "",
    databasePath: join(directory, "platform.sqlite"),
    keyPath: join(directory, "master.key"),
    apiToken: "",
  };
  let instance = await createApplication(config);
  try {
    const nowIso = new Date().toISOString();
    const msg = instance.store.archive.ingest("qq-conn", {
      v: 1,
      kind: "event",
      seq: 1,
      ts: nowIso,
      payload: {
        type: "message.created",
        self: false,
        message: {
          messageId: "m-ledger-1",
          conversation: {
            platform: "qq-official",
            kind: "group",
            conversationId: "grp-ledger",
            name: "记忆统计群",
          },
          sender: { platform: "qq-official", userId: "u1", nickname: "Alice" },
          segments: [{ type: "text", text: "我平时喝手冲浅烘咖啡" }],
          sentAt: nowIso,
        },
      },
    })!;
    const run = instance.store.runs.create(msg);
    instance.store.executions.save({
      id: "exec-main-1",
      runId: run.id,
      parentId: null,
      kind: "llm",
      name: "chat-model",
      agentId: "chat.main",
      providerId: "p-main",
      modelId: "m-main",
      remoteModelId: "chat-model",
      state: "done",
      startedAt: nowIso,
      endedAt: nowIso,
      durationMs: 400,
      usage: { input: 600, output: 120 },
      simulated: false,
    });
    // Record main + background memory organizer + midrun router + system health probe
    instance.store.usage.record({
      executionNodeId: "exec-main-1",
      runId: run.id,
      conversationKey: msg.conversationKey,
      connectorId: "qq-conn",
      platform: "qq-official",
      agentId: "chat.main",
      purpose: "synth",
      providerId: "p-main",
      modelId: "m-main",
      remoteModelId: "chat-model",
      state: "done",
      simulated: false,
      startedAt: nowIso,
      durationMs: 400,
      input: 600,
      output: 120,
      estimated: false,
    });
    instance.store.usage.record({
      conversationKey: msg.conversationKey,
      connectorId: "qq-conn",
      platform: "qq-official",
      agentId: "system.memory",
      purpose: "memory",
      source: "memory.organize",
      providerId: "p-mem",
      modelId: "m-mem",
      remoteModelId: "memory-small",
      state: "done",
      simulated: false,
      startedAt: nowIso,
      ttftMs: 90,
      durationMs: 390,
      input: 900,
      output: 150,
      cachedInput: 450,
      estimated: false,
    });
    instance.store.usage.record({
      conversationKey: msg.conversationKey,
      connectorId: "qq-conn",
      platform: "qq-official",
      agentId: "system.router",
      purpose: "scene",
      source: "midrun.followup",
      providerId: "p-mem",
      modelId: "m-mem",
      remoteModelId: "memory-small",
      state: "done",
      simulated: false,
      startedAt: nowIso,
      durationMs: 120,
      input: 200,
      output: 30,
      estimated: false,
    });
    instance.store.usage.record({
      platform: "system",
      agentId: "system.health",
      purpose: "health",
      source: "provider.test",
      providerId: "p-main",
      modelId: "m-main",
      remoteModelId: "chat-model",
      state: "done",
      simulated: false,
      startedAt: nowIso,
      durationMs: 180,
      input: 40,
      output: 10,
      estimated: false,
    });

    const regDir = join(directory, "regression");
    await mkdir(regDir, { recursive: true });
    await writeFile(
      join(regDir, "r1.json"),
      JSON.stringify({
        version: 1,
        createdAt: nowIso,
        results: [
          {
            id: "mem-reg",
            passed: true,
            outboundModelCalls: [
              {
                agentId: "system.memory",
                providerId: "p-mem",
                remoteModelId: "memory-small",
                simulated: false,
                usage: { input: 500, output: 100 },
              },
            ],
            metrics: { modelCalls: [] },
          },
        ],
      }),
    );

    const summary = (
      await instance.app.inject({ method: "GET", url: "/api/v1/usage/summary" })
    ).json();
    // Runtime production: 720 + 1050 + 230 + 50 = 2050; Regression: 600; Overall: 2650
    assert.equal(summary.production.totalTokens, 2050);
    assert.equal(summary.regression.totalTokens, 600);
    assert.equal(summary.overall.totalTokens, 2650);
    const memAgent = summary.byAgent.find(
      (a: { agentId: string }) => a.agentId === "system.memory",
    );
    assert.ok(memAgent);
    assert.equal(memAgent.isLegacy, false);
    assert.equal(memAgent.productionTokens, 1050);
    assert.equal(memAgent.testTokens, 600);
    assert.equal(
      summary.byAgent.find((a: { agentId: string }) => a.agentId === "system.router")?.isLegacy,
      false,
    );
    assert.equal(
      summary.byAgent.find((a: { agentId: string }) => a.agentId === "system.health")?.isLegacy,
      false,
    );

    // 1. Delete single regression report
    const delReg = await instance.app.inject({
      method: "POST",
      url: "/api/v1/usage/delete",
      payload: { scope: "regression", fileName: "r1.json" },
    });
    assert.equal(delReg.statusCode, 200);
    assert.deepEqual(delReg.json(), { deletedEvents: 0, deletedReports: 1 });

    // 2. Delete single Agent (system.router)
    const delAgent = await instance.app.inject({
      method: "POST",
      url: "/api/v1/usage/delete",
      payload: { scope: "agent", agentId: "system.router" },
    });
    assert.equal(delAgent.statusCode, 200);
    assert.deepEqual(delAgent.json(), { deletedEvents: 1, deletedReports: 0 });

    // 3. Delete single Model (p-mem / memory-small)
    const delModel = await instance.app.inject({
      method: "POST",
      url: "/api/v1/usage/delete",
      payload: { scope: "model", providerId: "p-mem", remoteModelId: "memory-small" },
    });
    assert.equal(delModel.statusCode, 200);
    assert.deepEqual(delModel.json(), { deletedEvents: 1, deletedReports: 0 });

    // 4. Delete single Conversation
    const delConv = await instance.app.inject({
      method: "POST",
      url: "/api/v1/usage/delete",
      payload: { scope: "conversation", conversationId: msg.conversationKey },
    });
    assert.equal(delConv.statusCode, 200);
    assert.deepEqual(delConv.json(), { deletedEvents: 1, deletedReports: 0 });

    // 5. Delete ALL remaining (system.health)
    const delAll = await instance.app.inject({
      method: "POST",
      url: "/api/v1/usage/delete",
      payload: { scope: "all", range: "all" },
    });
    assert.equal(delAll.statusCode, 200);
    assert.deepEqual(delAll.json(), { deletedEvents: 1, deletedReports: 0 });

    const afterClear = (
      await instance.app.inject({ method: "GET", url: "/api/v1/usage/summary" })
    ).json();
    assert.equal(afterClear.overall.callCount, 0);
    // Underlying messages and execution nodes MUST remain untouched!
    assert.equal(instance.store.archive.messages(msg.conversationKey).length, 1);
    assert.equal(instance.store.executions.list(run.id).length, 1);

    // 6. Restarting the app must NOT re-import deleted historical execution_nodes
    await instance.app.close();
    instance = await createApplication(config);
    const afterRestart = (
      await instance.app.inject({ method: "GET", url: "/api/v1/usage/summary" })
    ).json();
    assert.equal(afterRestart.overall.callCount, 0);
  } finally {
    await instance.app.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("model pricing catalog parses models.dev payload, falls back to DeepSeek rates, and computes cost & cache savings", async () => {
  const parsed = parseModelsDevPayload({
    reseller: {
      models: {
        "deepseek-flash": { cost: { input: 9.99, output: 19.99, cache_read: 5 } },
      },
    },
    deepseek: {
      models: {
        "deepseek-flash": { cost: { input: 0.15, output: 0.6, cache_read: 0.003 } },
        "deepseek-v4-pro": { cost: { input: 0.66, output: 1.98, cache_read: 0.022 } },
      },
    },
  });
  // Canonical provider (deepseek) must win over reseller
  assert.deepEqual(parsed["deepseek-flash"], { i: 0.15, c: 0.003, o: 0.6 });
  assert.deepEqual(parsed["deepseek-v4-pro"], { i: 0.66, c: 0.022, o: 1.98 });

  const store = new PlatformStore(":memory:");
  try {
    // Built-in DeepSeek fallback works completely offline + normalizes aliases
    const offline = new ModelPricingCatalog(store);
    const flashRate = offline.lookup("deepseek/deepseek-v4.1-flash-thinking");
    assert.ok(flashRate);
    assert.equal(flashRate.source, "builtin");
    assert.equal(flashRate.inputPerMillion, 0.15);
    assert.equal(flashRate.cacheReadPerMillion, 0.003);
    assert.equal(flashRate.outputPerMillion, 0.6);
    assert.equal(offline.lookup("deepseek-flash", true), null);

    // Exact cost & cache savings math:
    // 100k input (80k cached, 20k uncached), 10k output on deepseek-flash
    // cost = (20k * 0.15 + 80k * 0.003 + 10k * 0.60) / 1M = (3000 + 240 + 6000)/1M = 0.00924
    // saved = 80k * (0.15 - 0.003) / 1M = 0.01176
    const calc = computeCallCost(flashRate, 100_000, 10_000, 80_000);
    assert.ok(calc);
    assert.ok(Math.abs(calc.costUsd - 0.00924) < 1e-9);
    assert.ok(Math.abs(calc.cacheSavedUsd - 0.01176) < 1e-9);

    // Refresh from mocked models.dev persists into SQLite settings and survives reload
    const mockedFetch = (async () =>
      new Response(
        JSON.stringify({
          openai: {
            models: {
              "gpt-5-mini": { cost: { input: 0.25, output: 2.0, cache_read: 0.025 } },
            },
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      )) as typeof fetch;
    const synced = new ModelPricingCatalog(store, mockedFetch);
    assert.equal(await synced.refresh(true), true);
    assert.equal(synced.meta().source, "models.dev");

    const reloaded = new ModelPricingCatalog(store);
    const gpt5Mini = reloaded.lookup("gpt-5-mini");
    assert.ok(gpt5Mini);
    assert.equal(gpt5Mini.source, "models.dev");
    assert.equal(gpt5Mini.inputPerMillion, 0.25);
    assert.equal(gpt5Mini.cacheReadPerMillion, 0.025);
  } finally {
    store.close();
  }
});
