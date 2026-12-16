import assert from "node:assert/strict";
import test from "node:test";
import {
  AgentPlatform,
  agentToolCatalog,
  assembleContext,
  buildConversationDecay,
  computeDecay,
  partitionGroupHistory,
  scoreAndSortMemory,
} from "@agent-platform/core";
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
  // Alice's recent active dialogue with the bot is preserved in Zone 2 (activeThread) so Bob can join seamlessly.
  assert.ok(
    partitionedForBob.activeThread.some(
      (e) => e.speaker === "alice" && e.text.includes("问个问题"),
    ),
  );
  assert.ok(
    partitionedForBob.activeThread.some(
      (e) =>
        e.role === "assistant" && e.replyTo === "alice" && e.text.includes("第二段续发给 Alice"),
    ),
  );
});

test("three-zone partitionGroupHistory preserves full active bot thread for joining newcomer while isolating side chatter", () => {
  const conv = { platform: "mock", conversationId: "g2", kind: "group" as const, name: "g2" };
  const makeMsg = (
    id: string,
    extId: string,
    self: boolean,
    userId: string,
    nickname: string,
    text: string,
    sentAt: string,
    mentionBot = false,
    quoteId?: string,
  ): ArchivedMessage => ({
    id,
    connectorId: "mock",
    conversationKey: "mock:g2",
    self,
    receivedAt: sentAt,
    message: {
      messageId: extId,
      conversation: conv,
      sender: { platform: "mock", userId, nickname },
      segments: [
        ...(quoteId ? [{ type: "quote" as const, messageId: quoteId }] : []),
        ...(mentionBot
          ? [
              {
                type: "mention" as const,
                user: { platform: "mock", userId: "bot", nickname: "Bot" },
              },
            ]
          : []),
        { type: "text" as const, text },
      ],
      sentAt,
    },
  });

  const longReply =
    "单机部署建议直接上 SQLite WAL 模式，因为零额外进程且读写并发够用；但如果你未来计划多实例共享同一份数据库文件，就需要提前切到 PostgreSQL 避免跨主机文件锁冲突。".repeat(
      2,
    );
  const oldMsg = makeMsg(
    "0",
    "e0",
    false,
    "alice",
    "小明",
    "半小时前的旧话题",
    "2026-12-16T01:00:00.000Z",
    true,
  );
  const oldReply = makeMsg(
    "0r",
    "e0r",
    true,
    "bot",
    "Bot",
    "半小时前的回复",
    "2026-12-16T01:00:05.000Z",
    false,
    "e0",
  );
  const m1 = makeMsg(
    "1",
    "e1",
    false,
    "alice",
    "小明",
    "SQLite WAL 和 Postgres 怎么选？",
    "2026-12-16T01:40:00.000Z",
    true,
  );
  const m2 = makeMsg(
    "2",
    "e2",
    true,
    "bot",
    "Bot",
    longReply,
    "2026-12-16T01:40:10.000Z",
    false,
    "e1",
  );
  const side1 = makeMsg(
    "3",
    "e3",
    false,
    "carol",
    "阿花",
    "晚上吃火锅还是烧烤？",
    "2026-12-16T01:41:00.000Z",
  );
  const side2 = makeMsg(
    "4",
    "e4",
    false,
    "bob",
    "阿强",
    "走呀去吃潮汕牛肉火锅",
    "2026-12-16T01:41:20.000Z",
  );
  const join = makeMsg(
    "5",
    "e5",
    false,
    "bob",
    "阿强",
    "你俩刚才聊的那个方案，多实例是不是扛不住？",
    "2026-12-16T01:42:00.000Z",
    true,
  );

  const part = partitionGroupHistory(
    [oldMsg, oldReply, m1, m2, side1, side2, join],
    join,
    [],
    "bot",
  );
  // Zone 1: Bob's own direct history (does not contain Alice's turns).
  assert.deepEqual(
    part.direct.map((m) => m.id),
    ["4"],
  );
  // Zone 2: Recent active thread between Alice and Bot is preserved UNTRUNCATED (>100 chars), while >15m old thread is excluded.
  assert.equal(part.activeThread.length, 2);
  assert.equal(part.activeThread[0]!.speaker, "小明");
  assert.ok(part.activeThread[1]!.text.length > 150);
  assert.equal(part.activeThread[1]!.replyTo, "小明");
  assert.ok(!part.activeThread.some((e) => e.text.includes("半小时前")));
  // Zone 3: Carol's bystander side chatter stays in ambient, separated from activeThread.
  assert.ok(part.ambient.some((line) => line.includes("阿花") && line.includes("火锅")));
  assert.ok(!part.ambient.some((line) => line.includes("SQLite WAL")));
});

test("topic/question decay weights cool aged threads, suppress nagging, and rank memories by recency", () => {
  const hot = computeDecay({ elapsedMinutes: 1, messagesSince: 1, mentionCount: 1 });
  assert.equal(hot.heat, "hot");
  assert.equal(hot.doNotChase, false);

  const cold = computeDecay({ elapsedMinutes: 45, messagesSince: 20, mentionCount: 2 });
  assert.equal(cold.heat, "cold");
  assert.equal(cold.doNotChase, true);

  const unansweredNag = computeDecay({
    elapsedMinutes: 10,
    messagesSince: 5,
    followUpCount: 1,
    timeHalfLifeMinutes: 10,
    messageHalfLife: 5,
  });
  assert.equal(unansweredNag.doNotChase, true);
  assert.ok(unansweredNag.weight < 0.35);

  // Re-raising a previously discussed topic right now reheats it back to hot.
  const reheated = computeDecay({
    elapsedMinutes: 1,
    messagesSince: 1,
    mentionCount: 4,
    followUpCount: 1,
  });
  assert.equal(reheated.heat, "hot");
  assert.equal(reheated.doNotChase, false);

  const conv = { platform: "mock", conversationId: "g-decay", kind: "group" as const, name: "g" };
  const makeMsg = (
    id: string,
    self: boolean,
    userId: string,
    text: string,
    sentAt: string,
  ): ArchivedMessage => ({
    id,
    connectorId: "mock",
    conversationKey: "mock:g-decay",
    self,
    receivedAt: sentAt,
    message: {
      messageId: id,
      conversation: conv,
      sender: { platform: "mock", userId, nickname: userId },
      segments: [{ type: "text", text }],
      sentAt,
    },
  });

  const history = [
    makeMsg("u1", false, "alice", "刚才 Rust 编译报错了", "2026-12-16T01:00:00.000Z"),
    makeMsg("b1", true, "bot", "把报错日志贴我看看呀？", "2026-12-16T01:00:10.000Z"),
    makeMsg("u2", false, "bob", "中午吃啥", "2026-12-16T01:05:00.000Z"),
    makeMsg("u3", false, "carol", "吃拉面吧", "2026-12-16T01:10:00.000Z"),
    makeMsg("u4", false, "bob", "行，走起", "2026-12-16T01:15:00.000Z"),
    makeMsg("u5", false, "carol", "吃饱回来摸鱼", "2026-12-16T01:25:00.000Z"),
    makeMsg("u6", false, "bob", "下午继续写代码", "2026-12-16T01:30:00.000Z"),
    makeMsg("u7", false, "alice", "晚上好，推荐个下饭番", "2026-12-16T01:40:00.000Z"),
  ];
  const decay = buildConversationDecay(
    history.at(-1)!,
    history,
    [],
    "2026-12-16T01:40:00.000Z",
    "bot",
  );
  assert.ok(decay);
  assert.equal(decay.pendingQuestions.length, 1);
  assert.equal(decay.pendingQuestions[0]!.askedTo, "alice");
  assert.equal(decay.pendingQuestions[0]!.doNotChase, true);
  assert.ok(decay.pendingQuestions[0]!.elapsedMinutes >= 39);
  assert.ok(decay.pendingQuestions[0]!.messagesSince >= 5);

  const store = new PlatformStore(":memory:");
  try {
    const olderEvt = event(1, "我喜欢写 Go", true);
    olderEvt.payload.message.sentAt = "2026-06-01T00:00:00.000Z";
    const newerEvt = event(2, "我最近主力写 TypeScript", true);
    newerEvt.payload.message.sentAt = "2026-12-16T01:00:00.000Z";
    const mOld = store.archive.ingest("mock", olderEvt)!;
    const mNew = store.archive.ingest("mock", newerEvt)!;
    store.memory.capture(mOld, "profile", "旧语言", "写 Go", [mOld.id]);
    store.memory.capture(mNew, "profile", "主力语言", "写 TypeScript", [mNew.id]);
    const recalled = store.memory
      .recall(mNew)
      .map((item) =>
        item.slot === "旧语言" ? { ...item, validFrom: "2026-06-01T00:00:00.000Z" } : item,
      );
    const ranked = scoreAndSortMemory(recalled, "2026-12-16T01:40:00.000Z", [mOld, mNew]);
    assert.equal(ranked[0]!.slot, "主力语言");
    assert.ok(ranked[0]!.weight > ranked[1]!.weight);
    assert.ok(ranked[1]!.weight >= 0.15);

    const assembled = JSON.parse(
      assembleContext(
        mNew,
        [mOld, mNew],
        "member",
        [],
        recalled,
        undefined,
        "bot",
        [],
        undefined,
        [],
      ),
    ) as { memory?: Array<{ slot: string; weight: number; heat: string }> };
    assert.equal(assembled.memory?.[0]?.slot, "主力语言");
    assert.equal(typeof assembled.memory?.[0]?.weight, "number");
  } finally {
    store.close();
  }
});

test("structured compact preserves speaker viewpoints and memory_recall re-reads linked compacted archive messages", async () => {
  const store = new PlatformStore(":memory:");
  const provider: ModelProvider = {
    id: "mock",
    simulated: true,
    async health() {
      return { ok: true };
    },
    async *stream(request: ModelRequest) {
      if (request.purpose === "memory" || request.system.includes("会话压缩")) {
        const parsed = JSON.parse(request.input) as { messages: Array<{ id: string }> };
        const ids = parsed.messages.map((m) => m.id);
        yield {
          type: "text_delta",
          text: JSON.stringify({
            items: [
              {
                kind: "summary",
                slot: "话题：缓存与存储选型",
                content:
                  "阿梨提议上 Redis 便于扩展；老陈主张单机先用 SQLite WAL 省运维；小周赞成 SQLite WAL 但提醒冷备方案未定。",
                evidence: [ids[0]!, ids.at(-1)!],
              },
            ],
          }),
        };
      } else {
        yield { type: "text_delta", text: "收到" };
      }
      yield { type: "end", reason: "stop" };
    },
  };
  const platform = new AgentPlatform(
    store,
    () => new ModelRouter(new Map([["mock", provider]]), defaultModelConfiguration),
    { ready: () => true, send: async () => ({ messageId: crypto.randomUUID() }) },
  );
  try {
    const e1 = event(1, "阿梨：要不要直接上 Redis 做缓存？", false);
    e1.payload.message.sender = { platform: "mock", userId: "alice", nickname: "阿梨" };
    const e2 = event(2, "老陈：单机先用 SQLite WAL 就够了", false);
    e2.payload.message.sender = { platform: "mock", userId: "bob", nickname: "老陈" };
    const e3 = event(3, "小周：同意 SQLite WAL，冷备策略之后再定", false);
    e3.payload.message.sender = { platform: "mock", userId: "charlie", nickname: "小周" };
    const e4 = event(4, "最新一条触发压缩的消息", false);
    e4.payload.message.sender = { platform: "mock", userId: "alice", nickname: "阿梨" };
    const m1 = store.archive.ingest("mock", e1)!;
    store.archive.ingest("mock", e2);
    const m3 = store.archive.ingest("mock", e3)!;
    const m4 = store.archive.ingest("mock", e4)!;

    const result = await platform.compactConversation(
      m4.conversationKey,
      m4.id,
      new AbortController().signal,
      { keepRecent: 0 },
    );
    assert.equal(result.compacted, true);
    assert.equal(result.compactedMessages, 3);
    assert.equal(result.summaries.length, 1);
    // Deterministic span header preserves message count & speaker list.
    assert.match(result.summaries[0]!.content, /3条/);
    assert.match(result.summaries[0]!.content, /阿梨/);
    assert.match(result.summaries[0]!.content, /老陈/);

    // memory.search returns evidenceIds and archive.messagesBetween retrieves original compacted messages.
    const hits = store.memory.search(m4.conversationKey, "mock:alice", "SQLite 备份", 10, true);
    assert.equal(hits.length, 1);
    assert.ok(hits[0]!.evidenceIds.includes(m1.id));
    assert.ok(hits[0]!.evidenceIds.includes(m3.id));

    const linked = store.archive.messagesBetween(
      m4.conversationKey,
      hits[0]!.evidenceIds[0]!,
      hits[0]!.evidenceIds.at(-1)!,
      20,
    );
    assert.equal(linked.length, 3);
    assert.match(
      linked[1]!.message.segments[0]!.type === "text" ? linked[1]!.message.segments[0]!.text : "",
      /SQLite WAL/,
    );
  } finally {
    await platform.stop();
    store.close();
  }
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
  let permissionErrorSeen = "";
  let memberSawHostExec = false;
  let ownerSawHostExec = false;
  let hostExecRanAsMember = false;
  let hostExecRan = false;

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
  const ownerExecTool: ToolCatalogEntry = {
    ...fakeSandboxTool,
    contract: {
      ...fakeSandboxTool.contract,
      name: "sandbox_host_exec",
      requiredRole: "owner",
      risk: "write",
      sideEffects: true,
    },
    bind() {
      return {
        contract: this.contract,
        parseInput: (input) => input,
        handler: async () => {
          hostExecRan = true;
          return {};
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
          memberSawHostExec = request.tools.some((t) => t.name === "sandbox_host_exec");
          yield {
            type: "tool_call",
            call: { id: "c1", name: "sandbox_exec", args: { command: "ls" } },
          };
        } else if (toolMsgs.length === 1) {
          failErrorSeen = toolMsgs.at(-1)?.content ?? "";
          yield {
            type: "tool_call",
            call: { id: "denied", name: "sandbox_host_exec", args: { command: "ls" } },
          };
        } else if (toolMsgs.length === 2) {
          permissionErrorSeen = toolMsgs.at(-1)?.content ?? "";
          hostExecRanAsMember = hostExecRan;
          const { platform, userId } = event(2).payload.message.sender;
          store.settings.setRole(platform, userId, "owner");
          yield {
            type: "tool_call",
            call: { id: "promoted", name: "sandbox_host_exec", args: { command: "pwd" } },
          };
        } else {
          ownerSawHostExec = request.tools.some((t) => t.name === "sandbox_host_exec");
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
        ? [fakeSearchTool, fakeSandboxTool, fakeSandboxWriteTool, ownerExecTool]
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
    assert.equal(memberSawHostExec, false);
    assert.equal(hostExecRanAsMember, false);
    assert.equal(hostExecRan, true);
    assert.equal(ownerSawHostExec, true);
    assert.match(permissionErrorSeen, /permission_denied/);
    assert.match(permissionErrorSeen, /需要平台角色 owner.*平台角色为 member/);
    assert.equal(store.runs.list()[0]!.state, "done");
  } finally {
    await platform.stop();
    store.close();
  }
});

test("upgrading persona or skills contract auto-compacts prior conversation before loading new contract", async () => {
  const store = new PlatformStore(":memory:");
  let activeInstruction = "旧版契约 v1：旧人设与旧规则";
  const seenMainRequests: ModelRequest[] = [];
  let compactCalls = 0;

  const provider: ModelProvider = {
    id: "mock",
    simulated: true,
    async health() {
      return { ok: true };
    },
    async *stream(request: ModelRequest) {
      if (request.purpose === "memory" || request.system.includes("会话压缩")) {
        compactCalls++;
        const parsed = JSON.parse(request.input) as { messages: Array<{ id: string }> };
        const ids = parsed.messages.map((m) => m.id);
        yield {
          type: "text_delta",
          text: JSON.stringify({
            items: [
              {
                kind: "summary",
                slot: "话题：升级前对话",
                content: "升级前用户聊了部署方案，准备用 SQLite WAL。",
                evidence: [ids[0]!, ids.at(-1)!],
              },
            ],
          }),
        };
      } else {
        seenMainRequests.push(request);
        yield { type: "text_delta", text: "收到，按新契约回复啦~" };
      }
      yield { type: "end", reason: "stop" };
    },
  };

  const platform = new AgentPlatform(
    store,
    () => new ModelRouter(new Map([["mock", provider]]), defaultModelConfiguration),
    { ready: () => true, send: async () => ({ messageId: crypto.randomUUID() }) },
    "bot",
    () => ({
      id: "chat.main",
      domain: "chat",
      purpose: "synth",
      instruction: activeInstruction,
      allowedTools: [],
      budget: { wallMs: 30_000, maxOutputTokens: 1024, maxOutputCharacters: 4000 },
    }),
  );

  try {
    // Turn 1 under contract v1.
    platform.receive("mock", event(1, "先聊下部署方案，准备用 SQLite WAL", true));
    await platform.idle();
    assert.equal(compactCalls, 0);

    // Upgrade contract (simulating skills/persona update in a new release).
    activeInstruction = "新版契约 v2：全新第一人称与纯文本规范";
    seenMainRequests.length = 0;

    // Turn 2 under contract v2 must auto-compact Turn 1 BEFORE loading active history!
    platform.receive("mock", event(2, "继续聊聊后面的计划", true));
    await platform.idle();
    assert.equal(compactCalls, 1);
    assert.equal(seenMainRequests.length, 1);
    const req = seenMainRequests[0]!;
    assert.equal(req.system, activeInstruction);
    assert.doesNotMatch(JSON.stringify(req.messages), /先聊下部署方案/);
    assert.match(req.context!, /话题：升级前对话/);
    const latestRun = store.runs.list()[0]!;
    assert.ok(latestRun.trace.some((t) => t.stage === "contract.upgraded"));
  } finally {
    await platform.stop();
    store.close();
  }
});
