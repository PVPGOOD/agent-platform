import assert from "node:assert/strict";
import test from "node:test";
import { AgentPlatform, agentToolCatalog, partitionGroupHistory } from "@agent-platform/core";
import {
  defaultModelConfiguration,
  ModelRouter,
  type ModelProvider,
  type ModelRequest,
} from "@agent-platform/models";
import { PlatformStore, type ArchivedMessage } from "@agent-platform/store";
import type { ToolCatalogEntry } from "@agent-platform/tools";
import { event } from "./helpers.js";

test("research_search and research_read isolate records per conversation, hide internal envelope, and support grep", () => {
  const store = new PlatformStore(":memory:");
  try {
    const recA = store.research.record({
      conversationKey: "mock:group-a",
      runId: "run-secret-a",
      tool: "web_fetch",
      args: { url: "https://example.org/outage" },
      result: {
        url: "https://example.org/outage",
        content:
          "Intro line\nCurrently that limit is set to 200 features.\nRecovered at 17:06 UTC.",
      },
    });
    store.research.record({
      conversationKey: "mock:group-b",
      runId: "run-b",
      tool: "web_search",
      args: { query: "weather" },
      result: { query: "weather", results: [{ title: "Sunny", snippet: "25C" }] },
    });

    // Conversation B cannot search or read Conversation A's research record.
    assert.deepEqual(
      store.research.search({ conversationKey: "mock:group-b", query: "outage" }),
      [],
    );
    const crossRead = store.research.read({
      recordId: recA.recordId,
      conversationKey: "mock:group-b",
    });
    assert.ok("error" in crossRead);
    assert.match(crossRead.error, /找不到本地研究记录/);

    // Conversation A reads its own record without leaking envelope metadata (conversationKey/runId).
    const ownRead = store.research.read({
      recordId: recA.recordId,
      conversationKey: "mock:group-a",
    });
    assert.ok("content" in ownRead);
    assert.doesNotMatch(ownRead.content, /conversationKey|run-secret-a/);
    assert.match(ownRead.content, /limit is set to 200/);

    // Mixed-language multi-term search falls back to OR so English records match Chinese+English queries.
    const mixedHits = store.research.search({
      conversationKey: "mock:group-a",
      query: "outage 特征文件 上限",
    });
    assert.equal(mixedHits.length, 1);
    assert.equal(mixedHits[0]!.recordId, recA.recordId);

    // Grep pinpoints matching lines directly in one call.
    const grepped = store.research.read({
      recordId: recA.recordId,
      conversationKey: "mock:group-a",
      grep: "200 features",
    });
    assert.ok("matches" in grepped);
    assert.equal(grepped.totalMatches, 1);
    assert.match(grepped.matches[0]!.text, /200 features/);
  } finally {
    store.close();
  }
});

test("memory recall and search block private DM memories from leaking into group chats", () => {
  const store = new PlatformStore(":memory:");
  try {
    const dmEvt = event(1, "我秘密在面试星河量子实验室", false);
    dmEvt.payload.message.conversation = {
      platform: "mock",
      conversationId: "dm-alice",
      kind: "private",
      name: "Alice DM",
    };
    dmEvt.payload.message.sender = { platform: "mock", userId: "alice", nickname: "Alice" };
    const dmMsg = store.archive.ingest("mock", dmEvt)!;

    const grp1Evt = event(2, "我平时主要写 TypeScript", true);
    grp1Evt.payload.message.conversation = {
      platform: "mock",
      conversationId: "group-1",
      kind: "group",
      name: "Group 1",
    };
    grp1Evt.payload.message.sender = { platform: "mock", userId: "alice", nickname: "Alice" };
    const grp1Msg = store.archive.ingest("mock", grp1Evt)!;

    const grp2Evt = event(3, "大家好呀", true);
    grp2Evt.payload.message.conversation = {
      platform: "mock",
      conversationId: "group-2",
      kind: "group",
      name: "Group 2",
    };
    grp2Evt.payload.message.sender = { platform: "mock", userId: "alice", nickname: "Alice" };
    const grp2Msg = store.archive.ingest("mock", grp2Evt)!;

    assert.equal(
      store.memory.capture(dmMsg, "profile", "秘密面试", "正在面试星河量子实验室", [dmMsg.id]),
      true,
    );
    assert.equal(
      store.memory.capture(grp1Msg, "profile", "技术栈", "主力使用 TypeScript", [grp1Msg.id]),
      true,
    );

    // Group 2 recalls Alice's public group profile, NEVER her private DM profile.
    const groupRecall = store.memory.recall(grp2Msg);
    assert.ok(groupRecall.some((item) => item.slot === "技术栈"));
    assert.ok(!groupRecall.some((item) => item.slot === "秘密面试"));

    // Group 2 memory_recall search (excludePrivateOther=true) also blocks DM memories.
    const groupSearch = store.memory.search(
      grp2Msg.conversationKey,
      "mock:alice",
      "星河量子",
      10,
      true,
    );
    assert.deepEqual(groupSearch, []);

    // Inside Alice's private DM, she still recalls both her DM memory and group memory.
    const dmRecall = store.memory.recall(dmMsg);
    assert.ok(dmRecall.some((item) => item.slot === "秘密面试"));
    assert.ok(dmRecall.some((item) => item.slot === "技术栈"));
  } finally {
    store.close();
  }
});

test("partitionGroupHistory keeps unquoted multi-bubble continuation replies with the original speaker", () => {
  const conv = { platform: "mock", conversationId: "g1", kind: "group" as const, name: "g1" };
  const makeMsg = (
    id: string,
    extId: string,
    self: boolean,
    userId: string,
    text: string,
    sentAt: string,
    quoteId?: string,
  ): ArchivedMessage => ({
    id,
    connectorId: "mock",
    conversationKey: "mock:g1",
    self,
    receivedAt: sentAt,
    message: {
      messageId: extId,
      conversation: conv,
      sender: { platform: "mock", userId, nickname: userId },
      segments: [
        ...(quoteId ? [{ type: "quote" as const, messageId: quoteId }] : []),
        { type: "text" as const, text },
      ],
      sentAt,
    },
  });

  const m1 = makeMsg("1", "e1", false, "alice", "问个问题", "2026-12-16T01:00:00.000Z");
  const m2 = makeMsg(
    "2",
    "e2",
    true,
    "bot",
    "第一段回复给 Alice",
    "2026-12-16T01:00:02.000Z",
    "e1",
  );
  // Bob speaks while bot is sending bubble 2 to Alice.
  const m3 = makeMsg("3", "e3", false, "bob", "路过插一句", "2026-12-16T01:00:03.000Z");
  const m4 = makeMsg("4", "e4", true, "bot", "第二段续发给 Alice", "2026-12-16T01:00:04.000Z");
  const currentBob = makeMsg("5", "e5", false, "bob", "那我问你个事", "2026-12-16T01:00:10.000Z");

  const partitionedForBob = partitionGroupHistory(
    [m1, m2, m3, m4, currentBob],
    currentBob,
    [],
    "bot",
  );
  // Neither bubble 1 nor unquoted bubble 2 addressed to Alice should pollute Bob's direct history.
  assert.ok(!partitionedForBob.direct.some((m) => m.id === "2" || m.id === "4"));
  assert.ok(partitionedForBob.direct.some((m) => m.id === "3"));
});

test("specialist tool category boundary, non-offloaded delegate output, and graceful duplicate/error handling", async () => {
  const store = new PlatformStore(":memory:");
  const fakeSandboxWriteTool: ToolCatalogEntry = {
    assigned: true,
    contract: {
      name: "sandbox_git_pr",
      description: "fake sandbox write tool",
      requiredRole: "admin",
      risk: "write",
      scope: "conversation",
      idempotent: false,
      sideEffects: true,
      timeoutMs: 5_000,
      category: "sandbox",
    },
    bind() {
      return {
        contract: this.contract,
        parseInput: (input) => input,
        handler: async () => ({}),
      };
    },
  };

  let researchSawTools: string[] = [];
  let delegateResultSeen = "";
  let duplicateErrorSeen = "";
  let failErrorSeen = "";

  const fakeSandboxTool: ToolCatalogEntry = {
    assigned: true,
    contract: {
      name: "sandbox_exec",
      description: "sandbox exec",
      requiredRole: "member",
      risk: "read",
      scope: "conversation",
      idempotent: false,
      sideEffects: false,
      timeoutMs: 5_000,
      category: "sandbox",
    },
    bind() {
      return {
        contract: this.contract,
        parseInput: (input) => input,
        handler: async () => {
          const err = new Error("spawn docker ENOENT") as NodeJS.ErrnoException;
          err.code = "ENOENT";
          throw err;
        },
      };
    },
  };
  const fakeSearchTool: ToolCatalogEntry = {
    assigned: true,
    contract: {
      name: "web_search",
      description: "web search",
      requiredRole: "member",
      risk: "read",
      scope: "conversation",
      idempotent: true,
      sideEffects: false,
      timeoutMs: 5_000,
      category: "research",
    },
    bind() {
      return {
        contract: this.contract,
        parseInput: (input) => input,
        handler: async () => ({
          results: [{ title: "Big", url: "https://example.org", snippet: "ok" }],
        }),
      };
    },
  };

  const provider: ModelProvider = {
    id: "mock",
    simulated: true,
    async health() {
      return { ok: true };
    },
    async *stream(request: ModelRequest) {
      const toolMsgs = request.messages?.filter(({ role }) => role === "tool") ?? [];
      if (request.purpose === "guard") {
        yield { type: "text_delta", text: '{"allow":true}' };
      } else if (request.purpose === "extract") {
        researchSawTools = request.tools?.map(({ name }) => name) ?? [];
        if (toolMsgs.length === 0) {
          yield {
            type: "tool_call",
            call: { id: "s1", name: "web_search", args: { query: "deep" } },
          };
        } else if (toolMsgs.length === 1) {
          // Intentionally repeat identical tool call once -> should be skipped gracefully, NOT crash run!
          yield {
            type: "tool_call",
            call: { id: "s2", name: "web_search", args: { query: "deep" } },
          };
        } else {
          duplicateErrorSeen = toolMsgs.at(-1)?.content ?? "";
          // Return a bulky 11k report (>8k each, 2 branches >16k offload threshold)
          yield {
            type: "text_delta",
            text: `VERIFIED_FACT ${"详情内容".repeat(2500)} END_MARKER`,
          };
        }
      } else if (request.tools?.some((t) => t.name === "sandbox_exec")) {
        if (toolMsgs.length === 0) {
          yield {
            type: "tool_call",
            call: { id: "c1", name: "sandbox_exec", args: { command: "ls" } },
          };
        } else {
          failErrorSeen = toolMsgs.at(-1)?.content ?? "";
          yield { type: "text_delta", text: "Docker 不可用，已如实停止。" };
        }
      } else if (request.input.includes("沙箱测试")) {
        if (!toolMsgs.length) {
          yield {
            type: "tool_call",
            call: {
              id: "del-code",
              name: "agent_delegate",
              args: { template: "coding", tasks: ["检查沙箱"] },
            },
          };
        } else {
          yield { type: "text_delta", text: "沙箱当前未启动 Docker，已收到提示。" };
        }
      } else {
        if (!toolMsgs.length) {
          yield {
            type: "tool_call",
            call: {
              id: "del-res",
              name: "agent_delegate",
              args: { template: "research", tasks: ["任务A", "任务B"] },
            },
          };
        } else {
          delegateResultSeen = toolMsgs.at(-1)?.content ?? "";
          yield { type: "text_delta", text: "综合完成：已直接读取子任务结论。" };
        }
      }
      yield { type: "end", reason: "stop" };
    },
  };

  const platform = new AgentPlatform(
    store,
    () => new ModelRouter(new Map([["mock", provider]]), defaultModelConfiguration),
    { ready: () => true, send: async () => ({ messageId: crypto.randomUUID() }) },
    "bot",
    undefined,
    // Deliberately pass BOTH sandbox + research tools to both subagents to verify policy filtering!
    (id) => [
      ...agentToolCatalog(id),
      ...(id === "research.agent" || id === "coding.specialist"
        ? [fakeSearchTool, fakeSandboxTool, fakeSandboxWriteTool]
        : []),
    ],
  );

  try {
    platform.receive("mock", event(1, "帮我深度调研一下"));
    await platform.idle();
    // 1. research.agent can use read-only sandbox tools when assigned, but write tools remain blocked.
    assert.ok(researchSawTools.includes("web_search"));
    assert.ok(researchSawTools.includes("sandbox_exec"));
    assert.ok(!researchSawTools.includes("sandbox_git_pr"));
    // 2. Duplicate tool call was skipped cleanly rather than crashing.
    assert.match(duplicateErrorSeen, /已跳过与此前完全相同的重复工具调用/);
    // 3. Large >16KB agent_delegate output was NOT offloaded into an unreadable artifact for chat.main.
    assert.ok(delegateResultSeen.length > 16_000);
    assert.doesNotMatch(delegateResultSeen, /"offloaded":true/);
    assert.match(delegateResultSeen, /VERIFIED_FACT/);

    // 4. coding.specialist receives actionable Docker ENOENT diagnostic instead of opaque error.
    platform.receive("mock", event(2, "帮我做个沙箱测试"));
    await platform.idle();
    assert.match(failErrorSeen, /Docker/);
    assert.equal(store.runs.list()[0]!.state, "done");
  } finally {
    await platform.stop();
    store.close();
  }
});
