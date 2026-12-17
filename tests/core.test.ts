import test from "node:test";
import assert from "node:assert/strict";
import {
  AgentPlatform,
  AgentRunner,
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
import { chatAgent } from "@agent-platform/domains";
import { decodeFrame, encodeFrame, type SendAction } from "@agent-platform/protocol";
import { PlatformStore } from "@agent-platform/store";
import { MockExecutor, ToolRegistry, type ToolContext } from "@agent-platform/tools";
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
  const partial: ModelProvider = {
    ...broken,
    async *stream() {
      yield { type: "text_delta", text: "partial" };
      throw new Error("Stream interrupted");
    },
  };
  const partialRouter = new ModelRouter(new Map([["mock", partial]]), defaultModelConfiguration);
  await assert.rejects(
    new AgentRunner(() => partialRouter).run(
      chatAgent,
      { input: "hello", context: "", signal: new AbortController().signal },
      () => {},
    ),
    /after output started/,
  );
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
        ledger: {
          modelCalls: 0,
          maxModelCalls: 2,
          toolCalls: 0,
          maxToolCalls: 1,
          outputTokens: 0,
          maxOutputTokens: 100,
        },
      },
    },
    () => {},
  );
  assert.equal(calls, 2);
  assert.equal(result.output, "verified");
});
test("tool phases and call limits bound batches while preserving tool reply pairing", async () => {
  const invoked: string[] = [];
  let phaseAttempts = 0;
  let finalAttempts = 0;
  const provider: ModelProvider = {
    id: "mock",
    health: async () => ({ ok: true }),
    async *stream(request) {
      if (request.tools?.length && request.toolChoice !== "none") {
        assert.deepEqual(
          request.tools.map(({ name }) => name),
          ["read"],
        );
        assert.equal(request.toolChoice, "required");
        if (++phaseAttempts === 1) {
          yield { type: "text_delta", text: "Premature draft" };
          yield { type: "end", reason: "stop" };
          return;
        }
        yield { type: "tool_call", call: { id: "wrong-phase", name: "later", args: {} } };
        for (const id of ["accepted", "skipped"])
          yield { type: "tool_call", call: { id, name: "read", args: { id } } };
        yield { type: "end", reason: "tool_use" };
        return;
      }
      const results = request.messages?.filter((message) => message.role === "tool");
      assert.deepEqual(
        results?.map(({ toolCallId }) => toolCallId),
        ["wrong-phase", "accepted", "skipped"],
      );
      assert.equal(JSON.parse(results![0]!.content).status, "skipped");
      assert.equal(JSON.parse(results![2]!.content).status, "skipped");
      if (++finalAttempts === 1) {
        yield { type: "text_delta", text: "<｜｜DSML｜｜ calls>invalid</｜｜DSML｜｜ calls>" };
        yield { type: "end", reason: "stop" };
        return;
      }
      assert.equal(request.tools, undefined);
      yield { type: "text_delta", text: "verified" };
      yield { type: "end", reason: "stop" };
    },
  };
  const result = await new AgentRunner(() => router(provider)).run(
    { ...chatAgent, allowedTools: ["read", "later"], maxToolCalls: 2, reasoningEffort: "none" },
    {
      input: "Read",
      context: "",
      signal: new AbortController().signal,
      toolPhases: [{ tools: ["read"], required: true }],
      toolUseLimits: new Map([["read", 1]]),
      execution: {
        runId: "test",
        parentId: null,
        depth: 0,
        save() {},
        tools: [
          { name: "read", description: "Read", inputSchema: { type: "object" } },
          { name: "later", description: "Later", inputSchema: { type: "object" } },
        ],
        invoke: async ({ id }) => {
          invoked.push(id);
          return { fact: "verified" };
        },
        ledger: {
          modelCalls: 0,
          maxModelCalls: 4,
          toolCalls: 0,
          maxToolCalls: 1,
          outputTokens: 0,
          maxOutputTokens: 100,
        },
      },
    },
    () => {},
  );
  assert.deepEqual(invoked, ["accepted"]);
  assert.equal(phaseAttempts, 2);
  assert.equal(finalAttempts, 2);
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
        ledger: {
          modelCalls: 0,
          maxModelCalls: 3,
          toolCalls: 0,
          maxToolCalls: 2,
          outputTokens: 0,
          maxOutputTokens: 1000,
        },
      },
    },
    () => {},
  );
  assert.deepEqual(invoked, ["c1", "c2"]);
  assert.equal(modelCalls, 3);
  assert.equal(result.output, "salvaged from facts 1 and 2");
});
