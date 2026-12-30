import test from "node:test";
import assert from "node:assert/strict";
import { AgentPlatform, agentToolCatalog } from "@agent-platform/core";
import { defaultModelConfiguration, ModelRouter, type ModelProvider } from "@agent-platform/models";
import { PlatformStore } from "@agent-platform/store";
import type { ToolCatalogEntry } from "@agent-platform/tools";
import { event, waitFor } from "./helpers.js";
import { scoreAgenticBenchRun } from "./regression/scenarios/agentic-bench.js";

function makeDeferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

function makeFakeReadTool(
  name: string,
  handler: (args: Record<string, unknown>, signal: AbortSignal) => Promise<unknown>,
): ToolCatalogEntry {
  const inputSchema = { type: "object", properties: { q: { type: "string" } } };
  return {
    assigned: true,
    contract: {
      name,
      description: `Read tool ${name}`,
      requiredRole: "member",
      risk: "read",
      sideEffects: false,
      idempotent: true,
      scope: "conversation",
      timeoutMs: 15_000,
      category: "research",
    },
    inputSchema,
    bind() {
      return {
        contract: this.contract,
        inputSchema,
        parseInput: (input) => input,
        handler: (input, ctx) => handler((input ?? {}) as Record<string, unknown>, ctx.signal),
      };
    },
  };
}

test("async subagent_spawn releases main turn immediately, injects volatileTail snapshot, supports steer/list/inspect, and delivers completion", async () => {
  const store = new PlatformStore(":memory:");
  const gate = makeDeferred();
  const delivered: string[] = [];
  let steeredContent = "";
  let turn2VolatileTail = "";
  let workerId = "";
  let toolStarted = false;

  const slowTool = makeFakeReadTool("probe_source", async (args, signal) => {
    toolStarted = true;
    await Promise.race([
      gate.promise,
      new Promise<void>((r) => signal.addEventListener("abort", () => r(), { once: true })),
    ]);
    signal.throwIfAborted();
    return { result: `probed:${String(args.q ?? "")}` };
  });

  const provider: ModelProvider = {
    id: "mock",
    simulated: true,
    health: async () => ({ ok: true }),
    async *stream(req) {
      const toolMsgs = req.messages?.filter((m) => m.role === "tool") ?? [];
      if (req.purpose === "guard") {
        yield { type: "text_delta", text: '{"allow":true}' };
      } else if (req.purpose === "scene") {
        yield { type: "text_delta", text: "{}" };
      } else if (req.purpose === "extract") {
        // Check if mid-run user steer arrived (delivered with system role).
        const steerMsg = req.messages?.find(
          (m) => m.role === "system" && m.content.includes("原提问人补充"),
        );
        if (steerMsg) steeredContent = steerMsg.content;
        if (toolMsgs.length === 0) {
          yield {
            type: "tool_call",
            call: {
              id: "t1",
              name: "tool_call",
              args: { tool: "research.probe_source", args: { q: "initial" } },
            },
          };
        } else {
          yield {
            type: "text_delta",
            text: steeredContent ? "ASYNC_DONE_WITH_STEER: pivoted cleanly" : "ASYNC_DONE_NO_STEER",
          };
        }
      } else if (req.input.startsWith("[subagent_event:complete]")) {
        yield { type: "text_delta", text: "最终汇报：已完成并采纳你的纠偏方向。" };
      } else if (req.input.includes("后台帮我查一下")) {
        if (toolMsgs.length === 0) {
          yield {
            type: "tool_call",
            call: {
              id: "sp1",
              name: "subagent_spawn",
              args: {
                tier: "fast",
                mode: "async",
                task: "后台采集关键证据",
                toolGroups: ["research"],
              },
            },
          };
        } else {
          const res = JSON.parse(toolMsgs[0]!.content) as {
            status: string;
            workers: { workerId: string }[];
          };
          assert.equal(res.status, "accepted");
          workerId = res.workers[0]!.workerId;
          yield { type: "text_delta", text: "已派后台异步采集，你可以继续聊其他事。" };
        }
      } else if (req.input.includes("改一下方向")) {
        turn2VolatileTail = req.cache?.volatileTail ?? "";
        if (toolMsgs.length === 0) {
          yield {
            type: "tool_call",
            call: {
              id: "ctl-steer",
              name: "subagent_control",
              args: { action: "steer", message: "重点核对安全边界" },
            },
          };
        } else {
          const res = JSON.parse(toolMsgs[0]!.content) as { status: string; workerId: string };
          assert.equal(res.status, "steered");
          assert.equal(res.workerId, workerId);
          yield { type: "text_delta", text: "已把新方向注入后台任务。" };
        }
      } else {
        yield { type: "text_delta", text: "收到" };
      }
      yield { type: "end", reason: "stop" };
    },
  };

  const platform = new AgentPlatform(
    store,
    () => new ModelRouter(new Map([["mock", provider]]), defaultModelConfiguration),
    {
      ready: () => true,
      async send(_connectorId, action) {
        const text = action.payload.segments
          .filter((s) => s.type === "text")
          .map((s) => s.text)
          .join("");
        delivered.push(text);
        return { messageId: `m-${delivered.length}` };
      },
    },
    "bot",
    undefined,
    (id) => [...agentToolCatalog(id), ...(id === "worker.fast" ? [slowTool] : [])],
  );

  try {
    // Turn 1: spawns async worker and returns immediately BEFORE slowTool resolves.
    platform.receive("mock", event(1, "后台帮我查一下目标仓库"));
    await platform.idle();
    await waitFor(() => toolStarted);
    assert.ok(workerId.length > 8);
    assert.equal(delivered.at(-1), "已派后台异步采集，你可以继续聊其他事。");
    assert.equal(store.subagents.getTask(workerId)?.status, "running");

    // Turn 2: main agent sees active worker in volatileTail (never mutating prefix) and steers it.
    platform.receive("mock", event(2, "改一下方向，重点核对安全边界"));
    await platform.idle();
    assert.match(turn2VolatileTail, /后台子任务快照/);
    assert.match(turn2VolatileTail, new RegExp(workerId.slice(0, 8)));
    assert.equal(delivered.at(-1), "已把新方向注入后台任务。");

    // Release slow tool; worker reads injected steer and completes asynchronously.
    gate.resolve();
    await platform.supervisor.whenIdle();
    await waitFor(() => delivered.some((t) => t.includes("最终汇报")));
    assert.match(steeredContent, /重点核对安全边界/);
    const finalRec = store.subagents.getTask(workerId);
    assert.equal(finalRec?.status, "done");
    assert.match(finalRec?.output ?? "", /ASYNC_DONE_WITH_STEER/);
  } finally {
    await platform.stop();
    store.close();
  }
});

test("subagent_control supports pause -> resume, finalize, cancel, per-conversation cap=3, and member/admin isolation", async () => {
  const store = new PlatformStore(":memory:");
  const gates = [makeDeferred(), makeDeferred(), makeDeferred(), makeDeferred()];
  let callIndex = 0;

  const waitTool = makeFakeReadTool("wait_probe", async (_args, signal) => {
    const gate = gates[Math.min(callIndex++, gates.length - 1)]!;
    await Promise.race([
      gate.promise,
      new Promise<void>((r) => signal.addEventListener("abort", () => r(), { once: true })),
    ]);
    signal.throwIfAborted();
    return { ok: true };
  });

  const provider: ModelProvider = {
    id: "mock",
    simulated: true,
    health: async () => ({ ok: true }),
    async *stream(req) {
      const toolMsgs = req.messages?.filter((m) => m.role === "tool") ?? [];
      if (req.purpose === "guard") {
        yield { type: "text_delta", text: '{"allow":true}' };
      } else if (req.purpose === "scene") {
        yield { type: "text_delta", text: "{}" };
      } else if (req.purpose === "extract") {
        if (toolMsgs.length === 0) {
          yield {
            type: "tool_call",
            call: {
              id: `cp-${callIndex}`,
              name: "research_checkpoint",
              args: { finding: "已取得第一阶段线索", handoff: false },
            },
          };
          yield {
            type: "tool_call",
            call: {
              id: `wt-${callIndex}`,
              name: "tool_call",
              args: { tool: "research.wait_probe", args: { q: req.input } },
            },
          };
        } else {
          yield { type: "text_delta", text: `DONE:${req.input}` };
        }
      } else {
        yield { type: "text_delta", text: "ok" };
      }
      yield { type: "end", reason: "stop" };
    },
  };

  const platform = new AgentPlatform(
    store,
    () => new ModelRouter(new Map([["mock", provider]]), defaultModelConfiguration),
    {
      ready: () => true,
      async send() {
        return { messageId: crypto.randomUUID() };
      },
    },
    "bot",
    undefined,
    (id) => [...agentToolCatalog(id), ...(id === "worker.fast" ? [waitTool] : [])],
  );

  try {
    const msg = store.archive.ingest("mock", event(1, "启动测试"))!;
    const run = store.runs.create(msg);
    const parentAgent = (await import("@agent-platform/domains")).chatAgent;
    const baseCtx = {
      archived: msg,
      runId: run.id,
      actorId: "alice",
      role: "member" as const,
      parentAgent,
      toolContext: {
        actorId: "alice",
        role: "member" as const,
        conversationId: msg.conversationKey,
        runId: run.id,
        signal: new AbortController().signal,
        allowedTools: [],
      },
    };

    // Spawn 3 async tasks -> allowed; 4th -> limit_reached.
    const r1 = platform.supervisor.spawnAsync(
      { tier: "fast", mode: "async", tasks: ["任务一", "任务二", "任务三"] },
      baseCtx,
    );
    assert.equal(r1.status, "accepted");
    const [w1, w2, w3] = r1.workers!.map((w) => w.workerId);
    assert.ok(w1 && w2 && w3);

    const r4 = platform.supervisor.spawnAsync(
      { tier: "fast", mode: "async", tasks: ["任务四超限"] },
      baseCtx,
    );
    assert.equal(r4.status, "limit_reached");

    // Role isolation: member bob cannot list or cancel alice's workers.
    const bobList = platform.supervisor.control(
      { action: "list" },
      { archived: msg, actorId: "bob", role: "member", parentAgent, runId: run.id },
    );
    assert.equal("workers" in bobList ? bobList.workers?.length : -1, 0);
    const bobCancel = platform.supervisor.control(
      { action: "cancel", workerId: w1 },
      { archived: msg, actorId: "bob", role: "member", parentAgent, runId: run.id },
    );
    assert.equal(bobCancel.status, "not_found");

    // Admin can inspect and cancel alice's worker.
    const adminInspect = platform.supervisor.control(
      { action: "inspect", workerId: w3 },
      { archived: msg, actorId: "root-admin", role: "admin", parentAgent, runId: run.id },
    );
    assert.equal(adminInspect.status, "ok");
    const adminCancel = platform.supervisor.control(
      { action: "cancel", workerId: w3 },
      { archived: msg, actorId: "root-admin", role: "admin", parentAgent, runId: run.id },
    );
    assert.equal(adminCancel.status, "cancelling");
    await waitFor(() => store.subagents.getTask(w3)?.status === "cancelled");

    // Pause w1 -> status becomes paused; then resume w1 preserving original member role.
    await waitFor(() => (store.subagents.getTask(w1)?.milestones.length ?? 0) >= 1);
    const pauseRes = platform.supervisor.control(
      { action: "pause", workerId: w1 },
      { archived: msg, actorId: "alice", role: "member", parentAgent, runId: run.id },
    );
    assert.equal(pauseRes.status, "pausing");
    await waitFor(() => store.subagents.getTask(w1)?.status === "paused");

    // Finalize w2 -> salvages checkpoint and finishes as done.
    const finRes = platform.supervisor.control(
      { action: "finalize", workerId: w2 },
      { archived: msg, actorId: "alice", role: "member", parentAgent, runId: run.id },
    );
    assert.equal(finRes.status, "finalizing");
    await waitFor(() => store.subagents.getTask(w2)?.status === "done");
    assert.match(store.subagents.getTask(w2)?.output ?? "", /已取得第一阶段线索/);

    // Resume w1 as admin -> must NOT escalate w1's pinned role from member to admin!
    gates.forEach((g) => g.resolve());
    const resumeRes = platform.supervisor.control(
      { action: "resume", workerId: w1, message: "继续完成剩余部分" },
      { archived: msg, actorId: "root-admin", role: "admin", parentAgent, runId: run.id },
    );
    assert.equal(resumeRes.status, "resumed");
    await platform.supervisor.whenIdle();
    const resumedFinal = store.subagents.getTask(w1);
    assert.equal(resumedFinal?.status, "done");
    assert.equal(resumedFinal?.role, "member");
    assert.match(resumedFinal?.output ?? "", /继续完成剩余部分/);
  } finally {
    gates.forEach((g) => g.resolve());
    await platform.stop();
    store.close();
  }
});

test("dependsOn fans out parallel fast workers and joins into heavy worker; pipeline fast->heavy relays automatically; restart marks orphans interrupted", async () => {
  const store = new PlatformStore(":memory:");
  let heavyJoinContext = "";
  let heavyPipelineContext = "";

  const provider: ModelProvider = {
    id: "mock",
    simulated: true,
    health: async () => ({ ok: true }),
    async *stream(req) {
      if (req.purpose === "guard") {
        yield { type: "text_delta", text: '{"allow":true}' };
      } else if (req.purpose === "extract") {
        yield { type: "text_delta", text: `FAST_EVIDENCE_FOR(${req.input})` };
      } else if (req.purpose === "synth" && req.input.startsWith("综合两路证据")) {
        heavyJoinContext = req.context ?? "";
        yield { type: "text_delta", text: "HEAVY_JOIN_VERDICT: A+B merged" };
      } else if (req.purpose === "synth" && req.input.startsWith("两段接力")) {
        heavyPipelineContext = req.context ?? "";
        yield { type: "text_delta", text: "HEAVY_PIPELINE_VERDICT: escalated ok" };
      } else {
        yield { type: "text_delta", text: "已交付" };
      }
      yield { type: "end", reason: "stop" };
    },
  };

  const platform = new AgentPlatform(
    store,
    () => new ModelRouter(new Map([["mock", provider]]), defaultModelConfiguration),
    {
      ready: () => true,
      async send() {
        return { messageId: crypto.randomUUID() };
      },
    },
    "bot",
  );

  try {
    const msg = store.archive.ingest("mock", event(1, "执行扇出汇合测试"))!;
    const run = store.runs.create(msg);
    const parentAgent = (await import("@agent-platform/domains")).chatAgent;
    const baseCtx = {
      archived: msg,
      runId: run.id,
      actorId: "alice",
      role: "member" as const,
      parentAgent,
      toolContext: {
        actorId: "alice",
        role: "member" as const,
        conversationId: msg.conversationKey,
        runId: run.id,
        signal: new AbortController().signal,
        allowedTools: [],
      },
    };

    // 1. Fan-out 2 fast workers -> Join into 1 heavy worker via dependsOn.
    const fanOut = platform.supervisor.spawnAsync(
      { tier: "fast", mode: "async", tasks: ["维度A采集", "维度B采集"] },
      baseCtx,
    );
    assert.equal(fanOut.status, "accepted");
    const [aId, bId] = fanOut.workers!.map((w) => w.workerId);
    const joinRes = platform.supervisor.spawnAsync(
      { tier: "heavy", mode: "async", tasks: ["综合两路证据输出结论"], dependsOn: [aId!, bId!] },
      baseCtx,
    );
    assert.equal(joinRes.status, "accepted");
    const joinId = joinRes.workers![0]!.workerId;
    await platform.supervisor.whenIdle();
    assert.equal(store.subagents.getTask(joinId)?.status, "done");
    assert.match(heavyJoinContext, /FAST_EVIDENCE_FOR\(维度A采集\)/);
    assert.match(heavyJoinContext, /FAST_EVIDENCE_FOR\(维度B采集\)/);

    // 2. Single-call two-stage pipeline: fast -> heavy automatic relay.
    const pipeRes = platform.supervisor.spawnAsync(
      {
        tier: "fast",
        mode: "async",
        tasks: ["两段接力采集"],
        pipeline: { escalateTo: "heavy", reason: "升级深度归因" },
      },
      baseCtx,
    );
    assert.equal(pipeRes.status, "accepted");
    await platform.supervisor.whenIdle();
    assert.match(heavyPipelineContext, /FAST_EVIDENCE_FOR\(两段接力采集\)/);
    const allTasks = store.subagents.listTasks(msg.conversationKey, { limit: 20 });
    assert.ok(
      allTasks.some((t) => t.tier === "heavy" && t.output?.includes("HEAVY_PIPELINE_VERDICT")),
    );

    // 3. Restart recovery: simulated orphaned running row gets marked interrupted on fresh Supervisor init.
    const orphanId = crypto.randomUUID();
    const ts = new Date().toISOString();
    store.subagents.upsertTask({
      workerId: orphanId,
      conversationKey: msg.conversationKey,
      connectorId: "mock",
      actorId: "alice",
      role: "member",
      runId: run.id,
      tier: "fast",
      mode: "async",
      status: "running",
      task: "重启前未完成任务",
      toolGroups: [],
      skills: [],
      dependsOn: [],
      milestones: [],
      startedAt: ts,
      updatedAt: ts,
    });
    const restartedPlatform = new AgentPlatform(
      store,
      () => new ModelRouter(new Map([["mock", provider]]), defaultModelConfiguration),
      {
        ready: () => true,
        async send() {
          return { messageId: crypto.randomUUID() };
        },
      },
      "bot",
    );
    assert.equal(store.subagents.getTask(orphanId)?.status, "interrupted");
    await restartedPlatform.stop();
  } finally {
    await platform.stop();
    store.close();
  }
});

test("verify_silent stays silent on NO_REPLY, sends concise correction on material diff, and aborts on new incoming message", async () => {
  const store = new PlatformStore(":memory:");
  const delivered: string[] = [];
  const slowGate = makeDeferred();
  let slowStarted = false;

  const slowCheckTool = makeFakeReadTool("silent_probe", async (_args, signal) => {
    slowStarted = true;
    await Promise.race([
      slowGate.promise,
      new Promise<void>((r) => signal.addEventListener("abort", () => r(), { once: true })),
    ]);
    signal.throwIfAborted();
    return { fact: "slow_done" };
  });

  const provider: ModelProvider = {
    id: "mock",
    simulated: true,
    health: async () => ({ ok: true }),
    async *stream(req) {
      const toolMsgs = req.messages?.filter((m) => m.role === "tool") ?? [];
      if (req.purpose === "guard") {
        yield { type: "text_delta", text: '{"allow":true}' };
      } else if (req.purpose === "scene") {
        yield { type: "text_delta", text: "{}" };
      } else if (req.purpose === "extract") {
        if (req.input.includes("慢速校对") && toolMsgs.length === 0) {
          yield {
            type: "tool_call",
            call: {
              id: "sv-slow",
              name: "tool_call",
              args: { tool: "research.silent_probe", args: { q: "slow" } },
            },
          };
        } else if (req.input.includes("无偏差场景")) {
          yield { type: "text_delta", text: "核验一致：冷萃酸度确实更柔和。" };
        } else {
          yield { type: "text_delta", text: "核验发现偏差：该规则已更新为 7 天无理由。" };
        }
      } else if (req.input.startsWith("[subagent_event:verify_silent]")) {
        if (req.input.includes("核验一致")) {
          yield { type: "text_delta", text: "NO_REPLY" };
        } else {
          yield { type: "text_delta", text: "顺手补一句呀，这条规则刚更新成 7 天了呢 OvO" };
        }
      } else {
        yield { type: "text_delta", text: "收到" };
      }
      yield { type: "end", reason: "stop" };
    },
  };

  const platform = new AgentPlatform(
    store,
    () => new ModelRouter(new Map([["mock", provider]]), defaultModelConfiguration),
    {
      ready: () => true,
      async send(_connectorId, action) {
        const text = action.payload.segments
          .filter((s) => s.type === "text")
          .map((s) => s.text)
          .join("");
        delivered.push(text);
        return { messageId: `sv-${delivered.length}` };
      },
    },
    "bot",
    undefined,
    (id) => [...agentToolCatalog(id), ...(id === "worker.fast" ? [slowCheckTool] : [])],
  );

  try {
    const msg = store.archive.ingest("mock", event(1, "冷萃咖啡酸度怎么选"))!;
    const run = store.runs.create(msg);
    const parentAgent = (await import("@agent-platform/domains")).chatAgent;
    const baseCtx = {
      archived: msg,
      runId: run.id,
      actorId: "alice",
      role: "member" as const,
      parentAgent,
      toolContext: {
        actorId: "alice",
        role: "member" as const,
        conversationId: msg.conversationKey,
        runId: run.id,
        signal: new AbortController().signal,
        allowedTools: [],
      },
    };

    // 1. Accurate preliminary answer -> chat.main replies NO_REPLY -> zero outbound delivery.
    platform.supervisor.spawnAsync(
      {
        tier: "fast",
        mode: "verify_silent",
        tasks: ["无偏差场景校对"],
        initialReply: "冷萃酸度一般更柔和哦",
      },
      baseCtx,
    );
    await platform.supervisor.whenIdle();
    assert.equal(delivered.length, 0);

    // 2. Material diff -> chat.main emits one short cute correction.
    platform.supervisor.spawnAsync(
      {
        tier: "fast",
        mode: "verify_silent",
        tasks: ["有偏差场景校对"],
        initialReply: "一般是 3 天无理由哦",
      },
      baseCtx,
    );
    await platform.supervisor.whenIdle();
    assert.equal(delivered.length, 1);
    assert.match(delivered[0]!, /7 天/);

    // 3. New incoming user message in same conversation auto-aborts in-flight verify_silent worker.
    const slowSpawn = platform.supervisor.spawnAsync(
      {
        tier: "fast",
        mode: "verify_silent",
        tasks: ["慢速校对任务"],
        initialReply: "初步回答",
        toolGroups: ["research"],
      },
      baseCtx,
    );
    const slowId = slowSpawn.workers![0]!.workerId;
    await waitFor(() => slowStarted);
    platform.receive("mock", event(2, "换个话题聊聊别的"));
    await waitFor(() => store.subagents.getTask(slowId)?.status === "cancelled");
    slowGate.resolve();
    await platform.idle();
    await platform.supervisor.whenIdle();
  } finally {
    slowGate.resolve();
    await platform.stop();
    store.close();
  }
});

test("scoreAgenticBenchRun computes weighted 5-dimension 0-100 score card cleanly", () => {
  const perfect = scoreAgenticBenchRun({
    accuracyRatio: 1,
    perceivedLatencyMs: 3_200,
    primarySourcesRead: 3,
    toolCalls: 4,
    unrecoveredToolErrors: 0,
    cacheHitRatio: 0.9,
    consistencyRatio: 1,
  });
  assert.equal(perfect.total, 99);
  assert.equal(perfect.breakdown.accuracy, 35);
  assert.equal(perfect.breakdown.experienceLatency, 20);
  assert.equal(perfect.breakdown.sourceDepth, 15);
  assert.equal(perfect.breakdown.toolEfficiency, 15);

  const slowShallow = scoreAgenticBenchRun({
    accuracyRatio: 0.5,
    perceivedLatencyMs: 55_000,
    primarySourcesRead: 0,
    toolCalls: 14,
    unrecoveredToolErrors: 2,
    cacheHitRatio: 0.3,
    consistencyRatio: 0.5,
  });
  assert.ok(slowShallow.total < 40);
});

test("chat.main hides legacy agent_* duplicates and keeps large subagent_spawn output inline", async () => {
  const store = new PlatformStore(":memory:");
  let seenMainToolNames: string[] = [];
  let seenSpawnToolResult = "";
  const bigReport = "核心证据段落：".concat("SQLite WAL 读写并发细节。".repeat(650));
  const provider: ModelProvider = {
    id: "mock",
    simulated: true,
    async health() {
      return { ok: true };
    },
    async *stream(req) {
      if (req.purpose === "synth") {
        if (!seenMainToolNames.length) {
          seenMainToolNames = (req.tools ?? []).map((t) => t.name);
        }
        const toolMsg = req.messages?.find((m) => m.role === "tool" && m.name === "subagent_spawn");
        if (!toolMsg) {
          yield {
            type: "tool_call",
            call: {
              id: "spawn-1",
              name: "subagent_spawn",
              args: { tier: "fast", mode: "sync", task: "深度核实 WAL" },
            },
          };
        } else {
          seenSpawnToolResult = toolMsg.content;
          yield { type: "text_delta", text: "收到子任务长报告啦" };
        }
      } else {
        yield { type: "text_delta", text: bigReport };
      }
      yield { type: "end", reason: "stop" };
    },
  };

  const dummySearchTool: ToolCatalogEntry = {
    assigned: true,
    contract: {
      name: "web_search",
      description: "mock search",
      requiredRole: "member",
      risk: "read",
      sideEffects: false,
      idempotent: true,
      scope: "conversation",
      timeoutMs: 5_000,
      category: "research",
    },
    bind: () => ({
      contract: dummySearchTool.contract,
      parseInput: (v) => v,
      handler: async () => ({ sources: [] }),
    }),
  };

  const platform = new AgentPlatform(
    store,
    () => new ModelRouter(new Map([["mock", provider]]), defaultModelConfiguration),
    {
      ready: () => true,
      async send() {
        return { messageId: "m-inline" };
      },
    },
    "bot",
    undefined,
    (id) => [...agentToolCatalog(id), ...(id === "worker.fast" ? [dummySearchTool] : [])],
    undefined,
    () => false,
  );

  try {
    platform.receive("mock", event(1, "帮我查一下 WAL 细节"));
    await platform.idle();
    assert.ok(seenMainToolNames.includes("subagent_spawn"));
    assert.ok(seenMainToolNames.includes("subagent_control"));
    assert.ok(!seenMainToolNames.includes("agent_delegate"));
    assert.ok(!seenMainToolNames.includes("agent_resume"));
    assert.ok(!seenMainToolNames.includes("agent_destroy"));
    assert.ok(seenSpawnToolResult.includes("核心证据段落"));
    assert.ok(!seenSpawnToolResult.includes('"offloaded":true'));
  } finally {
    await platform.stop();
    store.close();
  }
});

test("ToolArtifactStore buildOffloadEnvelope points wrapped {text,sources,data} payloads to valid jsonPath", async () => {
  const { ToolArtifactStore } = await import("@agent-platform/tools");
  const artifacts = new ToolArtifactStore("wrapped-doc-test");
  const longBody = "SQLite WAL mode allows concurrent readers and one writer.\n".repeat(300);
  const nestedPayload = {
    text: `Title\nSource: https://sqlite.org/wal.html\n\n${longBody}`,
    sources: [
      { url: "https://sqlite.org/wal.html", title: "WAL", snippet: longBody.slice(0, 120) },
    ],
    data: { url: "https://sqlite.org/wal.html", content: longBody, modeUsed: "http" },
  };
  const offloaded = artifacts.maybeOffload("web_fetch", nestedPayload, {
    thresholdChars: 2_000,
    webFocus: "concurrent readers",
  });
  assert.ok(offloaded?.offloaded);
  assert.equal(offloaded.readContent?.jsonPath, "data.content");
  const readBack = artifacts.read({
    artifactId: offloaded.artifactId,
    jsonPath: offloaded.readContent!.jsonPath,
    startLine: 1,
    endLine: 5,
  });
  assert.ok(readBack.content.includes("SQLite WAL mode"));

  const textOnlyPayload = {
    text: longBody,
    sources: [{ url: "https://example.com/doc", title: "Doc" }],
    data: { ok: true },
  };
  const offloadedText = artifacts.maybeOffload("custom_read", textOnlyPayload, {
    thresholdChars: 2_000,
  });
  assert.ok(offloadedText?.offloaded);
  assert.equal(offloadedText.readContent?.jsonPath, "text");
});

test("codeInspectInHostWorkspace finds TS symbols in temp workspace outside repo node_modules", async () => {
  const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { codeInspectInHostWorkspace } = await import("@agent-platform/tools");
  const root = mkdtempSync(join(tmpdir(), "host-code-inspect-"));
  try {
    mkdirSync(join(root, "demo", "src"), { recursive: true });
    writeFileSync(
      join(root, "demo", "src", "scheduler.ts"),
      `export function partitionToolBatch(items: string[]) { return items; }\nexport class SubagentSupervisor { run() { return 1; } }\n`,
      "utf8",
    );
    const result = (await codeInspectInHostWorkspace(
      {
        cwd: "demo",
        action: "find_symbol",
        query: "SubagentSupervisor",
        kind: "all",
        language: "typescript",
        limit: 10,
      },
      { workspaceDir: root, timeoutSeconds: 15 },
    )) as { totalMatches: number; items: { name: string; file: string }[] };
    assert.equal(result.totalMatches, 1);
    assert.equal(result.items[0]?.name, "SubagentSupervisor");
    assert.equal(result.items[0]?.file, "src/scheduler.ts");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("LazyToolRuntime exposes restrictedGroups and deniedByRole for member without leaking params", async () => {
  const { LazyToolRuntime } = await import("@agent-platform/tools");
  const adminTool: ToolCatalogEntry = {
    assigned: true,
    contract: {
      name: "moshiro_system_status",
      description: "Check moshiro status",
      requiredRole: "admin",
      risk: "read",
      sideEffects: false,
      idempotent: true,
      scope: "conversation",
      timeoutMs: 10_000,
      category: "external",
      serverId: "moshiro",
      remoteName: "system_status",
    },
    bind: () => ({
      contract: adminTool.contract,
      parseInput: (v) => v,
      handler: async () => ({ ok: true }),
    }),
  };
  const ownerTool: ToolCatalogEntry = {
    assigned: true,
    contract: {
      name: "moshiro_agents_delete",
      description: "Delete moshiro node",
      requiredRole: "owner",
      risk: "write",
      sideEffects: true,
      idempotent: false,
      scope: "conversation",
      timeoutMs: 10_000,
      category: "external",
      serverId: "moshiro",
      remoteName: "agents_delete",
    },
    bind: () => ({
      contract: ownerTool.contract,
      parseInput: (v) => v,
      handler: async () => ({ ok: true }),
    }),
  };
  const runtime = new LazyToolRuntime([adminTool, ownerTool]);
  const allowed = ["moshiro_system_status", "moshiro_agents_delete"];

  const memberRestricted = runtime.summarizeRestrictedGroups("member", allowed);
  assert.deepEqual(memberRestricted, {
    "mcp.moshiro": { requiredRole: "admin", count: 2 },
  });
  const memberDiscover = runtime.discover(
    { tools: ["mcp.moshiro.system_status"] },
    "member",
    allowed,
  );
  assert.equal(memberDiscover.tools?.length, 0);
  assert.deepEqual(memberDiscover.deniedByRole, [
    { tool: "mcp.moshiro.system_status", requiredRole: "admin" },
  ]);

  const ownerRestricted = runtime.summarizeRestrictedGroups("owner", allowed);
  assert.deepEqual(ownerRestricted, {});
});

test("SystemBroadcastService delivers global and conversation context_notice to mock/private chats", async () => {
  const { mkdtempSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { SystemBroadcastService } = await import("../backends/server/src/system-broadcast.js");
  const { ConfigurationService } = await import("../backends/server/src/configuration.js");
  const { CredentialVault } = await import("../backends/server/src/credentials.js");
  const dir = mkdtempSync(join(tmpdir(), "sys-broadcast-test-"));
  const store = new PlatformStore(":memory:");
  try {
    const config = new ConfigurationService(store, new CredentialVault(join(dir, "master.key")));
    const broadcasts = new SystemBroadcastService(store, config, {
      ready: () => true,
      async send() {
        return { messageId: "b1" };
      },
    });
    await broadcasts.emit({
      kind: "mcp.changed",
      mode: "context_notice",
      title: "Moshiro 同步更新",
      content: "工具数由 50 更新为 100",
      target: { scope: "all_groups" },
    });
    const mockConvKey = JSON.stringify(["mock-conn", "mock", "新对话-7b9c"]);
    await broadcasts.emit({
      kind: "context.compacted",
      mode: "context_notice",
      title: "会话已手动压缩",
      content: "压缩了 11 条消息",
      target: { scope: "groups", conversationKeys: [mockConvKey] },
    });
    const events = broadcasts.contextEventsFor(mockConvKey);
    assert.ok(events.some((e) => e.kind === "mcp.changed" && e.summary.includes("50 更新为 100")));
    assert.ok(events.some((e) => e.kind === "context.compacted" && e.summary.includes("11 条")));
    await broadcasts.stop();
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("SupervisorDeliveryBridge lets chat.main inspect progress snapshots (NO_REPLY silent vs natural summary, zero hardcoded prefix)", async () => {
  const store = new PlatformStore(":memory:");
  const gate = makeDeferred();
  const delivered: string[] = [];
  const progressPrompts: string[] = [];
  let workerTurn = 0;
  let progressChecks = 0;

  const provider: ModelProvider = {
    id: "mock",
    simulated: true,
    health: async () => ({ ok: true }),
    async *stream(req) {
      if (req.purpose === "guard") {
        yield { type: "text_delta", text: '{"allow":true}' };
        yield { type: "end", reason: "stop" };
        return;
      }
      if (req.input.startsWith("[subagent_event:progress]")) {
        progressPrompts.push(req.input);
        progressChecks += 1;
        yield {
          type: "text_delta",
          text:
            progressChecks === 1
              ? "NO_REPLY"
              : "仓库已经拉到本地看完拓扑啦，正在核对主循环和工具管线源码，马上整理评价给你～",
        };
        yield { type: "end", reason: "stop" };
        return;
      }
      if (req.input.startsWith("[subagent_event:complete]")) {
        yield { type: "text_delta", text: "最终评估报告已经整理好啦！" };
        yield { type: "end", reason: "stop" };
        return;
      }
      if (req.purpose === "extract") {
        workerTurn += 1;
        yield {
          type: "tool_call",
          call: {
            id: `cp-${workerTurn}`,
            name: "research_checkpoint",
            args: {
              finding:
                workerTurn === 1
                  ? "初步准备中，暂无新发现"
                  : "已定位主循环 runner.ts 与工具管线 tool-pipeline.ts",
              handoff: true,
            },
          },
        };
        yield { type: "end", reason: "stop" };
        return;
      }
      yield { type: "text_delta", text: "ok" };
      yield { type: "end", reason: "stop" };
    },
  };

  const platform = new AgentPlatform(
    store,
    () => new ModelRouter(new Map([["mock", provider]]), defaultModelConfiguration),
    {
      ready: () => true,
      async send(_connectorId, action) {
        if (action.payload.type === "message.send") {
          const text = action.payload.segments
            .filter((s) => s.type === "text")
            .map((s) => s.text)
            .join("");
          delivered.push(text);
        }
        return { messageId: `m-${delivered.length}` };
      },
    },
    "bot",
    undefined,
    (id) => agentToolCatalog(id),
  );

  try {
    const msg = store.archive.ingest("mock", event(1, "帮我深度分析下这个仓库", true))!;
    const run = store.runs.create(msg);
    const parentAgent = (await import("@agent-platform/domains")).chatAgent;
    const spawnCtx = {
      archived: msg,
      actorId: "alice",
      role: "owner" as const,
      parentAgent,
      runId: run.id,
      toolContext: {
        actorId: "alice",
        role: "owner" as const,
        conversationId: msg.conversationKey,
        runId: run.id,
        signal: new AbortController().signal,
        allowedTools: [],
      },
    };
    // Worker 1 checkpoint -> chat.main replies NO_REPLY (silent);
    const s1 = platform.supervisor.spawnAsync(
      { tier: "fast", mode: "async", tasks: ["评估仓库阶段一"] },
      spawnCtx,
    );
    assert.equal(s1.status, "accepted");
    await waitFor(() => progressChecks >= 1, 5_000);
    await platform.supervisor.whenIdle();
    assert.ok(!delivered.some((t) => t.includes("初步准备中")));

    // Worker 2 checkpoint -> chat.main synthesizes natural stage summary without hardcoded bracket prefix.
    const s2 = platform.supervisor.spawnAsync(
      { tier: "fast", mode: "async", tasks: ["评估仓库阶段二"] },
      spawnCtx,
    );
    assert.equal(s2.status, "accepted");
    await waitFor(() => progressChecks >= 2 && delivered.some((t) => t.includes("拓扑啦")), 5_000);
    await platform.supervisor.whenIdle();
    assert.ok(delivered.some((t) => /仓库已经拉到本地看完拓扑啦/.test(t)));
    assert.ok(delivered.every((t) => !/\[后台进展|后台任务需要关注/.test(t)));
    assert.equal(progressPrompts.length, 2);
    assert.match(progressPrompts[1]!, /runner\.ts/);
  } finally {
    gate.resolve();
    await platform.stop();
    store.close();
  }
});

test("concurrency primitives enforce semaphore cap, writer-exclusive KeyedRwLock, and Singleflight dedup", async () => {
  const { AsyncSemaphore, KeyedRwLock, SingleflightMap } = await import("@agent-platform/tools");

  // 1) AsyncSemaphore bounds peak concurrency to maxConcurrent.
  const sem = new AsyncSemaphore(2);
  let active = 0;
  let peak = 0;
  await Promise.all(
    Array.from({ length: 6 }, () =>
      sem.run(async () => {
        active += 1;
        peak = Math.max(peak, active);
        await new Promise((r) => setTimeout(r, 10));
        active -= 1;
      }),
    ),
  );
  assert.equal(peak, 2);

  // 2) KeyedRwLock allows concurrent readers and serializes writers exclusively.
  const rw = new KeyedRwLock();
  const order: string[] = [];
  let concurrentReaders = 0;
  let maxReaders = 0;
  const r1 = rw.withReadLock("C:\\repo\\Demo\\", async () => {
    concurrentReaders += 1;
    maxReaders = Math.max(maxReaders, concurrentReaders);
    order.push("r1-start");
    await new Promise((r) => setTimeout(r, 25));
    order.push("r1-end");
    concurrentReaders -= 1;
  });
  const r2 = rw.withReadLock("c:/repo/demo", async () => {
    concurrentReaders += 1;
    maxReaders = Math.max(maxReaders, concurrentReaders);
    order.push("r2-start");
    await new Promise((r) => setTimeout(r, 25));
    order.push("r2-end");
    concurrentReaders -= 1;
  });
  const w1 = rw.withWriteLock("c:/repo/demo", async () => {
    assert.equal(concurrentReaders, 0);
    order.push("w1-start");
    await new Promise((r) => setTimeout(r, 15));
    order.push("w1-end");
  });
  await Promise.all([r1, r2, w1]);
  assert.equal(maxReaders, 2);
  assert.ok(order.indexOf("w1-start") > order.indexOf("r1-end"));
  assert.ok(order.indexOf("w1-start") > order.indexOf("r2-end"));

  // 3) SingleflightMap deduplicates identical concurrent work.
  const sf = new SingleflightMap();
  let executions = 0;
  const [a, b, c] = await Promise.all([
    sf.run("url:1", async () => {
      executions += 1;
      await new Promise((r) => setTimeout(r, 15));
      return "ok";
    }),
    sf.run("url:1", async () => {
      executions += 1;
      return "dup";
    }),
    sf.run("url:1", async () => {
      executions += 1;
      return "dup2";
    }),
  ]);
  assert.equal(executions, 1);
  assert.deepEqual([a, b, c], ["ok", "ok", "ok"]);
});

test("ProgressDecisionStateMachine enforces transitions, long_wait backoff, major_progress wakeup, interrupt bypass, and binary decision parsing", async () => {
  const { ProgressDecisionStateMachine, parseProgressDecision } =
    await import("@agent-platform/core");

  // 1) Binary decision parser: structured JSON, sentinel tokens, plain text.
  assert.deepEqual(parseProgressDecision(""), { decision: "silent" });
  assert.deepEqual(parseProgressDecision("NO_REPLY"), { decision: "silent" });
  assert.deepEqual(parseProgressDecision("[SILENT]"), { decision: "silent" });
  assert.deepEqual(parseProgressDecision('{"decision":"silent"}'), { decision: "silent" });
  assert.deepEqual(parseProgressDecision('```json\n{"action":"silent"}\n```'), {
    decision: "silent",
  });
  assert.deepEqual(parseProgressDecision('{"decision":"reply","message":"已定位关键模块"}'), {
    decision: "reply",
    text: "已定位关键模块",
  });
  assert.deepEqual(parseProgressDecision("还在深挖核心调度逻辑呢"), {
    decision: "reply",
    text: "还在深挖核心调度逻辑呢",
  });

  // 2) State machine lifecycle.
  const sm = new ProgressDecisionStateMachine({
    initialWaitMs: 25_000,
    replyCooldownMs: 30_000,
    progressCooldownMs: 15_000,
    silentBackoffMs: [45_000, 75_000],
    maxChecks: 4,
  });
  const t0 = 1_000_000;
  assert.equal(sm.state, "observing");

  // Too early for long_wait.
  assert.equal(sm.beginCheck("long_wait", t0 + 10_000, t0), false);
  // At 25s long_wait fires -> check_pending.
  assert.equal(sm.beginCheck("long_wait", t0 + 25_000, t0), true);
  assert.equal(sm.state, "check_pending");
  // Overlapping check rejected even for interrupt while pending.
  assert.equal(sm.beginCheck("blocker_interrupt", t0 + 26_000, t0), false);
  // Abort restores observing cleanly.
  sm.abortCheck();
  assert.equal(sm.state, "observing");

  // Re-enter check_pending -> model decides silent -> suppressed with backoff.
  assert.equal(sm.beginCheck("long_wait", t0 + 41_000, t0), true);
  sm.commitDecision({ decision: "silent" }, t0 + 42_000);
  assert.equal(sm.state, "suppressed");
  assert.equal(sm.consecutiveSilences, 1);
  // Another long_wait before 45s backoff is blocked.
  assert.equal(sm.beginCheck("long_wait", t0 + 60_000, t0), false);
  // major_progress wakes immediately past long_wait backoff (after 15s progressCooldownMs).
  assert.equal(sm.beginCheck("major_progress", t0 + 57_000, t0), true);
  sm.commitDecision({ decision: "reply", text: "已读完 3 个核心源码文件" }, t0 + 58_000);
  assert.equal(sm.state, "notified");
  assert.equal(sm.replyCount, 1);
  assert.equal(sm.consecutiveSilences, 0);

  // Cooldown blocks normal checks right after reply, but blocker_interrupt bypasses it.
  assert.equal(sm.beginCheck("major_progress", t0 + 70_000, t0), false);
  assert.equal(sm.beginCheck("blocker_interrupt", t0 + 70_000, t0), true);
  sm.commitDecision({ decision: "reply", text: "遇到权限阻塞需要你确认" }, t0 + 71_000);

  // Terminal state blocks all future checks.
  sm.complete();
  assert.equal(sm.state, "completed");
  assert.equal(sm.beginCheck("blocker_interrupt", t0 + 200_000, t0), false);
});

test("multi-task async fan-out aggregates into one complete delivery without injecting fake safety-limit prompt on maxToolRounds=0", async () => {
  const store = new PlatformStore(":memory:");
  const delivered: string[] = [];
  const completePayloads: string[] = [];
  let sawFakeLimitInjection = false;
  const gateB = makeDeferred();

  const slowTool = makeFakeReadTool("batch_probe", async (args, signal) => {
    if (String(args.q) === "B") {
      await Promise.race([
        gateB.promise,
        new Promise<void>((r) => signal.addEventListener("abort", () => r(), { once: true })),
      ]);
      signal.throwIfAborted();
    }
    return { fact: `verified:${String(args.q)}` };
  });

  const provider: ModelProvider = {
    id: "mock",
    simulated: true,
    health: async () => ({ ok: true }),
    async *stream(req) {
      if (
        (req.input.startsWith("[subagent_event:complete]") ||
          req.input.startsWith("[subagent_event:progress]")) &&
        (req.messages ?? []).some((m) => m.content.includes("已到执行安全上限"))
      ) {
        sawFakeLimitInjection = true;
      }
      const toolMsgs = req.messages?.filter((m) => m.role === "tool") ?? [];
      if (req.purpose === "guard") {
        yield { type: "text_delta", text: '{"allow":true}' };
      } else if (req.purpose === "scene") {
        yield { type: "text_delta", text: "{}" };
      } else if (req.purpose === "extract") {
        if (toolMsgs.length === 0) {
          yield {
            type: "tool_call",
            call: {
              id: `tc-${req.input.includes("任务B") ? "b" : "a"}`,
              name: "tool_call",
              args: {
                tool: "research.batch_probe",
                args: { q: req.input.includes("任务B") ? "B" : "A" },
              },
            },
          };
        } else {
          yield {
            type: "text_delta",
            text: req.input.includes("任务B") ? "RESULT_B_OK" : "RESULT_A_OK",
          };
        }
      } else if (req.input.startsWith("[subagent_event:complete]")) {
        completePayloads.push(req.input);
        yield { type: "text_delta", text: "聚合汇总完成：A 与 B 都齐了" };
      } else {
        yield { type: "text_delta", text: "已收到" };
      }
      yield { type: "end", reason: "stop" };
    },
  };

  const platform = new AgentPlatform(
    store,
    () => new ModelRouter(new Map([["mock", provider]]), defaultModelConfiguration),
    {
      ready: () => true,
      async send(_connectorId, action) {
        const text = action.payload.segments
          .filter((s) => s.type === "text")
          .map((s) => s.text)
          .join("");
        delivered.push(text);
        return { messageId: `m-${delivered.length}` };
      },
    },
    "bot",
    undefined,
    (id) => [...agentToolCatalog(id), ...(id === "worker.fast" ? [slowTool] : [])],
  );

  try {
    const msg = store.archive.ingest("mock", event(1, "帮我同时对比 A 和 B"))!;
    const run = store.runs.create(msg);
    const parentAgent = (await import("@agent-platform/domains")).chatAgent;
    const spawned = platform.supervisor.spawnAsync(
      {
        tier: "fast",
        mode: "async",
        tasks: ["采集任务A", "采集任务B"],
        toolGroups: ["research"],
      },
      {
        archived: msg,
        runId: run.id,
        actorId: "alice",
        role: "member",
        parentAgent,
        toolContext: {
          actorId: "alice",
          role: "member",
          conversationId: msg.conversationKey,
          runId: run.id,
          signal: new AbortController().signal,
          allowedTools: [],
        },
      },
    );
    assert.equal(spawned.status, "accepted");
    const [wA] = spawned.workers!.map((w) => w.workerId);
    // Wait until worker A finishes while worker B is still gated -> MUST NOT deliver early!
    await waitFor(() => store.subagents.getTask(wA!)?.status === "done");
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(completePayloads.length, 0);
    assert.equal(delivered.length, 0);

    // Release worker B -> both aggregate into ONE complete event containing A + B.
    gateB.resolve();
    await platform.supervisor.whenIdle();
    assert.equal(completePayloads.length, 1);
    assert.match(completePayloads[0]!, /"batchCount":2/);
    assert.match(completePayloads[0]!, /RESULT_A_OK/);
    assert.match(completePayloads[0]!, /RESULT_B_OK/);
    assert.match(completePayloads[0]!, /帮我同时对比 A 和 B/);
    assert.equal(delivered.length, 1);
    assert.equal(sawFakeLimitInjection, false);
  } finally {
    gateB.resolve();
    await platform.stop();
    store.close();
  }
});

test("multi-task async fan-out ignores per-branch pipeline escalation and restores run methodology guides on complete", async () => {
  const { readSkills, formatGuideKey, chatAgent } = await import("@agent-platform/domains");
  const { loadRequestedSkills } =
    await import("../packages/core/src/agents/worker-context-builder.js");
  // Verify bare `references/<file.md>` resolves uniquely for authorized agent and loadRequestedSkills keeps references.
  const bareRef = readSkills(["references/scoring-rubric.md"], { agentId: "worker.fast" });
  assert.equal(bareRef.missing.length, 0);
  assert.equal(bareRef.references.length, 1);
  assert.equal(bareRef.references[0]!.skill, "repository-assessment");
  const preloaded = loadRequestedSkills(
    ["github-workspace-research", "github-workspace-research/code-verification.md"],
    "worker.fast",
  );
  assert.ok(preloaded.some((g) => g.name === "github-workspace-research"));
  assert.ok(preloaded.some((g) => g.name === "github-workspace-research/code-verification.md"));

  const store = new PlatformStore(":memory:");
  let heavyCalled = 0;
  const completeTails: string[] = [];
  const provider: ModelProvider = {
    id: "mock",
    simulated: true,
    health: async () => ({ ok: true }),
    async *stream(req) {
      if (req.system.includes("worker.heavy")) {
        heavyCalled += 1;
        yield { type: "text_delta", text: "UNEXPECTED_HEAVY" };
        yield { type: "end", reason: "stop" };
        return;
      }
      if (req.input.startsWith("[subagent_event:complete]")) {
        completeTails.push(
          [
            req.input,
            req.cache?.volatileTail ?? "",
            ...(req.messages ?? []).map((m) => m.content),
          ].join("\n"),
        );
        yield { type: "text_delta", text: "FINAL_GLOBAL_EVALUATION" };
        yield { type: "end", reason: "stop" };
        return;
      }
      yield { type: "text_delta", text: "FACT_PACKET_OK" };
      yield { type: "end", reason: "stop" };
    },
  };
  const platform = new AgentPlatform(
    store,
    () => new ModelRouter(new Map([["mock", provider]]), defaultModelConfiguration),
    {
      ready: () => true,
      async send() {
        return { messageId: "sent-guide-1" };
      },
    },
  );
  try {
    const msg = store.archive.ingest("mock", event(1, "帮我从架构角度对比评分两个项目"))!;
    const run = store.runs.create(msg);
    const guideKey = formatGuideKey("critical-evaluation", chatAgent.id);
    store.runs.save({
      ...run,
      guideReads: { role: "member", names: [guideKey] },
    });

    const spawned = platform.supervisor.spawnAsync(
      {
        tier: "fast",
        mode: "async",
        tasks: ["采集对象A客观事实", "采集对象B客观事实"],
        pipeline: { escalateTo: "heavy", reason: "多目标不应原地二刷" },
      },
      {
        archived: msg,
        runId: run.id,
        actorId: "alice",
        role: "member",
        parentAgent: chatAgent,
        toolContext: {
          actorId: "alice",
          role: "member",
          conversationId: msg.conversationKey,
          runId: run.id,
          signal: new AbortController().signal,
          allowedTools: [],
        },
      },
    );
    assert.equal(spawned.status, "accepted");
    await platform.supervisor.whenIdle();
    assert.equal(heavyCalled, 0);
    assert.equal(completeTails.length, 1);
    assert.match(completeTails[0]!, /\[本轮已读指南: critical-evaluation\]/);
  } finally {
    await platform.stop();
    store.close();
  }
});

test("handleComplete preserves persona scene reference and lets chat.main resume transient worker failures up to 3 attempts", async () => {
  const { formatGuideKey, chatAgent } = await import("@agent-platform/domains");
  const store = new PlatformStore(":memory:");
  let workerAttempts = 0;
  let resumeCalls = 0;
  let failUntilResumed = true;
  const delivered: string[] = [];
  const completeTails: string[] = [];
  const provider: ModelProvider = {
    id: "mock",
    simulated: true,
    health: async () => ({ ok: true }),
    async *stream(req) {
      if (req.purpose === "extract") {
        workerAttempts += 1;
        if (failUntilResumed) {
          throw new Error(
            "All configured model candidates failed: Provider balance or quota is insufficient (HTTP 402)",
          );
        }
        yield { type: "text_delta", text: "RESUMED_FACT_PACKET_OK" };
        yield { type: "end", reason: "stop" };
        return;
      }
      if (req.input.startsWith("[subagent_event:complete]")) {
        const joined = [req.input, req.cache?.volatileTail ?? ""].join("\n");
        completeTails.push(joined);
        const hasToolResult = (req.messages ?? []).some((m) => m.role === "tool");
        if (req.input.includes("HTTP 402") && !hasToolResult) {
          resumeCalls += 1;
          failUntilResumed = false;
          yield {
            type: "tool_call",
            call: {
              id: "tc-resume-1",
              name: "subagent_control",
              args: { action: "resume", budget: { maxOutputTokens: 4096 } },
            },
          };
          yield { type: "end", reason: "tool_use" };
          return;
        }
        if (hasToolResult) {
          yield { type: "text_delta", text: "NO_REPLY" };
          yield { type: "end", reason: "stop" };
          return;
        }
        yield { type: "text_delta", text: "最终答复：续跑成功拿到全部源码啦 OvO" };
        yield { type: "end", reason: "stop" };
        return;
      }
      yield { type: "text_delta", text: "OK" };
      yield { type: "end", reason: "stop" };
    },
  };

  const platform = new AgentPlatform(
    store,
    () => new ModelRouter(new Map([["mock", provider]]), defaultModelConfiguration),
    {
      ready: () => true,
      async send(_connectorId, action) {
        const text = action.payload.segments
          .filter((s) => s.type === "text")
          .map((s) => s.text)
          .join("");
        delivered.push(text);
        return { messageId: `m-resume-${delivered.length}` };
      },
    },
  );
  try {
    const msg = store.archive.ingest("mock", event(1, "帮我看看这两个仓库"))!;
    const run = store.runs.create(msg);
    const personaRef = formatGuideKey("system_persona_core/tech-and-coding.md", chatAgent.id);
    store.runs.save({
      ...run,
      guideReads: { role: "member", names: [personaRef] },
    });

    const spawned = platform.supervisor.spawnAsync(
      { tier: "fast", mode: "async", tasks: ["拉取并核对核心实现"] },
      {
        archived: msg,
        runId: run.id,
        actorId: "alice",
        role: "member",
        parentAgent: chatAgent,
        toolContext: {
          actorId: "alice",
          role: "member",
          conversationId: msg.conversationKey,
          runId: run.id,
          signal: new AbortController().signal,
          allowedTools: [],
        },
      },
    );
    assert.equal(spawned.status, "accepted");
    await platform.supervisor.whenIdle();
    assert.ok(workerAttempts >= 3);
    assert.equal(resumeCalls, 1);
    assert.equal(delivered.length, 1);
    assert.match(delivered[0]!, /续跑成功/);
    assert.ok(
      completeTails.some((t) =>
        t.includes("[本轮语感参考: system_persona_core/tech-and-coding.md]"),
      ),
    );
  } finally {
    await platform.stop();
    store.close();
  }
});

test("sandbox_grep, sandbox_read_files, tool_call alias normalization, warm resume KV prefix, mid-stream retry, and cacheAlerts NaN guard", async () => {
  const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const {
    grepInHostWorkspace,
    readFilesInHostWorkspace,
    builtinToolCatalog,
    sandboxToolSpecs,
    ToolHub,
    LazyToolRuntime,
  } = await import("@agent-platform/tools");
  const { evaluateCacheAlerts } = await import("@agent-platform/models");
  const { chatAgent } = await import("@agent-platform/domains");

  // 1. sandbox_grep & sandbox_read_files in temp workspace
  const ws = mkdtempSync(join(tmpdir(), "ap-grep-readfiles-"));
  try {
    mkdirSync(join(ws, "repo", "src"), { recursive: true });
    writeFileSync(
      join(ws, "repo", "src", "a.ts"),
      "export const maxParallelCalls = 4;\nexport const maxRounds = 30;\n",
      "utf8",
    );
    writeFileSync(
      join(ws, "repo", "src", "b.ts"),
      "export function helper() { return 42; }\n",
      "utf8",
    );
    const grepRes = await grepInHostWorkspace(
      { cwd: "repo", pattern: "maxParallelCalls" },
      { workspaceDir: ws, timeoutSeconds: 15 },
    );
    assert.equal(grepRes.totalMatches, 1);
    assert.equal(grepRes.matches[0]!.file, "repo/src/a.ts");
    assert.equal(grepRes.matches[0]!.line, 1);

    // Single-file cwd in sandbox_grep works directly
    const singleFileGrep = await grepInHostWorkspace(
      { cwd: "repo/src/b.ts", pattern: "helper" },
      { workspaceDir: ws, timeoutSeconds: 15 },
    );
    assert.equal(singleFileGrep.totalMatches, 1);
    assert.equal(singleFileGrep.matches[0]!.file, "repo/src/b.ts");

    // Passing workspace-prefixed grep output directly to sandbox_read_files works without double-prefixing
    const batchRes = readFilesInHostWorkspace(
      {
        cwd: "repo",
        files: [
          { path: grepRes.matches[0]!.file, startLine: 1, endLine: 2 },
          { path: "src/missing.ts" },
          { path: "src/b.ts" },
        ],
      },
      { workspaceDir: ws, timeoutSeconds: 15 },
    );
    assert.equal(batchRes.count, 3);
    assert.match(String(batchRes.files[0]!.content), /maxParallelCalls/);
    assert.match(String(batchRes.files[1]!.error), /未找到文件/);
    assert.match(String(batchRes.files[2]!.content), /return 42/);

    // sandbox_read_file accepts maxChars alias and converts to endLine
    const readFileSpec = sandboxToolSpecs.find((s) => s.name === "sandbox_read_file")!;
    const parsedRead = readFileSpec.parse({ path: "repo/src/a.ts", maxChars: 2400 }) as {
      path: string;
      endLine?: number;
    };
    assert.equal(parsedRead.path, "repo/src/a.ts");
    assert.equal(parsedRead.endLine, 30);

    // tool_exec unawaited in-flight tool call + script throw must NOT emit unhandledRejection ("script_settled")
    const slowHandler = async (_args: unknown, ctx: { signal: AbortSignal }) =>
      new Promise((_resolve, reject) => {
        ctx.signal.addEventListener("abort", () => reject(ctx.signal.reason), { once: true });
      });
    const slowContract = {
      name: "sandbox_slow_probe",
      description: "slow probe",
      risk: "read" as const,
      requiredRole: "member" as const,
      sideEffects: false,
      idempotent: true,
      scope: "conversation" as const,
      timeoutMs: 5_000,
    };
    const hub = new ToolHub();
    hub.register({
      contract: slowContract,
      bind: () => ({
        contract: slowContract,
        parseInput: (x) => x,
        handler: slowHandler,
      }),
    });
    const lazyRuntime = new LazyToolRuntime(hub);
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    try {
      await assert.rejects(
        () =>
          lazyRuntime.execScript(
            { code: `const p = sandbox_slow_probe({}); return missing_symbol_crash;` },
            "member",
            ["sandbox_slow_probe"],
            new AbortController().signal,
            async (_name, args, sig) => {
              const rawCleanResult = await slowHandler(args, { signal: sig });
              return { rawCleanResult };
            },
          ),
        /missing_symbol_crash/,
      );
      await new Promise((r) => setTimeout(r, 30));
      assert.deepEqual(unhandled, []);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }

  // 2. tool_call drifted alias normalization (tool_problem / tool_args)
  const toolCallEntry = builtinToolCatalog(["fast"]).find((e) => e.contract.name === "tool_call")!;
  const bound = toolCallEntry.bind({
    read: async () => [],
    callLazyTool: async (input) => input,
  });
  const parsed = bound.parseInput({
    tool_problem: "sandbox_grep",
    tool_args: { cwd: "repo", pattern: "foo" },
  });
  assert.deepEqual(parsed, { tool: "sandbox_grep", args: { cwd: "repo", pattern: "foo" } });

  // 3. evaluateCacheAlerts never emits NaN on missing/undefined token fields
  const alerts = evaluateCacheAlerts([
    {
      agentId: "system.router",
      providerId: "p1",
      remoteModelId: "m1",
      simulated: false,
      input: undefined as unknown as null,
      output: undefined as unknown as null,
      cachedInput: undefined as unknown as null,
      agentExecutionId: "e1",
    },
  ]);
  assert.equal(alerts.length, 0);

  // 4. Mid-stream drop before deliveredSegments > 0 retries transparently + warm resume preserves prior messages
  const store = new PlatformStore(":memory:");
  let extractCalls = 0;
  const resumedPromptSnapshots: number[] = [];
  const workerContexts: string[] = [];
  const completeInputs: string[] = [];
  const provider: ModelProvider = {
    id: "mock",
    simulated: true,
    health: async () => ({ ok: true }),
    async *stream(req) {
      if (req.purpose === "extract") {
        extractCalls += 1;
        resumedPromptSnapshots.push((req.messages ?? []).length);
        workerContexts.push(req.context ?? "");
        if (extractCalls === 1) {
          // Emit partial text BEFORE dropping stream -> deliveredSegments is 0 so MUST retry!
          yield { type: "text_delta", text: "partial text before drop" };
          throw new Error("socket hang up");
        }
        yield {
          type: "text_delta",
          text: `WARM_RESULT_${extractCalls}\n${"A".repeat(12_500)}\nTAIL_SOURCE: https://example.org/tail-citation`,
        };
        yield { type: "end", reason: "stop" };
        return;
      }
      if (req.input.startsWith("[subagent_event:complete]")) {
        completeInputs.push(req.input);
      }
      yield { type: "text_delta", text: "DONE" };
      yield { type: "end", reason: "stop" };
    },
  };
  const platform = new AgentPlatform(
    store,
    () => new ModelRouter(new Map([["mock", provider]]), defaultModelConfiguration),
    {
      ready: () => true,
      async send() {
        return { messageId: "m-warm-1" };
      },
    },
  );
  try {
    const msg = store.archive.ingest("mock", event(1, "先看一眼架构"))!;
    const run = store.runs.create(msg);
    const spawned = platform.supervisor.spawnAsync(
      { tier: "fast", mode: "async", tasks: ["采集架构事实"] },
      {
        archived: msg,
        runId: run.id,
        actorId: "alice",
        role: "member",
        parentAgent: chatAgent,
        toolContext: {
          actorId: "alice",
          role: "member",
          conversationId: msg.conversationKey,
          runId: run.id,
          signal: new AbortController().signal,
          allowedTools: [],
        },
      },
    );
    assert.equal(spawned.status, "accepted");
    const workerId = spawned.workers![0]!.workerId;
    await platform.supervisor.whenIdle();
    // Call 1 dropped mid-stream with partial text, call 2 transparently retried & succeeded!
    assert.equal(extractCalls, 2);
    assert.equal(store.subagents.getTask(workerId)?.status, "done");
    // Downstream fidelity: worker receives raw originUserMessage alongside task brief
    assert.match(workerContexts[0] ?? "", /originUserMessage.*先看一眼架构/);
    // Upstream fidelity: handleComplete preserves tail citations (no silent tail-slice) and workerId
    assert.ok(completeInputs.length >= 1);
    assert.match(completeInputs[0]!, new RegExp(workerId));
    assert.match(completeInputs[0]!, /https:\/\/example\.org\/tail-citation/);

    // Warm resume on a NEW runId rebinds runId, aggregates concurrent resumes into ONE batch,
    // and keeps wire messages[0] byte-identical so KV cache stays warm instead of busting!
    const msg2 = store.archive.ingest("mock", event(2, "继续查安全边界"))!;
    const run2 = store.runs.create(msg2);
    const completeCountBefore = completeInputs.length;
    const resumed = platform.supervisor.control(
      { action: "resume", workerId, message: "继续查安全边界" },
      {
        archived: msg2,
        actorId: "alice",
        role: "member",
        parentAgent: chatAgent,
        runId: run2.id,
      },
    );
    assert.equal(resumed.status, "resumed");
    await platform.supervisor.whenIdle();
    assert.equal(extractCalls, 3);
    assert.equal(store.subagents.getTask(workerId)?.runId, run2.id);
    assert.equal(store.subagents.getTask(workerId)?.task, "继续查安全边界");
    assert.ok(completeInputs.length > completeCountBefore);
    assert.match(completeInputs.at(-1)!, /继续查安全边界/);
    assert.ok(
      resumedPromptSnapshots[2]! > resumedPromptSnapshots[1]!,
      `expected warm resumed messages (${resumedPromptSnapshots[2]}) > initial (${resumedPromptSnapshots[1]})`,
    );
  } finally {
    await platform.stop();
    store.close();
  }
});

test("spawnSoftSync returns inline under graceMs, auto-promotes to async past graceMs, and TtlReadCache expires & bounds entries", async () => {
  const { chatAgent } = await import("@agent-platform/domains");
  const { TtlReadCache } = await import("../packages/core/src/agents/tool-pipeline.js");
  const ttlCache = new TtlReadCache(25, 2);
  ttlCache.set("k1", Promise.resolve("v1"));
  ttlCache.set("k2", Promise.resolve("v2"));
  ttlCache.set("k3", Promise.resolve("v3"));
  assert.equal(ttlCache.has("k1"), false, "oldest entry evicted when exceeding maxEntries");
  assert.equal(await ttlCache.get("k3"), "v3");
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(ttlCache.has("k3"), false, "entry expires after ttlMs");

  const store = new PlatformStore(":memory:");
  let workerDelayMs = 5;
  const deliveries: string[] = [];
  const provider: ModelProvider = {
    id: "mock",
    simulated: true,
    async health() {
      return { ok: true };
    },
    async *stream(req) {
      if (req.purpose === "extract") {
        if (workerDelayMs > 0) await new Promise((r) => setTimeout(r, workerDelayMs));
        yield { type: "text_delta", text: "客观核验完成：事实 A 与 B 已确认" };
      } else {
        yield { type: "text_delta", text: "后台核验汇总交付给用户" };
      }
      yield { type: "end", reason: "stop" };
    },
  };
  const platform = new AgentPlatform(
    store,
    () => new ModelRouter(new Map([["mock", provider]]), defaultModelConfiguration),
    {
      ready: () => true,
      async send(_connectorId, action) {
        const text = action.payload.segments
          .filter((s) => s.type === "text")
          .map((s) => s.text)
          .join("");
        deliveries.push(text);
        return { messageId: `m-soft-${deliveries.length}` };
      },
    },
  );
  try {
    const msg1 = store.archive.ingest("mock", event(1, "快速查证"))!;
    const run1 = store.runs.create(msg1);
    const ctx1 = {
      archived: msg1,
      runId: run1.id,
      actorId: "alice",
      role: "member" as const,
      parentAgent: chatAgent,
      toolContext: {
        actorId: "alice",
        role: "member" as const,
        conversationId: msg1.conversationKey,
        runId: run1.id,
        signal: new AbortController().signal,
        allowedTools: [],
      },
    };

    // Fast path: finishes well within graceMs -> returns inline, no out-of-band async delivery.
    workerDelayMs = 5;
    const fastRes = await platform.supervisor.spawnSoftSync(
      { tier: "fast", mode: "sync", tasks: ["快速核验 A"] },
      ctx1,
      500,
    );
    assert.equal(fastRes.status, "completed");
    assert.equal("output" in fastRes ? fastRes.output : "", "客观核验完成：事实 A 与 B 已确认");
    await platform.supervisor.whenIdle();
    assert.equal(deliveries.length, 0, "inline-completed soft-sync must not double-deliver");

    // Slow path: exceeds graceMs -> seamlessly promotes to async and delivers on completion.
    workerDelayMs = 180;
    const slowRes = await platform.supervisor.spawnSoftSync(
      { tier: "fast", mode: "sync", tasks: ["耗时核验 B"] },
      ctx1,
      40,
    );
    assert.equal(slowRes.status, "promoted_async");
    assert.equal("mode" in slowRes ? slowRes.mode : "", "async");
    const promotedId = "workers" in slowRes ? slowRes.workers?.[0]?.workerId : undefined;
    assert.ok(promotedId);
    assert.equal(store.subagents.getTask(promotedId!)?.mode, "async");
    await platform.supervisor.whenIdle();
    assert.equal(store.subagents.getTask(promotedId!)?.status, "done");
    assert.equal(deliveries.length, 1, "promoted async worker delivers once upon completion");
    assert.match(deliveries[0]!, /后台核验汇总交付给用户/);
  } finally {
    await platform.stop();
    store.close();
  }
});

test("handleComplete waits for an in-flight main turn instead of dropping promoted completion, and avoids double-configuring chat.main", async () => {
  const { chatAgent } = await import("@agent-platform/domains");
  const { evaluateProgressDecision } = await import("../packages/core/src/runs/progress-check.js");
  const { ProgressDecisionStateMachine } =
    await import("../packages/core/src/runs/progress-state-machine.js");
  const { ProgressNodeName, ProgressPhase, ProgressTriggerReasonEnum } =
    await import("../packages/core/src/agents/supervisor-enums.js");

  const store = new PlatformStore(":memory:");
  const openingReplyGate = makeDeferred();
  const workerFinishGate = makeDeferred();
  const deliveries: string[] = [];
  let mainConfigureCalls = 0;
  let synthCalls = 0;
  let completeEventSawSystemRole = false;
  let progressReqReasoning: string | undefined = "sentinel";
  let progressFirstMsgRole: string | undefined;

  const provider: ModelProvider = {
    id: "mock",
    simulated: true,
    async health() {
      return { ok: true };
    },
    async *stream(req) {
      if (req.purpose === "guard") {
        yield { type: "text_delta", text: '{"allow":true}' };
      } else if (req.purpose === "extract") {
        await workerFinishGate.promise;
        yield { type: "text_delta", text: "PROMOTED_WORKER_RESULT: v24.14.0 LTS verified" };
      } else if (req.input.startsWith("[subagent_event:complete]")) {
        completeEventSawSystemRole = Boolean(req.messages?.some((m) => m.role === "system"));
        yield { type: "text_delta", text: "最终交付：已核实 Node.js v24.14.0 LTS" };
      } else if (req.input.startsWith("[subagent_event:progress]")) {
        progressReqReasoning = req.reasoningEffort;
        progressFirstMsgRole = req.messages?.[0]?.role;
        yield { type: "text_delta", text: '{"decision":"silent","nextCheckSeconds":25}' };
      } else {
        synthCalls++;
        const toolMsgs = req.messages?.filter((m) => m.role === "tool") ?? [];
        if (toolMsgs.length === 0) {
          yield {
            type: "tool_call",
            call: {
              id: "call-soft-race",
              name: "subagent_spawn",
              args: { tier: "fast", mode: "async", task: "核实 Node.js 官方发布版本" },
            },
          };
        } else {
          // Worker finishes WHILE chat.main is still generating its opening reply!
          workerFinishGate.resolve();
          await openingReplyGate.promise;
          yield { type: "text_delta", text: "我先去核实一下官方版本，稍等～" };
        }
      }
      yield { type: "end", reason: "stop" };
    },
  };

  const preconfiguredMain = { ...chatAgent, configRevision: 1, reasoningEffort: "medium" as const };
  const platform = new AgentPlatform(
    store,
    () => new ModelRouter(new Map([["mock", provider]]), defaultModelConfiguration),
    {
      ready: () => true,
      async send(_connectorId, action) {
        const text = action.payload.segments
          .filter((s) => s.type === "text")
          .map((s) => s.text)
          .join("");
        deliveries.push(text);
        return { messageId: `m-race-${deliveries.length}` };
      },
    },
    "bot",
    () => preconfiguredMain,
    undefined,
    (definition) => {
      if (definition.id === chatAgent.id) mainConfigureCalls++;
      return definition;
    },
  );

  try {
    platform.receive("mock", event(1, "帮我查一下 Node.js 最新 LTS 版本"));
    // Wait until the background worker has already reached status='done' while chat.main is STILL blocked!
    await waitFor(
      () =>
        store.subagents
          .listTasks(store.archive.conversations()[0]?.id ?? "")
          .some((t) => t.status === "done"),
      3_000,
    );
    // Small pause to ensure handleComplete entered whenConversationIdle rather than dropping.
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(deliveries.length, 0, "completion must wait until opening reply finishes");

    // Release chat.main's opening reply; opening reply delivers first, then [subagent_event:complete]!
    openingReplyGate.resolve();
    await platform.idle();
    await platform.supervisor.whenIdle();
    await waitFor(() => deliveries.length >= 2, 3_000);

    assert.equal(deliveries[0], "我先去核实一下官方版本，稍等～");
    assert.equal(deliveries[1], "最终交付：已核实 Node.js v24.14.0 LTS");
    assert.equal(
      mainConfigureCalls,
      0,
      "SupervisorDeliveryBridge must use agent() directly without double-configuring chat.main",
    );
    assert.equal(
      completeEventSawSystemRole,
      false,
      "completion synthesis should use standard [system, user] framing to preserve KV cache prefix",
    );
    assert.ok(synthCalls >= 2);

    // Verify evaluateProgressDecision inherits chat.main's reasoningEffort & [system, user] framing
    // when frozenTools is passed, keeping the exact same upstream KV cache bucket.
    const { AgentRunner } = await import("../packages/core/src/agents/runner.js");
    const runner = new AgentRunner(
      () => new ModelRouter(new Map([["mock", provider]]), defaultModelConfiguration),
    );
    const machine = new ProgressDecisionStateMachine({ initialWaitMs: 0 });
    const nowMs = Date.now();
    assert.equal(
      machine.beginCheck(ProgressTriggerReasonEnum.LongWait, nowMs, nowMs - 20_000),
      true,
    );
    const existingRun = store.runs.list()[0]!;
    const decision = await evaluateProgressDecision({
      store,
      runner,
      agent: preconfiguredMain,
      machine,
      signal: new AbortController().signal,
      runId: existingRun.id,
      conversationKey: existingRun.conversationKey,
      connectorId: "mock",
      platform: "qq",
      phase: ProgressPhase.MainTurnRunning,
      nodeName: ProgressNodeName.TurnCheck,
      reason: ProgressTriggerReasonEnum.LongWait,
      nowMs,
      startedMs: nowMs - 20_000,
      frozenTools: [
        {
          name: "subagent_spawn",
          description: "spawn",
          inputSchema: { type: "object", additionalProperties: false },
        },
      ],
    });
    assert.equal(decision?.decision, "silent");
    assert.equal(
      progressReqReasoning,
      "medium",
      "progress check with frozenTools must inherit chat.main reasoningEffort to share KV cache bucket",
    );
    assert.equal(
      progressFirstMsgRole,
      "user",
      "progress check with frozenTools must keep [system, user] message framing",
    );
  } finally {
    openingReplyGate.resolve();
    workerFinishGate.resolve();
    await platform.stop();
    store.close();
  }
});
