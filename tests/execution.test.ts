import test from "node:test";
import assert from "node:assert/strict";
import { AgentPlatform } from "@agent-platform/core";
import { PlatformStore } from "@agent-platform/store";
import {
  MockProvider,
  ModelRouter,
  defaultModelConfiguration,
  type ModelEvent,
  type ModelProvider,
  type ModelRequest,
} from "@agent-platform/models";
import { chatAgent } from "@agent-platform/domains";
import { event } from "./helpers.js";

function setup(provider: ModelProvider = new MockProvider(0)) {
  const store = new PlatformStore(":memory:");
  const platform = new AgentPlatform(
    store,
    () => new ModelRouter(new Map([["mock", provider]]), defaultModelConfiguration),
    { ready: () => true, send: async () => ({ messageId: crypto.randomUUID() }) },
  );
  return { platform, store };
}
test("real calculator tool is guarded, traced and followed by a model continuation", async () => {
  const { platform, store } = setup();
  try {
    platform.receive("mock", event(1, "计算 12 + 7"));
    await platform.idle();
    const run = store.runs.list()[0]!;
    assert.equal(run.state, "done");
    const nodes = store.executions.list(run.id);
    const tool = nodes.find((node) => node.kind === "tool" && node.name === "math_calculate");
    assert.equal((tool?.output as { result: number }).result, 19);
    assert.equal(nodes.filter((node) => node.kind === "llm" && node.purpose === "synth").length, 2);
    const guard = nodes.find((node) => node.agentId === "system.guard" && node.kind === "llm");
    assert.ok(guard);
    const guardInput = JSON.parse((guard.request as ModelRequest).input);
    assert.equal(guardInput.contract.name, "math_calculate");
    assert.equal(guardInput.contract.inputSchema.type, "object");
    assert.match((guard.request as ModelRequest).system, /可选字段缺省不是拒绝理由/);
    assert.ok(
      nodes
        .filter((node) => node.kind === "llm")
        .every((node) => node.durationMs !== undefined && node.ttftMs !== undefined),
    );
    assert.ok(nodes.every((node) => node.state === "done"));
    assert.ok(nodes.some((node) => node.kind === "llm" && node.simulated));
    assert.match(run.output!, /19/);
  } finally {
    await platform.stop();
    store.close();
  }
});
test("subagents execute independent requests under a persisted dispatch node", async () => {
  const { platform, store } = setup();
  try {
    platform.receive(
      "mock",
      event(1, "请派发两个总结任务，资料：计划升级测试环境，暂不修改生产。"),
    );
    await platform.idle();
    const run = store.runs.list()[0]!;
    assert.equal(run.state, "done");
    const nodes = store.executions.list(run.id);
    const dispatch = nodes.find((node) => node.kind === "dispatch");
    assert.ok(dispatch);
    const subs = nodes.filter(
      (node) => node.kind === "agent" && node.agentId === "research.summarizer",
    );
    assert.equal(subs.length, 2);
    assert.ok(subs.every((node) => node.parentId === dispatch.id && node.state === "done"));
    const calls = nodes.filter(
      (node) => node.kind === "llm" && node.agentId === "research.summarizer",
    );
    assert.equal(calls.length, 2);
    for (const call of calls) {
      const request = call.request as ModelRequest;
      assert.equal(request.context, "");
      assert.equal(request.tools, undefined);
      assert.equal(request.messages?.length, 1);
    }
  } finally {
    await platform.stop();
    store.close();
  }
});
test("continuous messages contain previous user and bot messages without future messages", async () => {
  const requests: ModelRequest[] = [];
  const provider = new MockProvider(0, (request) => {
    requests.push(request);
    return `已收到 ${request.input}`;
  });
  const { platform, store } = setup(provider);
  try {
    platform.receive("mock", event(1, "我的项目叫星河"));
    await platform.idle();
    const reply = event(2, store.runs.list()[0]!.output!, false);
    reply.payload.self = true;
    reply.payload.message.sender.userId = "bot";
    platform.receive("mock", reply);
    platform.receive("mock", event(3, "项目叫什么？"));
    await platform.idle();
    const second = requests[1]!;
    assert.ok(
      second.messages?.some(
        (message) => message.role === "user" && message.content.includes("星河"),
      ),
    );
    assert.ok(
      second.messages?.some(
        (message) => message.role === "assistant" && message.content.includes("星河"),
      ),
    );
    assert.equal(second.messages?.at(-1)?.content, "项目叫什么？");
  } finally {
    await platform.stop();
    store.close();
  }
});
for (const [output, error] of [
  ['{"allow":false}', /Guard rejected/],
  ['{"allow":"true"}', /Guard invalid response/],
  [undefined, /Guard unavailable/],
] as const) {
  test(`${error.source} stops the Run before a tool can execute`, async () => {
    const fallback = new MockProvider(0);
    const provider: ModelProvider = {
      id: "mock",
      health: () => fallback.health(),
      async *stream(request, signal): AsyncIterable<ModelEvent> {
        if (request.purpose === "guard") {
          if (output === undefined) throw new Error("fixture provider unavailable");
          yield { type: "text_delta", text: output };
          yield { type: "end", reason: "stop" };
        } else yield* fallback.stream(request, signal);
      },
    };
    const { platform, store } = setup(provider);
    try {
      platform.receive("mock", event(1, "计算 1 + 2"));
      await platform.idle();
      const run = store.runs.list()[0]!;
      assert.equal(run.state, "failed");
      assert.match(run.error!, error);
      const tool = store.executions.list(run.id).find((node) => node.kind === "tool");
      assert.equal(tool?.state, "failed");
      assert.equal(tool?.output, undefined);
      assert.equal(store.deliveries.list().length, 0);
    } finally {
      await platform.stop();
      store.close();
    }
  });
}
test("tool allowlist cannot be expanded by a model-generated function call", async () => {
  const provider: ModelProvider = {
    id: "mock",
    health: async () => ({ ok: true }),
    async *stream() {
      yield {
        type: "tool_call",
        call: {
          id: "forged",
          name: "agent_delegate",
          args: { template: "summarizer", tasks: ["unauthorized"] },
        },
      } as const;
      yield { type: "end", reason: "tool_use" } as const;
    },
  };
  const store = new PlatformStore(":memory:");
  const platform = new AgentPlatform(
    store,
    () => new ModelRouter(new Map([["mock", provider]]), defaultModelConfiguration),
    { ready: () => true, send: async () => ({ messageId: "unused" }) },
    "bot",
    () => ({ ...chatAgent, allowedTools: [] }),
  );
  try {
    platform.receive("mock", event());
    await platform.idle();
    assert.equal(store.runs.list()[0]?.state, "failed");
    assert.ok(
      !store.executions
        .list(store.runs.list()[0]!.id)
        .some((node) => node.agentId === "research.summarizer"),
    );
  } finally {
    await platform.stop();
    store.close();
  }
});
