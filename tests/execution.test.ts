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

function setup(provider: ModelProvider = new MockProvider(0), memory = false) {
  const store = new PlatformStore(":memory:");
  const platform = new AgentPlatform(
    store,
    () =>
      new ModelRouter(
        new Map([["mock", provider]]),
        memory
          ? {
              ...defaultModelConfiguration,
              routes: { ...defaultModelConfiguration.routes, memory: ["mock-chat"] },
            }
          : defaultModelConfiguration,
      ),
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
    assert.match(
      second.messages?.at(-1)?.content ?? "",
      /^\[当前回复对象 \| .*Alice \(uid:alice\)\][\s\S]*\n项目叫什么？$/,
    );
  } finally {
    await platform.stop();
    store.close();
  }
});
test("group mentions retain their recipients in current messages, history and quotes", async () => {
  const requests: ModelRequest[] = [];
  const { platform, store } = setup(
    new MockProvider(0, (request) => {
      requests.push(request);
      return "已收到";
    }),
  );
  const other = {
    type: "mention" as const,
    user: { platform: "mock", userId: "bob", nickname: "小博" },
  };
  try {
    const own = event(1, "先前的 bot 回复", false);
    own.payload.self = true;
    own.payload.message.sender.userId = "bot";
    platform.receive("mock", own);

    const onlyOther = event(2, "你先看看这个错误", false);
    onlyOther.payload.message.segments.unshift({ type: "quote", messageId: "message-1" }, other);
    platform.receive("mock", onlyOther);
    await platform.idle();
    assert.equal(requests.length, 0);

    const both = event(3, "这个问题一起看", true);
    both.payload.message.segments.splice(1, 0, other);
    both.payload.message.segments.unshift({ type: "quote", messageId: "message-2" });
    platform.receive("mock", both);
    await platform.idle();
    assert.equal(requests.length, 1);
    const request = requests[0]!;
    assert.match(request.messages!.at(-1)!.content, /@你\s+@小博\s+这个问题一起看$/);
    assert.match(JSON.parse(request.context!).quotedMessages[0].excerpt, /^@小博\s/);

    platform.receive("mock", event(4, "先说结论"));
    await platform.idle();
    assert.ok(
      requests[1]!.messages!.some(({ content }) => /-> @你 @小博\] 这个问题一起看/.test(content)),
    );
  } finally {
    await platform.stop();
    store.close();
  }
});

test("explicit replies recover older quotes without widening or crossing conversation history", async () => {
  const requests: ModelRequest[] = [];
  const { platform, store } = setup(
    new MockProvider(0, (request) => {
      requests.push(request);
      return "已收到";
    }),
  );
  try {
    const oldText = `旧摘要 ${"星".repeat(1100)}`;
    const old = event(1, oldText, false);
    old.payload.self = true;
    old.payload.message.sender.userId = "bot";
    platform.receive("mock", old);
    const foreign = event(2, "其他会话的内容", false);
    foreign.payload.self = true;
    foreign.payload.message.conversation.conversationId = "other";
    platform.receive("mock", foreign);
    for (let seq = 3; seq <= 33; seq++) platform.receive("mock", event(seq, `闲聊 ${seq}`, false));

    const crossChat = event(34, "引用其他会话，不该触发回复", false);
    crossChat.payload.message.segments.push({ type: "quote", messageId: "message-2" });
    platform.receive("mock", crossChat);
    await platform.idle();
    assert.equal(requests.length, 0);

    const followUp = event(35, "继续说说这条旧摘要", false);
    followUp.payload.message.segments.push(
      { type: "quote", messageId: "message-2" },
      { type: "quote", messageId: "message-1" },
      { type: "quote", messageId: "message-1" },
      { type: "quote", messageId: "message-35" },
    );
    platform.receive("mock", followUp);
    await platform.idle();

    assert.equal(requests.length, 1);
    const request = requests[0]!;
    assert.equal(request.messages?.length, 30);
    assert.ok(request.messages?.every((message) => message.content !== oldText));
    assert.match(
      request.messages?.at(-1)?.content ?? "",
      /^\[当前回复对象 \| .*Alice \(uid:alice\)\][\s\S]*\n继续说说这条旧摘要$/,
    );
    const archived = store.archive
      .messages()
      .find(({ message }) => message.messageId === "message-1");
    assert.ok(archived);
    const context = JSON.parse(request.context!);
    assert.deepEqual(context.quotedMessages, [
      {
        archiveId: archived.id,
        sender: "Alice",
        sentAt: old.payload.message.sentAt,
        fromAssistant: true,
        excerpt: oldText.slice(0, 1000),
        truncated: true,
      },
    ]);
  } finally {
    await platform.stop();
    store.close();
  }
});
test("self-reported memory survives the history window and stays scoped to the speaker and chat", async () => {
  const requests: ModelRequest[] = [];
  const fixtures: [string, string, string, string][] = [
    ["我住在北京。", "profile", "所在地", "北京"],
    ["我搬到上海了", "profile", "所在地", "上海"],
    ["我的回答偏好是简短回答", "preference", "回答偏好", "简短回答"],
    ["我是学生。", "profile", "身份", "学生"],
    ["我喜欢喝茶。", "preference", "喜好：喝茶", "喜欢喝茶"],
    ["我喜欢猫。", "preference", "喜好：猫", "喜欢猫"],
    ["我不喜欢喝茶了。", "preference", "喜好：喝茶", "不喜欢喝茶"],
  ];
  const { platform, store } = setup(
    new MockProvider(0, (request) => {
      if (request.purpose === "memory") {
        assert.equal(request.tools, undefined);
        if (request.system.includes("压缩整理员")) return '{"items":[]}';
        const { trigger, messages } = JSON.parse(request.input);
        const text = messages.find((message: { id: string }) => message.id === trigger).text;
        const match = fixtures.find(([input]) => input === text);
        return JSON.stringify({
          items: [
            { kind: "profile", slot: "伪造", content: "不应生效", evidence: ["bad-id"] },
            ...(match
              ? [{ kind: match[1], slot: match[2], content: match[3], evidence: [trigger] }]
              : []),
          ],
        });
      }
      requests.push(request);
      return "已收到";
    }),
    true,
  );
  try {
    platform.receive("mock", event(1, "我住在北京。", false));
    await platform.idle();
    platform.receive("mock", event(2, "我搬到上海了", false));
    platform.receive("mock", event(3, "我的回答偏好是简短回答", false));
    platform.receive("mock", event(4, "我是学生。", false));
    platform.receive("mock", event(5, "我喜欢喝茶。", false));
    await platform.idle();
    platform.receive("mock", event(6, "我喜欢猫。", false));
    platform.receive("mock", event(7, "我不喜欢喝茶了。", false));
    for (let seq = 8; seq <= 39; seq++) platform.receive("mock", event(seq, "闲聊", false));
    await platform.idle();
    assert.equal(requests.length, 0);
    const key = store.archive.conversations()[0]!.id;
    const location = store.memory.list(key).find((item) => item.slot === "所在地");
    assert.equal(location?.content, "上海");
    assert.deepEqual(
      store.memory.history(key, location!.id).map(({ content, validTo }) => [content, !!validTo]),
      [
        ["上海", false],
        ["北京", true],
      ],
    );
    assert.ok(location?.evidenceId);
    const group = store.memory.create(
      key,
      { subject: "group", kind: "decision", slot: "默认工具" },
      "使用 pnpm",
    );
    assert.equal(typeof group, "object");

    platform.receive("mock", event(40, "我住在哪里？"));
    const otherSpeaker = event(41, "我住在哪里？");
    otherSpeaker.payload.message.sender.userId = "bob";
    platform.receive("mock", otherSpeaker);
    const otherChat = event(42, "我住在哪里？");
    otherChat.payload.message.conversation.conversationId = "other";
    platform.receive("mock", otherChat);
    await platform.idle();
    assert.equal(requests.length, 3);
    assert.deepEqual(
      (JSON.parse(requests[0]!.context!).memory as { content: string }[])
        .map((item) => item.content)
        .sort(),
      ["上海", "简短回答", "学生", "不喜欢喝茶", "喜欢猫", "使用 pnpm"].sort(),
    );
    assert.deepEqual(
      (JSON.parse(requests[1]!.context!).memory as { scope: string; content: string }[]).map(
        ({ scope, content }) => [scope, content],
      ),
      [["conversation", "使用 pnpm"]],
    );
    assert.deepEqual(
      (JSON.parse(requests[2]!.context!).memory as { scope: string; content: string }[])
        .map(({ scope, content }) => `${scope}:${content}`)
        .sort(),
      [
        "speaker:上海",
        "speaker:简短回答",
        "speaker:学生",
        "speaker:不喜欢喝茶",
        "speaker:喜欢猫",
      ].sort(),
    );

    assert.equal(store.memory.revise(key, location!.id, 1, "上海", "disputed"), "conflict");
    assert.notEqual(store.memory.revise(key, location!.id, 2, "上海", "disputed"), "conflict");
    platform.receive("mock", event(43, "我住在哪里？"));
    await platform.idle();
    assert.equal(
      (JSON.parse(requests[3]!.context!).memory as { slot: string }[]).some(
        ({ slot }) => slot === "所在地",
      ),
      false,
    );
  } finally {
    await platform.stop();
    store.close();
  }
});

test("replay compacts idle history once and only drops raw context after a valid summary", async () => {
  const requests: ModelRequest[] = [];
  let attempts = 0;
  const { platform, store } = setup(
    new MockProvider(0, (request) => {
      if (request.purpose === "memory") {
        const { messages } = JSON.parse(request.input);
        if (
          messages[0]?.text !== "旧话题" ||
          messages.length !== 1 ||
          !request.system.includes("压缩整理员")
        )
          return '{"items":[]}';
        if (++attempts === 1) return "invalid JSON";
        return JSON.stringify({
          items: [
            { kind: "summary", slot: "发布", content: "旧话题摘要", evidence: [messages[0].id] },
          ],
        });
      }
      requests.push(request);
      return "已收到";
    }),
    true,
  );
  try {
    const old = event(1, "旧话题", false);
    old.payload.message.sentAt = "2026-01-01T00:00:00Z";
    const first = store.archive.ingest("mock", old)!;
    const receive = (seq: number, text: string, replay: boolean) => {
      const frame = event(seq, text, !replay);
      frame.payload.message.sentAt = `2026-01-01T02:00:0${seq}Z`;
      platform.receive("mock", frame, replay);
      if (replay) platform.completeReplay("mock");
    };
    receive(2, "补传消息一", true);
    await platform.idle();
    assert.equal(attempts, 1);
    assert.equal(store.memory.compactedThrough(first.conversationKey), undefined);

    receive(3, "补传消息二", true);
    await platform.idle();
    platform.completeReplay("mock");
    await platform.idle();
    assert.equal(attempts, 2);
    assert.equal(store.memory.compactedThrough(first.conversationKey), first.id);
    assert.ok(store.archive.messageById(first.conversationKey, first.id));

    receive(4, "接着聊", false);
    await platform.idle();
    assert.equal(requests.length, 1);
    assert.match(requests[0]!.context!, /旧话题摘要/);
    assert.doesNotMatch(JSON.stringify(requests[0]!.messages), /旧话题/);
    assert.match(JSON.stringify(requests[0]!.messages), /补传消息一/);
    assert.equal(attempts, 2);
  } finally {
    await platform.stop();
    store.close();
  }
});

test("the organizer can only create group memory with evidence from distinct participants", async () => {
  const { platform, store } = setup(
    new MockProvider(0, (request) => {
      if (request.purpose !== "memory") return "已收到";
      const { trigger, messages } = JSON.parse(request.input);
      const items =
        messages.length > 1
          ? [
              {
                kind: "consensus",
                slot: "发布",
                content: "周三发布",
                evidence: [messages[0].id, trigger],
              },
              {
                kind: "decision",
                slot: "无佐证",
                content: "不应生效",
                evidence: [trigger, trigger],
              },
            ]
          : [];
      return JSON.stringify({ items });
    }),
    true,
  );
  try {
    platform.receive("mock", event(1, "我提议周三发布", false));
    platform.receive("mock", event(2, "我同意周三发布", false));
    await platform.idle();
    const key = store.archive.conversations()[0]!.id;
    assert.deepEqual(store.memory.list(key), []);
    const reply = event(3, "我也同意周三发布", false);
    reply.payload.message.sender.userId = "bob";
    platform.receive("mock", reply);
    await platform.idle();
    const [item] = store.memory.list(key);
    assert.ok(item);
    assert.equal(item.subject, "group");
    assert.equal(item.content, "周三发布");
    assert.equal(item.source, "derived");
    assert.equal(store.memory.evidence(key, item.id, item.revision).length, 2);
    assert.equal(store.memory.list(key).length, 1);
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
