import test from "node:test";
import assert from "node:assert/strict";
import {
  AgentPlatform,
  AgentRunner,
  EXECUTION_GUARDRAILS,
  applyWorkerBudgetOverride,
  createExecutionLedger,
  decideScene,
  TransportError,
  type Transport,
} from "@agent-platform/core";
import {
  MockProvider,
  ModelRouter,
  defaultModelConfiguration,
  type ModelProvider,
} from "@agent-platform/models";
import { chatAgent, fastWorkerAgent, migrateStoredAgentBudget } from "@agent-platform/domains";
import { decodeFrame, encodeFrame, type SendAction } from "@agent-platform/protocol";
import { PlatformStore } from "@agent-platform/store";
import {
  MockExecutor,
  ToolRegistry,
  type ToolCatalogEntry,
  type ToolContext,
} from "@agent-platform/tools";
import { event } from "./helpers.js";

const router = (provider: ModelProvider = new MockProvider(0)) =>
  new ModelRouter(new Map([["mock", provider]]), defaultModelConfiguration);
test("protocol roundtrip and malformed frames", () => {
  const frame = event();
  assert.deepEqual(decodeFrame(encodeFrame(frame)), frame);
});
test("protocol rejects invalid payloads", () => {
  assert.throws(() => decodeFrame('{"kind":"event"}'));
  assert.throws(() => decodeFrame(JSON.stringify({ ...event(), seq: -1 })));
});
test("scene stays silent unless explicitly addressed", () => {
  assert.equal(decideScene(event(1, "hello", false).payload.message, "bot", false).respond, false);
  assert.equal(decideScene(event().payload.message, "bot", false).respond, true);
  assert.equal(decideScene(event(1, "hello", false).payload.message, "bot", true).respond, true);
  const message = event(1, "你怎么看", false).payload.message;
  message.segments.unshift({ type: "mention", user: { platform: "mock", userId: "bob" } });
  assert.equal(decideScene(message, "bot", false).respond, false);
});
test("archive deduplicates, does not ack gaps and does not trust platform roles", () => {
  const store = new PlatformStore(":memory:");
  try {
    const first = event();
    first.payload.message.sender.platformRole = "owner";
    assert.ok(store.archive.ingest("mock", first));
    assert.equal(store.archive.ingest("mock", first), undefined);
    assert.throws(() => store.archive.ingest("mock", event(3)), /gap/);
    assert.equal(store.archive.ack("mock"), 1);
    assert.equal(store.settings.role(first.payload.message), "member");
    store.users.setAccountRole("mock", "alice", "admin");
    assert.equal(store.settings.role(first.payload.message), "admin");
  } finally {
    store.close();
  }
});
test("conversation usage includes older runs and child calls but uses the latest main context", () => {
  const store = new PlatformStore(":memory:");
  try {
    const save = (seq: number, agentId: string, withUsage: boolean) => {
      const message = store.archive.ingest("mock", event(seq))!;
      const run = store.runs.create(message);
      store.executions.save({
        id: `llm-${seq}`,
        runId: run.id,
        parentId: null,
        kind: "llm",
        name: "test",
        agentId,
        state: "done",
        startedAt: new Date(seq * 1000).toISOString(),
        contextWindow: agentId === "chat.main" ? 8192 : 4096,
        ...(withUsage
          ? { usage: { input: seq, output: 2, ...(seq === 52 ? { cachedInput: 13 } : {}) } }
          : {}),
      });
      return message.conversationKey;
    };
    let key = "";
    for (let seq = 1; seq <= 51; seq++) key = save(seq, "chat.main", true);
    save(52, "research.agent", true);
    save(53, "system.guard", false);
    assert.deepEqual(store.executions.conversationUsage(key, "chat.main"), {
      totalTokens: (52 * 53) / 2 + 52 * 2,
      totalInputTokens: (52 * 53) / 2,
      totalOutputTokens: 52 * 2,
      missingCalls: 1,
      estimated: false,
      cachedInputTokens: 13,
      cacheReportedInputTokens: 52,
      missingCacheCalls: 51,
      contextTokens: 51,
      latestOutputTokens: 2,
      contextEstimated: false,
      modelId: null,
      contextWindow: 8192,
      llmCallCount: 53,
      mainInputTokens: (51 * 52) / 2,
      mainOutputTokens: 51 * 2,
      subagentInputTokens: 52,
      subagentOutputTokens: 2,
      subagentCallCount: 2,
    });
  } finally {
    store.close();
  }
});
test("message pipeline persists a reply, suppresses duplicates and bot echoes", async () => {
  const store = new PlatformStore(":memory:");
  const sent: SendAction[] = [];
  const transport: Transport = {
    ready: () => true,
    send: async (_id, action) => {
      sent.push(action);
      return { messageId: "reply-1" };
    },
  };
  const platform = new AgentPlatform(store, () => router(), transport);
  try {
    const first = event();
    platform.receive("mock", first);
    platform.receive("mock", first);
    await platform.idle();
    assert.equal(sent.length, 1);
    assert.equal(store.runs.list()[0]?.state, "done");
    assert.ok(store.runs.list()[0]?.trace.some((entry) => entry.stage === "model.first_token"));
    const echo = event(2);
    echo.payload.self = true;
    echo.payload.message.sender.userId = "bot";
    platform.receive("mock", echo);
    await platform.idle();
    assert.equal(sent.length, 1);
    assert.equal(store.runs.list().length, 1);
    assert.equal(store.deliveries.list()[0]?.state, "sent");
  } finally {
    await platform.stop();
    store.close();
  }
});
test("ordinary group chatter is archived without model invocation", async () => {
  const store = new PlatformStore(":memory:");
  const platform = new AgentPlatform(
    store,
    () => {
      throw new Error("Must not resolve a model");
    },
    {
      ready: () => true,
      send: async () => {
        throw new Error("Must not send");
      },
    },
  );
  try {
    platform.receive("mock", event(1, "人类讨论", false));
    await platform.idle();
    assert.equal(store.runs.list()[0]?.state, "done");
    assert.equal(store.deliveries.list().length, 0);
  } finally {
    await platform.stop();
    store.close();
  }
});
test("offline output remains pending and flush does not regenerate", async () => {
  const store = new PlatformStore(":memory:");
  let connected = false;
  let count = 0;
  const platform = new AgentPlatform(store, () => router(), {
    ready: () => connected,
    send: async () => {
      count++;
      return { messageId: "reply" };
    },
  });
  try {
    platform.receive("mock", event());
    await platform.idle();
    assert.equal(store.deliveries.list()[0]?.state, "pending");
    connected = true;
    await platform.flush("mock");
    assert.equal(count, 1);
    assert.equal(store.runs.list().length, 1);
    assert.equal(store.runs.list()[0]?.state, "done");
  } finally {
    await platform.stop();
    store.close();
  }
});
test("unknown send outcome is never retried automatically", async () => {
  const store = new PlatformStore(":memory:");
  let count = 0;
  const platform = new AgentPlatform(store, () => router(), {
    ready: () => true,
    send: async () => {
      count++;
      throw new Error("Connection lost");
    },
  });
  try {
    platform.receive("mock", event());
    await platform.idle();
    await platform.flush("mock");
    assert.equal(count, 1);
    assert.equal(store.deliveries.list()[0]?.state, "unknown");
    assert.equal(store.runs.list()[0]?.state, "failed");
  } finally {
    await platform.stop();
    store.close();
  }
});
test("known transport rejection is failed rather than unknown", async () => {
  const store = new PlatformStore(":memory:");
  const platform = new AgentPlatform(store, () => router(), {
    ready: () => true,
    send: async () => {
      throw new TransportError("rejected", "Not accepted");
    },
  });
  try {
    platform.receive("mock", event());
    await platform.idle();
    assert.equal(store.deliveries.list()[0]?.state, "failed");
  } finally {
    await platform.stop();
    store.close();
  }
});
test("runner falls back only before generated output begins", async () => {
  const broken: ModelProvider = {
    id: "bad",
    health: async () => ({ ok: false }),
    async *stream() {
      throw new Error("Upstream failure");
    },
  };
  const modelRouter = new ModelRouter(
    new Map([
      ["bad", broken],
      ["mock", new MockProvider(0)],
    ]),
    {
      ...defaultModelConfiguration,
      models: [
        { modelId: "bad", providerId: "bad", contextWindow: 1000, description: "bad" },
        ...defaultModelConfiguration.models,
      ],
      routes: { synth: ["bad", "mock-chat"] },
    },
  );
  const trace: string[] = [];
  const result = await new AgentRunner(() => modelRouter).run(
    chatAgent,
    { input: "hello", context: "", signal: new AbortController().signal },
    (stage) => trace.push(stage),
  );
  assert.equal(result.modelId, "mock-chat");
  assert.ok(trace.includes("route.failed"));
  // Undelivered partial text has zero external side effects -> safe to fall back
  const undeliveredPartial: ModelProvider = {
    ...broken,
    async *stream() {
      yield { type: "text_delta", text: "partial" };
      throw new Error("Stream interrupted");
    },
  };
  const undeliveredRouter = new ModelRouter(
    new Map([
      ["bad", undeliveredPartial],
      ["mock", new MockProvider(0)],
    ]),
    {
      ...defaultModelConfiguration,
      models: [
        { modelId: "bad", providerId: "bad", contextWindow: 1000, description: "bad" },
        ...defaultModelConfiguration.models,
      ],
      routes: { synth: ["bad", "mock-chat"] },
    },
  );
  const recovered = await new AgentRunner(() => undeliveredRouter).run(
    chatAgent,
    { input: "hello", context: "", signal: new AbortController().signal },
    () => {},
  );
  assert.equal(recovered.modelId, "mock-chat");

  // Once a segment has actually been delivered to the user, fallback is forbidden
  const deliveredPartial: ModelProvider = {
    ...broken,
    async *stream() {
      yield { type: "text_delta", text: "<msg>partial</msg>" };
      throw new Error("Stream interrupted");
    },
  };
  const deliveredRouter = new ModelRouter(
    new Map([["mock", deliveredPartial]]),
    defaultModelConfiguration,
  );
  const deliveredSegments: string[] = [];
  await assert.rejects(
    new AgentRunner(() => deliveredRouter).run(
      {
        ...chatAgent,
        responseSegment: {
          enabled: true,
          startDelimiter: "<msg>",
          endDelimiter: "</msg>",
          splitDeliveries: true,
        },
      },
      {
        input: "hello",
        context: "",
        signal: new AbortController().signal,
        onSegment: (seg) => deliveredSegments.push(seg),
      },
      () => {},
    ),
    /after output started/,
  );
  assert.deepEqual(deliveredSegments, ["partial"]);
});
test("runner enforces output budgets", async () => {
  await assert.rejects(
    new AgentRunner(() => router(new MockProvider(0, () => "x".repeat(200)))).run(
      { ...chatAgent, budget: { ...chatAgent.budget, maxOutputCharacters: 100 } },
      { input: "hello", context: "", signal: new AbortController().signal },
      () => {},
    ),
  );
});
test("runner reports a certificate failure without exposing the raw provider error", async () => {
  const tlsError = Object.assign(new Error("fixture upstream details"), {
    code: "SELF_SIGNED_CERT_IN_CHAIN",
  });
  const failing: ModelProvider = {
    id: "mock",
    health: async () => ({ ok: false }),
    async *stream() {
      throw new Error("connection failed", {
        cause: new TypeError("fetch failed", { cause: tlsError }),
      });
    },
  };
  await assert.rejects(
    new AgentRunner(() => router(failing)).run(
      chatAgent,
      { input: "hello", context: "", signal: new AbortController().signal },
      () => {},
    ),
    {
      message:
        "All configured model candidates failed: TLS certificate verification failed; check the system certificate store",
    },
  );
});
test("the tool round limit leaves a final answer turn using existing evidence", async () => {
  let calls = 0;
  const provider: ModelProvider = {
    id: "mock",
    health: async () => ({ ok: true }),
    async *stream(request) {
      calls++;
      if (calls === 1) {
        assert.equal(request.tools?.[0]?.name, "read");
        yield { type: "tool_call", call: { id: "read-1", name: "read", args: {} } };
        yield { type: "end", reason: "tool_use" };
        return;
      }
      assert.equal(request.toolChoice, "none");
      assert.equal(request.system, chatAgent.instruction);
      assert.deepEqual(request.messages?.at(-2), {
        role: "tool",
        name: "read",
        toolCallId: "read-1",
        content: '{"fact":"verified"}',
      });
      assert.equal(request.messages?.at(-1)?.role, "user");
      yield { type: "text_delta", text: "verified" };
      yield { type: "end", reason: "stop" };
    },
  };
  const result = await new AgentRunner(() => router(provider)).run(
    { ...chatAgent, allowedTools: ["read"], maxToolRounds: 1 },
    {
      input: "Read",
      context: "",
      signal: new AbortController().signal,
      execution: {
        runId: "test",
        parentId: null,
        depth: 0,
        save() {},
        tools: [{ name: "read", description: "Read", inputSchema: { type: "object" } }],
        invoke: async () => ({ fact: "verified" }),
        ledger: createExecutionLedger({ maxModelCalls: 2, maxToolCalls: 1 }),
      },
    },
    () => {},
  );
  assert.equal(calls, 2);
  assert.equal(result.output, "verified");
});
test("per-tool use limits bound batches while preserving tool reply pairing", async () => {
  const invoked: string[] = [];
  const provider: ModelProvider = {
    id: "mock",
    health: async () => ({ ok: true }),
    async *stream(request) {
      if (request.tools?.length && request.toolChoice !== "none") {
        for (const id of ["accepted", "skipped"])
          yield { type: "tool_call", call: { id, name: "read", args: { id } } };
        yield { type: "end", reason: "tool_use" };
        return;
      }
      const results = request.messages?.filter((message) => message.role === "tool");
      assert.deepEqual(
        results?.map(({ toolCallId }) => toolCallId),
        ["accepted", "skipped"],
      );
      assert.equal(JSON.parse(results![1]!.content).status, "skipped");
      yield { type: "text_delta", text: "verified" };
      yield { type: "end", reason: "stop" };
    },
  };
  const result = await new AgentRunner(() => router(provider)).run(
    { ...chatAgent, allowedTools: ["read"], maxToolCalls: 2, reasoningEffort: "none" },
    {
      input: "Read",
      context: "",
      signal: new AbortController().signal,
      toolUseLimits: new Map([["read", 1]]),
      execution: {
        runId: "test",
        parentId: null,
        depth: 0,
        save() {},
        tools: [{ name: "read", description: "Read", inputSchema: { type: "object" } }],
        invoke: async ({ id }) => {
          invoked.push(id);
          return { fact: "verified" };
        },
        ledger: createExecutionLedger({ maxModelCalls: 4, maxToolCalls: 1 }),
      },
    },
    () => {},
  );
  assert.deepEqual(invoked, ["accepted"]);
  assert.equal(result.output, "verified");
});

test("tools fail closed for external actions and missing guard", async () => {
  const audit: unknown[] = [];
  const registry = new ToolRegistry((entry) => audit.push(entry));
  const tool = {
    contract: {
      name: "read",
      description: "read",
      requiredRole: "member",
      risk: "read",
      sideEffects: false,
      idempotent: true,
      scope: "conversation",
      timeoutMs: 100,
    },
    parseInput: (value: unknown) => value,
    handler: async () => "ok",
  } as const;
  registry.register(tool);
  const context: ToolContext = {
    actorId: "a",
    role: "member",
    conversationId: "c",
    runId: "r",
    allowedTools: ["read"],
    signal: new AbortController().signal,
  };
  await assert.rejects(registry.call("read", {}, context), /Guard/);
  assert.equal(await registry.call("read", {}, { ...context, role: "admin" }), "ok");
  await assert.rejects(
    registry.call("read", {}, { ...context, role: "admin", allowedTools: [] }),
    /authorized/,
  );
  assert.equal(audit.length, 3);
  const withoutModel = new ToolRegistry(() => {}, undefined, false);
  withoutModel.register(tool);
  withoutModel.register({
    ...tool,
    contract: { ...tool.contract, name: "external", risk: "external" },
  });
  withoutModel.register({ ...tool, contract: { ...tool.contract, name: "write", risk: "write" } });
  assert.equal(await withoutModel.call("read", {}, context), "ok");
  await assert.rejects(
    withoutModel.call("read", {}, { ...context, allowedTools: [] }),
    /authorized/,
  );
  await assert.rejects(
    withoutModel.call("external", {}, { ...context, allowedTools: ["external"] }),
    /Human confirmation/,
  );
  await assert.rejects(
    withoutModel.call("write", {}, { ...context, allowedTools: ["write"] }),
    /Guard unavailable/,
  );
});
test("mock executor never claims LSP verification", async () => {
  assert.equal((await new MockExecutor().diagnose()).verified, false);
});
test("main agent retries transient network errors up to 2 times before failing", async () => {
  let attempts = 0;
  const traces: string[] = [];
  const flakyProvider: ModelProvider = {
    id: "mock",
    health: async () => ({ ok: true }),
    async *stream() {
      attempts++;
      if (attempts <= 2) {
        throw new Error("fetch failed: ECONNRESET");
      }
      yield { type: "text_delta", text: "recovered after network jitter" };
      yield { type: "end", reason: "stop" };
    },
  };
  const result = await new AgentRunner(() => router(flakyProvider)).run(
    chatAgent,
    { input: "ping", context: "", signal: new AbortController().signal },
    (kind) => traces.push(kind),
  );
  assert.equal(attempts, 3);
  assert.equal(result.output, "recovered after network jitter");
  assert.equal(traces.filter((t) => t === "route.retry").length, 2);
});
test("hitting ledger tool cap and accidental tool call on summarize turn salvages collected evidence instead of crashing", async () => {
  let modelCalls = 0;
  const invoked: string[] = [];
  const provider: ModelProvider = {
    id: "mock",
    health: async () => ({ ok: true }),
    async *stream(request) {
      modelCalls++;
      if (modelCalls === 1) {
        // Model asks for 3 parallel tool calls while ledger only allows 2.
        yield { type: "tool_call", call: { id: "c1", name: "read", args: { n: 1 } } };
        yield { type: "tool_call", call: { id: "c2", name: "read", args: { n: 2 } } };
        yield { type: "tool_call", call: { id: "c3", name: "read", args: { n: 3 } } };
        yield { type: "end", reason: "tool_use" };
        return;
      }
      if (modelCalls === 2) {
        // Summarize turn: simulate stubborn model still emitting a tool call despite toolChoice="none".
        assert.equal(request.toolChoice, "none");
        yield { type: "tool_call", call: { id: "c4", name: "read", args: { n: 4 } } };
        yield { type: "end", reason: "tool_use" };
        return;
      }
      // Forced text-only salvage turn: tools stripped, model summarizes collected facts cleanly.
      assert.equal(request.tools, undefined);
      yield { type: "text_delta", text: "salvaged from facts 1 and 2" };
      yield { type: "end", reason: "stop" };
    },
  };
  const result = await new AgentRunner(() => router(provider)).run(
    { ...chatAgent, allowedTools: ["read"], maxToolRounds: 4, maxToolCalls: 10 },
    {
      input: "collect facts",
      context: "",
      signal: new AbortController().signal,
      execution: {
        runId: "test-salvage",
        parentId: null,
        depth: 0,
        save() {},
        tools: [{ name: "read", description: "Read", inputSchema: { type: "object" } }],
        invoke: async (call) => {
          invoked.push(call.id);
          return { fact: call.args };
        },
        ledger: createExecutionLedger({ maxModelCalls: 3, maxToolCalls: 2 }),
      },
    },
    () => {},
  );
  assert.deepEqual(invoked, ["c1", "c2"]);
  assert.equal(modelCalls, 3);
  assert.equal(result.output, "salvaged from facts 1 and 2");
});

test("execution guardrails salvage gracefully on safety cap without hardcoded token limits", async () => {
  let calls = 0;
  const traces: string[] = [];
  const seenMaxTokens: (number | undefined)[] = [];
  const provider: ModelProvider = {
    id: "mock",
    health: async () => ({ ok: true }),
    async *stream(request) {
      calls++;
      seenMaxTokens.push(request.maxOutputTokens);
      if (calls === 1) {
        yield { type: "tool_call", call: { id: "c1", name: "read", args: { q: "1" } } };
        yield { type: "usage", input: 90_000, output: 12_000 };
        yield { type: "end", reason: "tool_use" };
        return;
      }
      assert.equal(request.toolChoice, "none");
      yield { type: "text_delta", text: "concise summary after safety cap" };
      yield { type: "usage", input: 92_000, output: 200 };
      yield { type: "end", reason: "stop" };
    },
  };
  const result = await new AgentRunner(() => router(provider)).run(
    { ...chatAgent, allowedTools: ["read"] },
    {
      input: "investigate deeply",
      context: "",
      signal: new AbortController().signal,
      execution: {
        runId: "test-safety-cap",
        parentId: null,
        depth: 0,
        save() {},
        tools: [{ name: "read", description: "Read", inputSchema: { type: "object" } }],
        invoke: async () => ({ ok: true }),
        ledger: createExecutionLedger({ maxModelCalls: 8, maxToolCalls: 1 }),
      },
    },
    (stage) => traces.push(stage),
  );
  assert.equal(calls, 2);
  assert.deepEqual(seenMaxTokens, [undefined, undefined]);
  assert.equal(result.output, "concise summary after safety cap");
  assert.ok(traces.includes("guardrail.safety_cap_reached"));
});

test("length retry scales explicit maxOutputTokens above 16k up to 128k ceiling", async () => {
  const seenMaxTokens: (number | undefined)[] = [];
  const provider: ModelProvider = {
    id: "mock",
    health: async () => ({ ok: true }),
    async *stream(request) {
      seenMaxTokens.push(request.maxOutputTokens);
      if (seenMaxTokens.length === 1) {
        throw new Error("Provider output hit max_tokens length limit");
      }
      yield { type: "text_delta", text: "completed with expanded ceiling" };
      yield { type: "end", reason: "stop" };
    },
  };
  const result = await new AgentRunner(() => router(provider)).run(
    { ...chatAgent, budget: { ...chatAgent.budget, maxOutputTokens: 24_000 } },
    { input: "write deep analysis", context: "", signal: new AbortController().signal },
    () => {},
  );
  assert.deepEqual(seenMaxTokens, [24_000, 48_000]);
  assert.equal(result.output, "completed with expanded ceiling");
});

test("dynamic worker budget override and legacy budget migration enforce unified ceilings", () => {
  const adjusted = applyWorkerBudgetOverride(fastWorkerAgent, {
    wallMs: 9_999_999,
    maxOutputTokens: 999_999,
    reasoningEffort: "high",
  });
  assert.equal(adjusted.budget.wallMs, EXECUTION_GUARDRAILS.maxWorkerWallMs);
  assert.equal(adjusted.budget.maxOutputTokens, EXECUTION_GUARDRAILS.maxOutputTokensCeiling);
  assert.equal(adjusted.reasoningEffort, "high");

  const migratedLegacyDefault = migrateStoredAgentBudget(
    {
      wallMs: 120_000,
      maxOutputTokens: 8_192,
      maxOutputCharacters: 24_000,
      softTotalTokens: 180_000,
    },
    "worker.fast",
    fastWorkerAgent.budget,
  );
  assert.equal(migratedLegacyDefault.changed, true);
  assert.equal(migratedLegacyDefault.budget, undefined);

  const migratedCustom = migrateStoredAgentBudget(
    {
      wallMs: 420_000,
      maxOutputTokens: 32_768,
      maxContextTokens: 128_000,
      softTotalTokens: 200_000,
    },
    "worker.fast",
    fastWorkerAgent.budget,
  );
  assert.equal(migratedCustom.changed, true);
  assert.deepEqual(migratedCustom.budget, { wallMs: 420_000, maxOutputTokens: 32_768 });
});

test("a group update arriving during planning replans research before spending a tool call", async () => {
  let pending = false;
  const invoked: unknown[] = [];
  const ledger = createExecutionLedger({ maxModelCalls: 4, maxToolCalls: 1 });
  const provider: ModelProvider = {
    id: "mock",
    health: async () => ({ ok: true }),
    async *stream(request) {
      if (request.messages?.some(({ role }) => role === "tool")) {
        yield { type: "text_delta", text: "Found the requested source." };
        yield { type: "end", reason: "stop" };
        return;
      }
      const updated = request.messages?.some(({ content }) => content.includes("交付原文"));
      if (!updated) pending = true;
      assert.ok(!request.messages?.some(({ role }) => role === "assistant"));
      yield {
        type: "tool_call",
        call: {
          id: updated ? "new" : "stale",
          name: "subagent_spawn",
          args: { tier: "fast", mode: "sync", tasks: [updated ? "核实交付原文" : "宽泛搜资讯"] },
        },
      };
      yield { type: "end", reason: "tool_use" };
    },
  };
  await new AgentRunner(() => router(provider)).run(
    chatAgent,
    {
      input: "最近有什么动态？",
      context: "",
      signal: new AbortController().signal,
      hasPendingMidRunUpdates: () => pending,
      drainMidRunUpdates: async () => {
        if (!pending) return null;
        pending = false;
        return { content: "群友想看交付原文" };
      },
      execution: {
        runId: "replan",
        parentId: null,
        depth: 0,
        save() {},
        tools: [{ name: "subagent_spawn", description: "Spawn", inputSchema: {} }],
        invoke: async (call) => {
          invoked.push(call.args);
          return { ok: true };
        },
        ledger,
      },
    },
    () => {},
  );
  assert.deepEqual(invoked, [{ tier: "fast", mode: "sync", tasks: ["核实交付原文"] }]);
  assert.equal(ledger.toolCalls, 1);
});

test("group follow-ups pass activeGroupThread directly into chat.main without a pre-flight scene router call", async () => {
  const store = new PlatformStore(":memory:");
  let sceneCalls = 0;
  let capturedContext = "";
  const provider: ModelProvider = {
    id: "real-fixture",
    health: async () => ({ ok: true }),
    async *stream(request) {
      if (request.purpose === "scene") {
        sceneCalls += 1;
        yield { type: "text_delta", text: "{}" };
      } else {
        capturedContext = request.context ?? "";
        yield { type: "text_delta", text: "数据中心营收环比增长 21%。" };
      }
      yield { type: "end", reason: "stop" };
    },
  };
  const platform = new AgentPlatform(store, () => router(provider), {
    ready: () => true,
    send: async () => ({ messageId: "reply" }),
  });
  try {
    const ownOlder = event(1, "GB200 真交了？");
    const currentThread = event(2, "数据中心呢？");
    currentThread.payload.message.sender = { platform: "mock", userId: "bob", nickname: "Bob" };
    const previousReply = event(3, "数据中心营收环比增长 21%。", false);
    previousReply.payload.self = true;
    previousReply.payload.message.sender.userId = "bot";
    previousReply.payload.message.segments.unshift({ type: "quote", messageId: "message-2" });
    const sideChat = event(4, "去吃酸辣粉吗", false);
    sideChat.payload.message.sender.userId = "carol";
    const current = event(5, "QoQ 呢");
    for (const [index, frame] of [
      ownOlder,
      currentThread,
      previousReply,
      sideChat,
      current,
    ].entries())
      frame.payload.message.sentAt = `2026-12-17T15:53:0${index}.000Z`;
    for (const frame of [ownOlder, currentThread, previousReply, sideChat])
      store.archive.ingest("mock", frame);
    platform.receive("mock", current);
    await platform.idle();
    assert.equal(sceneCalls, 0);
    const parsed = JSON.parse(capturedContext) as {
      activeGroupThread?: Array<{ text: string }>;
    };
    assert.ok(
      parsed.activeGroupThread?.some((entry) => entry.text.includes("数据中心营收环比增长 21%")),
    );
    assert.ok(!parsed.activeGroupThread?.some((entry) => entry.text.includes("酸辣粉")));
    assert.match(store.runs.list()[0]?.output ?? "", /数据中心营收环比增长 21%/);
  } finally {
    await platform.stop();
    store.close();
  }
});

test("platform run deduplicates read-only tools and invalidates sandbox cache on writes", async () => {
  let readCount = 0;
  let sandboxReadCount = 0;
  let sandboxWriteCount = 0;
  const makeEntry = (
    name: string,
    risk: "read" | "write",
    sideEffects: boolean,
    category: "research" | "sandbox",
    fn: (args: Record<string, unknown>) => unknown,
  ): ToolCatalogEntry => {
    const contract = {
      name,
      description: name,
      requiredRole: "member" as const,
      risk,
      sideEffects,
      idempotent: !sideEffects,
      scope: "conversation" as const,
      timeoutMs: 5_000,
      category,
    };
    return {
      contract,
      inputSchema: { type: "object" },
      bind: () => ({
        contract,
        inputSchema: { type: "object" },
        parseInput: (input) => input,
        handler: async (input) => fn(input as Record<string, unknown>),
      }),
    };
  };

  const webReadTool = makeEntry("web_read_custom", "read", false, "research", (args) => {
    readCount++;
    return { url: args.url, count: readCount };
  });
  const sandboxReadTool = makeEntry("sandbox_read_custom", "read", false, "sandbox", (args) => {
    sandboxReadCount++;
    return { path: args.path, version: sandboxReadCount };
  });
  const sandboxWriteTool = makeEntry("sandbox_write_custom", "write", true, "sandbox", (args) => {
    sandboxWriteCount++;
    return { written: args.path, count: sandboxWriteCount };
  });

  let step = 0;
  const provider: ModelProvider = {
    id: "mock",
    health: async () => ({ ok: true }),
    async *stream(request) {
      if (request.purpose === "memory") {
        yield { type: "text_delta", text: '{"items":[]}' };
        yield { type: "end", reason: "stop" };
        return;
      }
      step++;
      if (step === 1) {
        // Call web_read_custom twice with equivalent URL (#hash stripped) + sandbox_read_custom twice
        yield {
          type: "tool_call",
          call: { id: "t1", name: "web_read_custom", args: { url: "https://example.com/a#top" } },
        };
        yield {
          type: "tool_call",
          call: {
            id: "t2",
            name: "web_read_custom",
            args: { url: "https://example.com/a#bottom" },
          },
        };
        yield {
          type: "tool_call",
          call: {
            id: "t3",
            name: "sandbox_read_custom",
            args: { path: "README.md", startLine: 1 },
          },
        };
        yield {
          type: "tool_call",
          call: {
            id: "t4",
            name: "sandbox_read_custom",
            args: { path: "README.md", startLine: 1 },
          },
        };
        yield { type: "end", reason: "tool_use" };
        return;
      }
      if (step === 2) {
        // Mutate sandbox, then re-read sandbox & web — sandbox must refresh, web stays cached!
        yield {
          type: "tool_call",
          call: { id: "t5", name: "sandbox_write_custom", args: { path: "README.md" } },
        };
        yield { type: "end", reason: "tool_use" };
        return;
      }
      if (step === 3) {
        yield {
          type: "tool_call",
          call: {
            id: "t6",
            name: "sandbox_read_custom",
            args: { startLine: 1, path: "README.md" },
          },
        };
        yield {
          type: "tool_call",
          call: { id: "t7", name: "web_read_custom", args: { url: "https://example.com/a" } },
        };
        yield { type: "end", reason: "tool_use" };
        return;
      }
      yield { type: "text_delta", text: "done" };
      yield { type: "end", reason: "stop" };
    },
  };

  const store = new PlatformStore(":memory:");
  const sent: string[] = [];
  const platform = new AgentPlatform(
    store,
    () => router(provider),
    {
      ready: () => true,
      send: async (_, action) => {
        const text = action.payload.segments
          .filter((s) => s.type === "text")
          .map((s) => s.text)
          .join("");
        sent.push(text);
        return { messageId: "out-1" };
      },
    },
    "bot",
    () => ({
      ...chatAgent,
      allowedTools: ["web_read_custom", "sandbox_read_custom", "sandbox_write_custom"],
      maxToolRounds: 6,
      maxToolCalls: 20,
    }),
    () => [webReadTool, sandboxReadTool, sandboxWriteTool],
    undefined,
    () => false,
  );
  platform.setMemoryOrganizationEnabled(false);
  try {
    store.users.setAccountRole("mock", "alice", "admin");
    platform.receive("mock", event(1, "check cache"));
    await platform.idle();
    assert.deepEqual(sent, ["done"]);
    assert.equal(readCount, 1); // deduplicated across all 3 web_read_custom calls
    assert.equal(sandboxWriteCount, 1);
    assert.equal(sandboxReadCount, 2); // 1st pair cached -> invalidated by write -> 3rd call refreshed
  } finally {
    await platform.stop();
    store.close();
  }
});

test("only a routed upstream 404 is retried before output", async () => {
  for (const routed of [true, false]) {
    let attempts = 0;
    const provider: ModelProvider = {
      id: "mock",
      health: async () => ({ ok: true }),
      async *stream() {
        if (++attempts === 1)
          throw Object.assign(new Error("failure"), {
            status: 404,
            ...(routed ? { code: "OPENROUTER_UPSTREAM_404" } : {}),
          });
        yield { type: "text_delta", text: "ok" };
        yield { type: "end", reason: "stop" };
      },
    };
    const run = new AgentRunner(() => router(provider)).run(
      chatAgent,
      { input: "ping", context: "", signal: new AbortController().signal },
      () => {},
    );
    if (routed) assert.equal((await run).output, "ok");
    else await assert.rejects(run, /HTTP 404/);
    assert.equal(attempts, routed ? 2 : 1);
  }
});
