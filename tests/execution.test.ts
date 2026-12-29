import test from "node:test";
import assert from "node:assert/strict";
import { AgentPlatform, agentToolCatalog } from "@agent-platform/core";
import { PlatformStore, type ArchivedMessage } from "@agent-platform/store";
import type { ToolCatalogEntry } from "@agent-platform/tools";
import {
  MockProvider,
  ModelRouter,
  defaultModelConfiguration,
  type ModelEvent,
  type ModelProvider,
  type ModelRequest,
} from "@agent-platform/models";
import { DEFAULT_CHAT_PERSONA, chatAgent } from "@agent-platform/domains";
import {
  buildRunHierarchy,
  groupToolChain,
} from "../frontends/console/src/pages/workbench/execution-tree.js";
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
  const store = new PlatformStore(":memory:");
  const researchTool: ToolCatalogEntry = {
    assigned: true,
    contract: {
      name: "web_search",
      description: "mock search",
      requiredRole: "member",
      risk: "read",
      sideEffects: false,
      idempotent: true,
      scope: "conversation",
      timeoutMs: 10_000,
    },
    bind: () => ({
      contract: researchTool.contract,
      parseInput: (v) => v,
      handler: async () => ({ results: [] }),
    }),
  };
  const platform = new AgentPlatform(
    store,
    () => new ModelRouter(new Map([["mock", new MockProvider(0)]]), defaultModelConfiguration),
    { ready: () => true, send: async () => ({ messageId: crypto.randomUUID() }) },
    "bot",
    undefined,
    (id) => [...agentToolCatalog(id), ...(id === "worker.fast" ? [researchTool] : [])],
    undefined,
    () => false,
  );
  try {
    platform.receive(
      "mock",
      event(1, "请派发两个调研任务，资料：计划升级测试环境，暂不修改生产。"),
    );
    await platform.idle();
    const run = store.runs.list()[0]!;
    assert.equal(run.state, "done");
    const nodes = store.executions.list(run.id);
    const dispatch = nodes.find((node) => node.kind === "dispatch");
    assert.ok(dispatch);
    const continuation = nodes.findLast(
      (node) => node.kind === "llm" && node.agentId === "chat.main",
    );
    assert.ok(continuation && continuation.id !== dispatch.parentId);
    const { callId } = dispatch.request as { callId: string };
    assert.ok(
      (continuation.request as ModelRequest).messages?.some(
        (message) => message.role === "tool" && message.toolCallId === callId,
      ),
    );
    assert.ok(dispatch.endedAt && continuation.startedAt >= dispatch.endedAt);
    const mainChain = groupToolChain(buildRunHierarchy(nodes).mainSteps);
    const caller = mainChain.find((entry) => entry.node.id === dispatch.parentId);
    assert.ok(caller?.children.some((entry) => entry.node.id === dispatch.id));
    assert.ok(mainChain.some((entry) => entry.node.id === continuation.id));
    const subs = nodes.filter((node) => node.kind === "agent" && node.agentId === "worker.fast");
    assert.equal(subs.length, 2);
    assert.ok(subs.every((node) => node.parentId === dispatch.id && node.state === "done"));
    const calls = nodes.filter((node) => node.kind === "llm" && node.agentId === "worker.fast");
    assert.equal(calls.length, 2);
    for (const call of calls) {
      const request = call.request as ModelRequest;
      const parsedContext = request.context
        ? (JSON.parse(request.context) as Record<string, unknown>)
        : {};
      assert.deepEqual(Object.keys(parsedContext).sort(), [
        "availableTools",
        "originUserMessage",
        "parallelScope",
      ]);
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
      /^\[当前回复对象 \| .*Alice\][\s\S]*\n项目叫什么？$/,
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
    assert.equal(request.messages?.length, 34);
    assert.ok(request.messages?.every((message) => !message.content.includes("其他会话的内容")));
    assert.match(
      request.messages?.at(-1)?.content ?? "",
      /^\[当前回复对象 \| .*Alice\][\s\S]*\n继续说说这条旧摘要$/,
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
  let organizerCalls = 0;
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
        if (request.system.includes("压缩整理员")) return '{"action":"skip"}';
        organizerCalls++;
        const { triggers, messages } = JSON.parse(request.input) as {
          triggers: string[];
          messages: { id?: string; mergedIds?: string[]; text: string }[];
        };
        const textById = new Map<string, string>();
        for (const line of messages) {
          const ids = line.mergedIds ?? (line.id ? [line.id] : []);
          const parts = line.text.split(" / ");
          if (ids.length === parts.length) {
            ids.forEach((id, i) => textById.set(id, parts[i]!));
          } else if (line.id) {
            textById.set(line.id, line.text);
          }
        }
        const out = [
          { kind: "profile", slot: "伪造", content: "不应生效", evidence: ["bad-id"] },
          ...triggers.flatMap((id) => {
            const text = textById.get(id);
            const match = fixtures.find(([input]) => input === text);
            return match
              ? [{ kind: match[1], slot: match[2], content: match[3], evidence: [id] }]
              : [];
          }),
        ];
        return out.length
          ? out.map((item) => JSON.stringify(item)).join("\n")
          : '{"action":"skip"}';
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
    assert.ok(organizerCalls <= 9, `39 messages caused ${organizerCalls} organizer calls`);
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
    const req0Ctx = JSON.parse(requests[0]!.context!) as {
      memory?: { content: string }[];
      memoryIndex?: { slot: string }[];
    };
    assert.deepEqual(
      (req0Ctx.memory ?? []).map((item) => item.content).sort(),
      ["上海", "简短回答", "学生", "使用 pnpm"].sort(),
    );
    assert.deepEqual(
      (req0Ctx.memoryIndex ?? []).map((item) => item.slot).sort(),
      ["喜好：喝茶", "喜好：猫"].sort(),
    );
    assert.deepEqual(
      (JSON.parse(requests[1]!.context!).memory as { scope: string; content: string }[]).map(
        ({ scope, content }) => [scope, content],
      ),
      [["conversation", "使用 pnpm"]],
    );
    const req2Ctx = JSON.parse(requests[2]!.context!) as {
      memory?: { scope: string; content: string }[];
      memoryIndex?: { slot: string }[];
    };
    assert.deepEqual(
      (req2Ctx.memory ?? []).map(({ scope, content }) => `${scope}:${content}`).sort(),
      ["speaker:上海", "speaker:简短回答", "speaker:学生"].sort(),
    );
    assert.deepEqual(
      (req2Ctx.memoryIndex ?? []).map((item) => item.slot).sort(),
      ["喜好：喝茶", "喜好：猫"].sort(),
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

test("256k context keeps >40 turns without idle/30-turn compaction and compacts oldest half only at >=75% token budget", async () => {
  const requests: ModelRequest[] = [];
  let attempts = 0;
  const store = new PlatformStore(":memory:");
  const smallBudgetAgent = {
    ...chatAgent,
    budget: { ...chatAgent.budget, maxContextTokens: 4_000 },
  };
  const provider = new MockProvider(0, (request) => {
    if (request.purpose === "memory") {
      if (!request.system.includes("压缩整理员")) return '{"action":"skip"}';
      const parsed = JSON.parse(request.input) as {
        lines?: { ids: string[] }[];
        messages?: { id: string }[];
      };
      const firstId = parsed.lines?.[0]?.ids?.[0] ?? parsed.messages?.[0]?.id ?? "";
      const count = parsed.lines?.length ?? parsed.messages?.length ?? 0;
      if (++attempts <= 2) return "invalid JSON";
      return JSON.stringify({
        kind: "summary",
        slot: "长上下文压缩",
        content: `压缩了 ${count} 条旧对话`,
        evidence: firstId ? [firstId] : [],
      });
    }
    requests.push(request);
    return "已收到";
  });
  const platform = new AgentPlatform(
    store,
    () =>
      new ModelRouter(new Map([["mock", provider]]), {
        ...defaultModelConfiguration,
        models: [
          {
            modelId: "mock-chat",
            providerId: "mock",
            contextWindow: 256_000,
            description: "256k fixture",
          },
        ],
        routes: { ...defaultModelConfiguration.routes, memory: ["mock-chat"] },
      }),
    { ready: () => true, send: async () => ({ messageId: crypto.randomUUID() }) },
    "bot",
    () => smallBudgetAgent,
    undefined,
    undefined,
    () => false,
  );
  try {
    let first!: ArchivedMessage;
    for (let i = 1; i <= 40; i++) {
      const frame = event(i, `第 ${i} 条正常群聊`, false);
      frame.payload.message.sentAt = new Date(
        Date.parse("2026-01-01T00:00:00Z") + i * 5 * 60_000,
      ).toISOString();
      const archived = store.archive.ingest("mock", frame)!;
      if (i === 1) first = archived;
    }
    const turn41 = event(41, "看看前面第 1 条聊了啥", true);
    turn41.payload.message.sentAt = "2026-01-01T06:00:00Z";
    platform.receive("mock", turn41);
    await platform.idle();
    assert.equal(attempts, 0);
    assert.equal(store.memory.compactedThrough(first.conversationKey), undefined);
    assert.equal(requests.length, 1);
    assert.equal(requests[0]!.messages?.length, 41);
    assert.match(JSON.stringify(requests[0]!.messages), /第 1 条正常群聊/);

    for (let i = 42; i <= 48; i++) {
      const frame = event(i, `超长讨论段落 ${i}：${"技术细节上下文记录".repeat(70)}`, false);
      frame.payload.message.sentAt = `2026-01-01T06:0${i - 40}:00Z`;
      store.archive.ingest("mock", frame);
    }
    platform.receive("mock", event(49, "继续聊", true));
    await platform.idle();
    assert.equal(attempts, 2);
    assert.equal(store.memory.compactedThrough(first.conversationKey), undefined);

    platform.receive("mock", event(50, "再聊一句", true));
    await platform.idle();
    assert.equal(attempts, 3);
    assert.ok(store.memory.compactedThrough(first.conversationKey));
    assert.ok(store.archive.messageById(first.conversationKey, first.id));

    platform.receive("mock", event(51, "验证压缩后上下文", true));
    await platform.idle();
    const latestReq = requests.at(-1)!;
    assert.match(latestReq.context!, /长上下文压缩/);
    assert.doesNotMatch(JSON.stringify(latestReq.messages), /第 1 条正常群聊/);
    assert.match(JSON.stringify(latestReq.messages), /超长讨论段落 48/);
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
      return items.length
        ? items.map((item) => JSON.stringify(item)).join("\n")
        : '{"action":"skip"}';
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
test("unauthorized or unavailable tool call skips gracefully instead of aborting the Run", async () => {
  let calls = 0;
  let sawUnavailable = false;
  const provider: ModelProvider = {
    id: "mock",
    health: async () => ({ ok: true }),
    async *stream(request) {
      calls++;
      if (calls === 1) {
        yield {
          type: "tool_call",
          call: { id: "unauth-1", name: "sandbox_host_exec", args: { command: "ls" } },
        } as const;
        yield { type: "end", reason: "tool_use" } as const;
        return;
      }
      const toolMsg = request.messages?.find((m) => m.role === "tool");
      if (
        toolMsg &&
        toolMsg.content.includes("unavailable") &&
        toolMsg.content.includes("已跳过")
      ) {
        sawUnavailable = true;
      }
      yield { type: "text_delta", text: "那个工具当前不可用，我先直接帮你总结已有的信息啦~" };
      yield { type: "end", reason: "stop" } as const;
    },
  };
  const { platform, store } = setup(provider);
  try {
    platform.receive("mock", event(1, "帮我查一下"));
    await platform.idle();
    const run = store.runs.list()[0]!;
    assert.equal(run.state, "done");
    assert.equal(sawUnavailable, true);
    assert.match(run.output!, /直接帮你总结/);
    const failedTool = store.executions
      .list(run.id)
      .find((node) => node.name === "sandbox_host_exec");
    assert.equal(failedTool?.state, "failed");
    assert.equal(failedTool?.output, undefined);
  } finally {
    await platform.stop();
    store.close();
  }
});
test("tool allowlist cannot be expanded by a model-generated function call", async () => {
  const provider: ModelProvider = {
    id: "mock",
    health: async () => ({ ok: true }),
    async *stream() {
      yield {
        type: "tool_call",
        call: {
          id: "forged",
          name: "subagent_spawn",
          args: { tier: "fast", mode: "sync", tasks: ["unauthorized"] },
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
        .some((node) => node.agentId === "worker.fast"),
    );
  } finally {
    await platform.stop();
    store.close();
  }
});
test("skills_read deduplicates already-loaded skills within the same agent run", async () => {
  let turn = 0;
  const provider: ModelProvider = {
    id: "mock",
    simulated: true,
    health: async () => ({ ok: true }),
    async *stream(request) {
      if (request.purpose === "guard") {
        yield { type: "text_delta", text: '{"allow":true}' } as const;
        yield { type: "end", reason: "stop" } as const;
        return;
      }
      if (request.purpose !== "synth") {
        yield { type: "text_delta", text: "{}" } as const;
        yield { type: "end", reason: "stop" } as const;
        return;
      }
      turn++;
      if (turn === 1) {
        yield {
          type: "tool_call",
          call: { id: "s1", name: "skills_read", args: { names: ["asking-questions"] } },
        } as const;
        yield { type: "end", reason: "tool_use" } as const;
        return;
      }
      if (turn === 2) {
        yield {
          type: "tool_call",
          call: {
            id: "s2",
            name: "skills_read",
            args: { names: ["asking-questions", "guessing-game"] },
          },
        } as const;
        yield { type: "end", reason: "tool_use" } as const;
        return;
      }
      yield { type: "text_delta", text: "已沿用技能完成回答" } as const;
      yield { type: "end", reason: "stop" } as const;
    },
  };
  const store = new PlatformStore(":memory:");
  const platform = new AgentPlatform(
    store,
    () => new ModelRouter(new Map([["mock", provider]]), defaultModelConfiguration),
    { ready: () => true, send: async () => ({ messageId: "unused" }) },
    "bot",
    () => chatAgent,
  );
  try {
    platform.receive("mock", event(1, "帮我出个选择题"));
    await platform.idle();
    const run = store.runs.list()[0]!;
    assert.equal(run.state, "done");
    const skillNodes = store.executions
      .list(run.id)
      .filter((node) => node.kind === "tool" && node.name === "skills_read");
    assert.equal(skillNodes.length, 2);
    const first = skillNodes[0]!.output as {
      skills: { name: string }[];
      alreadyLoaded?: string[];
    };
    const second = skillNodes[1]!.output as {
      skills: { name: string }[];
      alreadyLoaded?: string[];
      note?: string;
    };
    assert.deepEqual(
      first.skills.map((s) => s.name),
      ["asking-questions"],
    );
    assert.equal(first.alreadyLoaded, undefined);
    // Second call skips duplicate body for asking-questions and returns only newly requested guessing-game.
    assert.deepEqual(
      second.skills.map((s) => s.name),
      ["guessing-game"],
    );
    assert.deepEqual(second.alreadyLoaded, ["asking-questions"]);
    assert.ok(second.note?.includes("alreadyLoaded"));
  } finally {
    await platform.stop();
    store.close();
  }
});
test("persona reference pages are recorded in guideReads and deduplicated across consecutive turns", async () => {
  let callIndex = 0;
  const seenPrompts: string[] = [];
  const provider: ModelProvider = {
    id: "mock",
    simulated: true,
    health: async () => ({ ok: true, latencyMs: 1 }),
    async *stream(request) {
      if (request.purpose === "guard") {
        yield { type: "text_delta", text: '{"allow":true}' } as const;
        yield { type: "end", reason: "stop" } as const;
        return;
      }
      seenPrompts.push(request.cache?.volatileTail ?? "");
      const step = callIndex++;
      if (step === 0) {
        yield {
          type: "tool_call",
          call: {
            id: "ref-1",
            name: "skills_read",
            args: { names: ["system_persona_core/motherly-care"] },
          },
        } as const;
        yield { type: "end", reason: "tool_use" } as const;
        return;
      }
      if (step === 2) {
        yield {
          type: "tool_call",
          call: {
            id: "ref-2",
            name: "skills_read",
            args: { names: ["system_persona_core/motherly-care.md"] },
          },
        } as const;
        yield { type: "end", reason: "tool_use" } as const;
        return;
      }
      yield { type: "text_delta", text: "嗯，我在呢。" } as const;
      yield { type: "end", reason: "stop" } as const;
    },
  };
  const store = new PlatformStore(":memory:");
  const platform = new AgentPlatform(
    store,
    () => new ModelRouter(new Map([["mock", provider]]), defaultModelConfiguration),
    { ready: () => true, send: async () => ({ messageId: "unused" }) },
    "bot",
    () => ({ ...chatAgent, persona: DEFAULT_CHAT_PERSONA }),
  );
  try {
    platform.receive("mock", event(1, "妈妈"));
    await platform.idle();
    const firstRun = store.runs.list()[0]!;
    assert.equal(firstRun.state, "done", firstRun.error ?? JSON.stringify(firstRun));
    assert.ok(firstRun.guideReads?.names.length === 1);
    assert.match(
      firstRun.guideReads!.names[0]!,
      /^system_persona_core\/motherly-care\.md@[a-f0-9]{8}$/,
    );

    platform.receive("mock", event(2, "妈妈"));
    await platform.idle();
    const secondRun = store.runs.list().find((r) => r.id !== firstRun.id)!;
    assert.equal(secondRun.state, "done");
    const secondCallNode = store.executions
      .list(secondRun.id)
      .find((node) => node.kind === "tool" && node.name === "skills_read");
    const secondOutput = secondCallNode?.output as {
      references: unknown[];
      alreadyLoaded?: string[];
    };
    assert.equal(secondOutput.references.length, 0);
    assert.deepEqual(secondOutput.alreadyLoaded, ["system_persona_core/motherly-care.md"]);
    assert.ok(seenPrompts[2]?.includes("近期已读语感页：system_persona_core/motherly-care.md"));
    assert.ok(!seenPrompts[2]?.includes("请根据上下文自行选择语感页"));
  } finally {
    await platform.stop();
    store.close();
  }
});
test("compactForModelSwitch uses the previous router model and skips tiny conversations", async () => {
  const store = new PlatformStore(":memory:");
  let oldCalls = 0;
  let newCalls = 0;
  const oldProvider: ModelProvider = {
    id: "old-prov",
    simulated: false,
    health: async () => ({ ok: true, latencyMs: 1 }),
    async *stream() {
      oldCalls++;
      yield {
        type: "text_delta",
        text: JSON.stringify({
          kind: "summary",
          slot: "历史摘要",
          content: "已完成旧会话摘要压缩",
        }),
      } as const;
      yield { type: "end", reason: "stop" } as const;
    },
  };
  const newProvider: ModelProvider = {
    id: "new-prov",
    simulated: false,
    health: async () => ({ ok: true, latencyMs: 1 }),
    async *stream() {
      newCalls++;
      yield { type: "text_delta", text: "should not be called" } as const;
      yield { type: "end", reason: "stop" } as const;
    },
  };
  const oldConfig = {
    mockDelayMs: 0,
    models: [
      {
        modelId: "old-model",
        providerId: "old-prov",
        remoteModelId: "old-model",
        description: "old model",
        contextWindow: 128_000,
      },
    ],
    routes: { synth: ["old-model"], memory: ["old-model"] },
  };
  const newConfig = {
    mockDelayMs: 0,
    models: [
      {
        modelId: "new-model",
        providerId: "new-prov",
        remoteModelId: "new-model",
        description: "new model",
        contextWindow: 128_000,
      },
    ],
    routes: { synth: ["new-model"], memory: ["new-model"] },
  };
  const oldRouter = new ModelRouter(new Map([["old-prov", oldProvider]]), oldConfig);
  const newRouter = new ModelRouter(new Map([["new-prov", newProvider]]), newConfig);
  const platform = new AgentPlatform(
    store,
    () => newRouter,
    { ready: () => true, send: async () => ({ messageId: "unused" }) },
    "bot",
    () => chatAgent,
  );
  try {
    // Active conversation with 6 messages (eligible for compacting older 4, keeping 2).
    for (let seq = 1; seq <= 6; seq++) {
      store.archive.ingest("mock", {
        v: 1,
        kind: "event",
        seq,
        ts: new Date().toISOString(),
        payload: {
          type: "message.created",
          self: false,
          message: {
            messageId: `sw-msg-${seq}`,
            conversation: {
              platform: "mock",
              conversationId: "active-chat",
              kind: "group",
              name: "active-chat",
            },
            sender: { platform: "mock", userId: "Alice", nickname: "Alice" },
            segments: [{ type: "text", text: `第 ${seq} 条测试消息，包含足够的上下文内容。` }],
            sentAt: new Date().toISOString(),
          },
        },
      });
    }
    // Tiny conversation with 1 message (should be skipped).
    store.archive.ingest("mock", {
      v: 1,
      kind: "event",
      seq: 7,
      ts: new Date().toISOString(),
      payload: {
        type: "message.created",
        self: false,
        message: {
          messageId: "sw-tiny-msg-1",
          conversation: {
            platform: "mock",
            conversationId: "tiny-chat",
            kind: "group",
            name: "tiny-chat",
          },
          sender: { platform: "mock", userId: "Alice", nickname: "Alice" },
          segments: [{ type: "text", text: "你好" }],
          sentAt: new Date().toISOString(),
        },
      },
    });
    // Rapid A -> B -> A within debounce window cancels compaction completely.
    platform.compactForModelSwitch(oldRouter, {
      fromModelId: "old-model",
      toModelId: "new-model",
      debounceMs: 40,
    });
    platform.compactForModelSwitch(newRouter, {
      fromModelId: "new-model",
      toModelId: "old-model",
      debounceMs: 40,
    });
    await new Promise((r) => setTimeout(r, 80));
    await platform.idle();
    assert.equal(oldCalls, 0);
    assert.equal(newCalls, 0);

    // Rapid A -> B -> C keeps original warm model A and triggers only once with toModelId=C.
    platform.compactForModelSwitch(oldRouter, {
      fromModelId: "old-model",
      toModelId: "new-model",
      debounceMs: 40,
    });
    platform.compactForModelSwitch(newRouter, {
      fromModelId: "new-model",
      toModelId: "third-model",
      debounceMs: 40,
    });
    await new Promise((r) => setTimeout(r, 80));
    await platform.idle();
    assert.equal(oldCalls, 1);
    assert.equal(newCalls, 0);
    const audits = store.settings.auditEvents() as {
      kind: string;
      data: { fromModelId?: string; toModelId?: string };
    }[];
    const scheduled = audits.find((e) => e.kind === "model.switch.compact_scheduled");
    assert.equal(scheduled?.data.fromModelId, "old-model");
    assert.equal(scheduled?.data.toModelId, "third-model");
    assert.ok(audits.some((e) => e.kind === "model.switch.compact_done"));
    const activeKey = store.archive.conversations().find((c) => c.externalId === "active-chat")!.id;
    assert.ok(store.memory.compactedThrough(activeKey));
  } finally {
    await platform.stop();
    store.close();
  }
});
test("setIngestPausedCheck archives and acks incoming messages without invoking the model", async () => {
  const store = new PlatformStore(":memory:");
  let calls = 0;
  const provider: ModelProvider = {
    id: "mock",
    simulated: true,
    health: async () => ({ ok: true, latencyMs: 1 }),
    async *stream() {
      calls++;
      yield { type: "text_delta", text: "ok" } as const;
      yield { type: "end", reason: "stop" } as const;
    },
  };
  let paused = true;
  const platform = new AgentPlatform(
    store,
    () => new ModelRouter(new Map([["mock", provider]]), defaultModelConfiguration),
    { ready: () => true, send: async () => ({ messageId: "unused" }) },
    "bot",
    () => chatAgent,
  );
  platform.setIngestPausedCheck(() => paused);
  try {
    const ack1 = platform.receive("mock", event(1, "第一条"));
    await platform.idle();
    assert.equal(ack1, 1);
    assert.equal(calls, 0);
    assert.equal(store.runs.list().length, 0);
    assert.equal(store.archive.conversations().length, 1);

    paused = false;
    const ack2 = platform.receive("mock", event(2, "第二条"));
    await platform.idle();
    assert.equal(ack2, 2);
    assert.ok(calls >= 1);
    assert.equal(store.runs.list().length, 1);
  } finally {
    await platform.stop();
    store.close();
  }
});
test("PayloadRefTable compacts repetitive tool output and auto-expands $rN in follow-up tool args and final output", async () => {
  const receivedUrls: string[] = [];
  const demoTools: ToolCatalogEntry[] = [
    {
      contract: {
        name: "demo_list_links",
        description: "List repetitive release links",
        requiredRole: "member",
        risk: "read",
        sideEffects: false,
        idempotent: true,
        scope: "conversation",
        timeoutMs: 5_000,
        category: "builtin",
      },
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      assigned: true,
      bind: () => ({
        contract: {
          name: "demo_list_links",
          description: "List repetitive release links",
          requiredRole: "member",
          risk: "read",
          sideEffects: false,
          idempotent: true,
          scope: "conversation",
          timeoutMs: 5_000,
          category: "builtin",
        },
        inputSchema: { type: "object", properties: {}, additionalProperties: false },
        parseInput: (input) => input,
        handler: async () => ({
          links: [
            "https://github.com/PVPGOOD/agent-platform/releases/tag/v0.9.0",
            "https://github.com/PVPGOOD/agent-platform/releases/tag/v0.8.0",
            "https://github.com/PVPGOOD/agent-platform/releases/tag/v0.7.0",
            "https://github.com/PVPGOOD/agent-platform/releases/tag/v0.6.1",
            "https://github.com/PVPGOOD/agent-platform/releases/tag/v0.6.0",
            "https://github.com/PVPGOOD/agent-platform/blob/main/deploy/README.md",
            "https://github.com/PVPGOOD/agent-platform/blob/main/CHANGELOG.md",
            "https://github.com/PVPGOOD/agent-platform/blob/main/README.md",
            "https://github.com/PVPGOOD/agent-platform/blob/main/AGENTS.md",
            "https://github.com/PVPGOOD/agent-platform/blob/main/package.json",
          ],
        }),
      }),
    },
    {
      contract: {
        name: "demo_open_link",
        description: "Open a URL",
        requiredRole: "member",
        risk: "read",
        sideEffects: false,
        idempotent: true,
        scope: "conversation",
        timeoutMs: 5_000,
        category: "builtin",
      },
      inputSchema: {
        type: "object",
        properties: { url: { type: "string" } },
        required: ["url"],
        additionalProperties: false,
      },
      assigned: true,
      bind: () => ({
        contract: {
          name: "demo_open_link",
          description: "Open a URL",
          requiredRole: "member",
          risk: "read",
          sideEffects: false,
          idempotent: true,
          scope: "conversation",
          timeoutMs: 5_000,
          category: "builtin",
        },
        inputSchema: {
          type: "object",
          properties: { url: { type: "string" } },
          required: ["url"],
          additionalProperties: false,
        },
        parseInput: (input) => input as { url: string },
        handler: async (input) => {
          receivedUrls.push((input as { url: string }).url);
          return { ok: true };
        },
      }),
    },
  ];

  let turn = 0;
  let capturedRef = "";
  const provider: ModelProvider = {
    id: "mock",
    simulated: true,
    health: async () => ({ ok: true }),
    async *stream(request) {
      if (request.purpose === "guard") {
        yield { type: "text_delta", text: '{"allow":true}' } as const;
        yield { type: "end", reason: "stop" } as const;
        return;
      }
      if (request.purpose !== "synth") {
        yield { type: "text_delta", text: "{}" } as const;
        yield { type: "end", reason: "stop" } as const;
        return;
      }
      turn++;
      if (turn === 1) {
        yield {
          type: "tool_call",
          call: { id: "c1", name: "demo_list_links", args: {} },
        } as const;
        yield { type: "end", reason: "tool_use" } as const;
        return;
      }
      if (turn === 2) {
        const toolMsg = request.messages?.filter((m) => m.role === "tool").at(-1)?.content ?? "{}";
        const parsed = JSON.parse(toolMsg) as { refs?: Record<string, string>; links?: string[] };
        assert.ok(parsed.refs && Object.keys(parsed.refs).length >= 1);
        capturedRef = Object.entries(parsed.refs).find(
          ([, v]) => v === "https://github.com/PVPGOOD/agent-platform",
        )![0];
        // Model directly passes compacted $rN token into follow-up tool call.
        yield {
          type: "tool_call",
          call: {
            id: "c2",
            name: "demo_open_link",
            args: { url: `${capturedRef}/blob/main/README.md` },
          },
        } as const;
        yield { type: "end", reason: "tool_use" } as const;
        return;
      }
      // Model also emits compacted $rN in its own reply to save output tokens.
      yield {
        type: "text_delta",
        text: `最新版本见 ${capturedRef}/releases/tag/v0.9.0`,
      } as const;
      yield { type: "end", reason: "stop" } as const;
    },
  };

  const store = new PlatformStore(":memory:");
  const platform = new AgentPlatform(
    store,
    () => new ModelRouter(new Map([["mock", provider]]), defaultModelConfiguration),
    { ready: () => true, send: async () => ({ messageId: "unused" }) },
    "bot",
    () => ({
      ...chatAgent,
      allowedTools: [...chatAgent.allowedTools, "demo_list_links", "demo_open_link"],
    }),
    (id) => [...agentToolCatalog(id), ...demoTools],
  );
  try {
    platform.receive("mock", event(1, "列出仓库链接并打开 README"));
    await platform.idle();
    const run = store.runs.list()[0]!;
    assert.equal(run.state, "done", run.error);
    assert.deepEqual(receivedUrls, [
      "https://github.com/PVPGOOD/agent-platform/blob/main/README.md",
    ]);
    assert.equal(
      run.output,
      "最新版本见 https://github.com/PVPGOOD/agent-platform/releases/tag/v0.9.0",
    );
  } finally {
    await platform.stop();
    store.close();
  }
});
