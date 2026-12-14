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
    store.settings.setRole("mock", "alice", "admin");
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
    save(52, "research.web", true);
    save(53, "system.guard", false);
    assert.deepEqual(store.executions.conversationUsage(key, "chat.main"), {
      totalTokens: (52 * 53) / 2 + 52 * 2,
      totalInputTokens: (52 * 53) / 2,
      totalOutputTokens: 52 * 2,
      missingCalls: 1,
      estimated: false,
      cachedInputTokens: 13,
      cacheReportedInputTokens: 52,
      missingCacheCalls: 52,
      contextTokens: 51,
      latestOutputTokens: 2,
      contextEstimated: false,
      modelId: null,
      contextWindow: 8192,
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
