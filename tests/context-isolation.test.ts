import assert from "node:assert/strict";
import test from "node:test";
import {
  AgentPlatform,
  agentToolCatalog,
  assembleContext,
  buildConversationDecay,
  computeDecay,
  extractSubagentMemoryCard,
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
    assert.equal(store.research.readPayload(recA.recordId, "mock:group-b"), undefined);
    assert.match(
      JSON.stringify(store.research.readPayload(recA.recordId, "mock:group-a")),
      /17:06/,
    );

    // Research archive is persisted as compact .jsonl by default.
    assert.ok(recA.filePath.endsWith(".jsonl"));

    // Conversation A reads its own record without leaking envelope metadata (conversationKey/runId),
    // and multi-line document payloads expand into real lines for clean startLine..endLine pagination.
    const ownRead = store.research.read({
      recordId: recA.recordId,
      conversationKey: "mock:group-a",
    });
    assert.ok("content" in ownRead);
    assert.doesNotMatch(ownRead.content, /conversationKey|run-secret-a/);
    assert.match(ownRead.content, /limit is set to 200/);
    assert.ok(ownRead.totalLines >= 4);

    const pagedRead = store.research.read({
      recordId: recA.recordId,
      conversationKey: "mock:group-a",
      startLine: 3,
      endLine: 4,
    });
    assert.ok("content" in pagedRead);
    assert.match(pagedRead.content, /Currently that limit is set to 200/);
    assert.match(pagedRead.content, /Recovered at 17:06 UTC/);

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
    ) as {
      memory?: Array<{ slot: string; weight: number; heat: string }>;
      memoryIndex?: Array<{ slot: string; weight: number; heat: string }>;
    };
    const topRanked = assembled.memoryIndex?.[0] ?? assembled.memory?.[0];
    assert.equal(topRanked?.slot, "主力语言");
    assert.equal(typeof topRanked?.weight, "number");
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
        const parsed = JSON.parse(request.input) as { lines: Array<{ ids: string[] }> };
        const ids = parsed.lines.flatMap((line) => line.ids);
        yield {
          type: "text_delta",
          text: JSON.stringify({
            kind: "summary",
            slot: "话题：缓存与存储选型",
            content:
              "阿梨提议上 Redis 便于扩展；老陈主张单机先用 SQLite WAL 省运维；小周赞成 SQLite WAL 但提醒冷备方案未定。",
            evidence: [ids[0]!, ids.at(-1)!],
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
    // Compact v2 stores pure semantic conclusions without duplicated timestamp headers.
    assert.doesNotMatch(result.summaries[0]!.content, /^\[20\d{2}-/);
    assert.match(result.summaries[0]!.content, /阿梨/);
    assert.match(result.summaries[0]!.content, /老陈/);

    // Compact v2 stores structured digests directly in `session_digests` (no memory_items dual-write).
    const digests = store.memory.listDigests(m4.conversationKey, 6);
    assert.equal(digests.length, 1);
    assert.equal(digests[0]!.messageCount, 3);
    assert.ok(digests[0]!.speakers.includes("阿梨"));
    assert.ok(digests[0]!.speakers.includes("老陈"));
    assert.ok(digests[0]!.evidenceIds.includes(m1.id));
    assert.ok(digests[0]!.evidenceIds.includes(m3.id));

    const linked = store.archive.messagesBetween(
      m4.conversationKey,
      digests[0]!.evidenceIds[0]!,
      digests[0]!.evidenceIds.at(-1)!,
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
  let codingProgress = "";
  let inventoryRequest: ModelRequest | undefined;
  let inventoryHandoff = "";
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
        const parsedCtx = request.context
          ? (JSON.parse(request.context) as { availableTools?: Record<string, string[]> })
          : {};
        researchSawTools = Object.entries(parsedCtx.availableTools ?? {}).flatMap(([g, list]) =>
          list.map((m) => `${g}.${m}`),
        );
        // Eager tools[] must only expose core builtin + lazy meta-tools, never raw MCP schemas.
        assert.ok(request.tools?.some((t) => t.name === "tool_call"));
        assert.ok(!request.tools?.some((t) => t.name === "web_search"));
        if (toolMsgs.length === 0) {
          yield {
            type: "tool_call",
            call: {
              id: "s1",
              name: "tool_call",
              args: { tool: "research.web_search", args: { query: "deep" } },
            },
          };
        } else if (toolMsgs.length === 1) {
          // Intentionally repeat identical tool call once -> should be skipped gracefully, NOT crash run!
          yield {
            type: "tool_call",
            call: {
              id: "s2",
              name: "tool_call",
              args: { tool: "research.web_search", args: { query: "deep" } },
            },
          };
        } else {
          duplicateErrorSeen = toolMsgs.at(-1)?.content ?? "";
          // Return a bulky 11k report (>8k each, 2 branches >16k offload threshold)
          yield {
            type: "text_delta",
            text: `VERIFIED_FACT ${"详情内容".repeat(2500)} END_MARKER`,
          };
        }
      } else if (request.input === "只查看根目录") {
        inventoryRequest = request;
        yield { type: "usage", input: 2000, output: 100, cachedInput: 1250 };
        yield { type: "text_delta", text: "目录清单" };
      } else if (request.input.includes("清单检查")) {
        if (!toolMsgs.length)
          yield {
            type: "tool_call",
            call: {
              id: "inventory",
              name: "subagent_spawn",
              args: {
                tier: "heavy",
                mode: "sync",
                toolGroups: ["sandbox"],
                skills: ["workspace-inventory"],
                tasks: ["只查看根目录"],
              },
            },
          };
        else {
          inventoryHandoff = toolMsgs.at(-1)!.content;
          yield { type: "text_delta", text: "收到目录结果" };
        }
      } else if (request.context?.includes('"sandbox":')) {
        const parsedCtx = JSON.parse(request.context) as {
          availableTools?: { sandbox?: string[] };
        };
        if (toolMsgs.length === 0) {
          memberSawHostExec = Boolean(parsedCtx.availableTools?.sandbox?.includes("host_exec"));
          yield {
            type: "tool_call",
            call: {
              id: "c1",
              name: "tool_call",
              args: { tool: "sandbox.exec", args: { command: "ls" } },
            },
          };
        } else if (toolMsgs.length === 1) {
          failErrorSeen = toolMsgs.at(-1)?.content ?? "";
          yield {
            type: "tool_call",
            call: {
              id: "denied",
              name: "tool_call",
              args: { tool: "sandbox.host_exec", args: { command: "ls" } },
            },
          };
        } else if (toolMsgs.length === 2) {
          permissionErrorSeen = toolMsgs.at(-1)?.content ?? "";
          hostExecRanAsMember = hostExecRan;
          const { platform, userId } = event(2).payload.message.sender;
          store.users.setAccountRole(platform, userId, "owner");
          yield {
            type: "tool_call",
            call: {
              id: "promoted",
              name: "tool_call",
              args: { tool: "sandbox.host_exec", args: { command: "pwd" } },
            },
          };
        } else {
          if (toolMsgs.length === 3) {
            assert.ok(request.tools?.some(({ name }) => name === "research_checkpoint"));
            yield {
              type: "tool_call",
              call: {
                id: "coding-note",
                name: "research_checkpoint",
                args: { finding: "容器启动受阻，已核对执行权限" },
              },
            };
          } else {
            ownerSawHostExec = Boolean(parsedCtx.availableTools?.sandbox?.includes("host_exec"));
            yield { type: "text_delta", text: "Docker 不可用，已如实停止。" };
          }
        }
      } else if (request.input.includes("沙箱测试")) {
        if (!toolMsgs.length) {
          yield {
            type: "tool_call",
            call: {
              id: "del-code",
              name: "subagent_spawn",
              args: { tier: "heavy", mode: "sync", tasks: ["检查沙箱"] },
            },
          };
        } else {
          codingProgress = toolMsgs.at(-1)?.content ?? "";
          yield { type: "text_delta", text: "沙箱当前未启动 Docker，已收到提示。" };
        }
      } else {
        if (!toolMsgs.length) {
          yield {
            type: "tool_call",
            call: {
              id: "del-res",
              name: "subagent_spawn",
              args: { tier: "fast", mode: "sync", tasks: ["任务A", "任务B"] },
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
      ...(id === "worker.fast" || id === "worker.heavy"
        ? [
            fakeSearchTool,
            fakeSandboxTool,
            fakeSandboxWriteTool,
            ownerExecTool,
            {
              ...fakeSandboxTool,
              contract: { ...fakeSandboxTool.contract, name: "sandbox_repo_topology" },
            },
          ]
        : []),
    ],
  );

  try {
    platform.receive("mock", event(1, "帮我深度调研一下"));
    await platform.idle();
    // 1. worker.fast can use read-only sandbox tools when assigned, but write tools remain blocked.
    assert.ok(researchSawTools.includes("research.web_search"));
    assert.ok(researchSawTools.includes("sandbox.exec"));
    assert.ok(!researchSawTools.includes("sandbox.git_pr"));
    // 2. Duplicate tool call was skipped cleanly rather than crashing.
    assert.match(duplicateErrorSeen, /已跳过与此前完全相同的重复工具调用/);
    // 3. Large >16KB subagent_spawn output was NOT offloaded into an unreadable artifact for chat.main.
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
    assert.match(codingProgress, /容器启动受阻，已核对执行权限/);
    assert.match(codingProgress, /"untrusted":true/);
    assert.match(permissionErrorSeen, /permission_denied/);
    assert.match(permissionErrorSeen, /需要平台角色 owner.*平台角色为 member/);
    platform.receive("mock", event(3, "清单检查"));
    await platform.idle();
    assert.ok(inventoryRequest);
    assert.match(inventoryRequest.cache?.volatileTail ?? "", /\[预加载指南: workspace-inventory\]/);
    const inventoryGroups = JSON.parse(inventoryRequest.context!).availableTools as Record<
      string,
      string[]
    >;
    assert.ok(inventoryGroups.sandbox?.includes("repo_topology"));
    assert.equal(inventoryGroups.web, undefined);
    assert.match(inventoryHandoff, /"cacheHitPct":62.5/);
    assert.match(inventoryHandoff, /"lastInput":2000/);
    assert.equal(store.runs.list()[0]!.state, "done");
  } finally {
    await platform.stop();
    store.close();
  }
});

test("prompt and tool upgrades preserve a large active history without invoking compaction", async () => {
  const store = new PlatformStore(":memory:");
  let activeInstruction = "旧版契约 v1：旧人设与旧规则";
  const seenMainRequests: ModelRequest[] = [];
  let compactCalls = 0;
  let researchToolDescription = "旧版搜索工具";
  const researchTool: ToolCatalogEntry = {
    assigned: true,
    contract: {
      name: "fixture_search",
      description: researchToolDescription,
      category: "research",
      risk: "read",
      requiredRole: "member",
      sideEffects: false,
      idempotent: true,
      scope: "conversation",
      timeoutMs: 1_000,
    },
    inputSchema: { type: "object", properties: {} },
    bind() {
      throw new Error("This fixture only changes the delegated contract");
    },
  };

  const provider: ModelProvider = {
    id: "mock",
    simulated: true,
    async health() {
      return { ok: true };
    },
    async *stream(request: ModelRequest) {
      if (request.purpose === "memory" || request.system.includes("会话压缩")) {
        compactCalls++;
        throw new Error("Unexpected compaction on contract change");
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
      allowedTools: ["subagent_spawn"],
      budget: { wallMs: 30_000, maxOutputTokens: 1024, maxOutputCharacters: 4000 },
    }),
    (id) =>
      id === "worker.fast"
        ? [
            {
              ...researchTool,
              contract: { ...researchTool.contract, description: researchToolDescription },
            },
          ]
        : agentToolCatalog(id),
  );

  try {
    platform.setMemoryOrganizationEnabled(false);
    platform.receive("mock", event(1, "先聊下部署方案，准备用 SQLite WAL", true));
    await platform.idle();
    const key = store.runs.list()[0]!.conversationKey;
    const contractKey = "prompt.contractVersion:" + key;
    store.settings.set(contractKey, "old-release");
    for (let i = 2; i <= 1422; i++) {
      store.archive.ingest("mock", event(i, "部署记录 " + i, true));
    }

    activeInstruction = "新版契约 v2：全新第一人称与纯文本规范";
    platform.receive("mock", event(1423, "继续聊聊后面的计划", true));
    await platform.idle();
    researchToolDescription = "新版搜索工具";
    platform.receive("mock", event(1424, "工具更新后第一次回复", true));
    await platform.idle();

    assert.equal(seenMainRequests.length, 3);
    for (const req of seenMainRequests.slice(1)) {
      assert.equal(req.system, activeInstruction);
      assert.match(JSON.stringify(req.messages), /先聊下部署方案/);
      assert.match(JSON.stringify(req.messages), /部署记录 1422/);
    }
    assert.equal(compactCalls, 0);
    assert.equal(store.memory.compactedThrough(key), undefined);
    assert.equal(store.settings.get(contractKey), "old-release");
    for (const run of store.runs.list()) {
      assert.equal(run.state, "done");
      assert.ok(!run.trace.some(({ stage }) => stage.startsWith("contract.")));
    }
  } finally {
    await platform.stop();
    store.close();
  }
});

test("three-tier time-weight decay, progressive memoryIndex, scopeMode, and subagent memory cards work together", () => {
  const store = new PlatformStore(":memory:");
  try {
    const baseMs = Date.parse("2026-12-01T08:00:00Z");
    const m1 = store.archive.ingest("mock", {
      ...event(1, "在群 A 聊天", false),
      payload: {
        ...event(1, "在群 A 聊天", false).payload,
        message: {
          ...event(1, "在群 A 聊天", false).payload.message,
          conversation: {
            platform: "mock",
            conversationId: "grp-a",
            kind: "group",
            name: "技术群 A",
          },
          sender: { platform: "mock", userId: "alice", nickname: "Alice" },
          sentAt: new Date(baseMs).toISOString(),
        },
      },
    })!;
    const m2 = store.archive.ingest("mock", {
      ...event(2, "在群 B 聊天", false),
      payload: {
        ...event(2, "在群 B 聊天", false).payload,
        message: {
          ...event(2, "在群 B 聊天", false).payload.message,
          conversation: {
            platform: "mock",
            conversationId: "grp-b",
            kind: "group",
            name: "项目群 B",
          },
          sender: { platform: "mock", userId: "alice", nickname: "Alice" },
          sentAt: new Date(baseMs + 14 * 24 * 60 * 60 * 1000).toISOString(),
        },
      },
    })!;

    // Capture memories with distinct horizons, activations, and scope modes.
    store.memory.capture(
      m1,
      "profile",
      "近期：健康状况",
      "[2026-12-01] 着凉低烧吃布洛芬",
      [m1.id],
      {
        horizon: "short",
        activation: "global",
        scopeMode: "global",
        tags: ["健康", "低烧"],
      },
    );
    store.memory.capture(
      m1,
      "profile",
      "项目：StarBridge",
      "主力维护 Go 开源网关 StarBridge",
      [m1.id],
      {
        horizon: "medium",
        activation: "contextual",
        scopeMode: "global",
        tags: ["编程", "Go", "项目维护"],
      },
    );
    store.memory.capture(
      m1,
      "preference",
      "饮品与咖啡",
      "爱喝冰美式和浅烘手冲，讨厌过甜奶茶",
      [m1.id],
      {
        horizon: "long",
        activation: "contextual",
        scopeMode: "global",
        tags: ["咖啡", "饮品", "口味"],
      },
    );
    store.memory.capture(m1, "preference", "沟通偏好", "结论先行，反感长篇说教", [m1.id], {
      horizon: "long",
      activation: "global",
      scopeMode: "global",
      tags: ["沟通", "雷点"],
    });
    store.memory.capture(m1, "preference", "群A专属暗号", "仅在技术群 A 使用", [m1.id], {
      horizon: "long",
      activation: "global",
      scopeMode: "conversation",
      tags: ["暗号"],
    });

    // Backdate all valid_from to 14 days ago for deterministic time-weight testing.
    const fourteenDaysAgo = new Date(baseMs).toISOString();
    const nowIso = new Date(baseMs + 14 * 24 * 60 * 60 * 1000).toISOString();
    const recalled = store.memory.recall(m2).map((entry) => ({
      ...entry,
      validFrom: fourteenDaysAgo,
    }));

    // scopeMode="conversation" memory from grp-a must NOT leak into grp-b.
    assert.equal(
      recalled.some((e) => e.slot === "群A专属暗号"),
      false,
    );
    assert.equal(
      recalled.some((e) => e.slot === "饮品与咖啡"),
      true,
    );

    // 3-tier decay order at 14 days: long (~0.85) > medium (~0.50) > short (~0.02 cold).
    const scored = scoreAndSortMemory(recalled, nowIso, []);
    const shortItem = scored.find((s) => s.slot === "近期：健康状况")!;
    const mediumItem = scored.find((s) => s.slot === "项目：StarBridge")!;
    const longItem = scored.find((s) => s.slot === "饮品与咖啡")!;
    assert.equal(shortItem.horizon, "short");
    assert.equal(shortItem.heat, "cold");
    assert.equal(shortItem.doNotChase, true);
    assert.ok(longItem.weight > mediumItem.weight);
    assert.ok(mediumItem.weight > shortItem.weight + 0.3);

    // Progressive assembleContext: global active in `memory`, contextual in `memoryIndex`, cold short excluded from L1.
    const ctx = JSON.parse(assembleContext(m2, [m2], "member", [], recalled)) as {
      memory?: { slot: string }[];
      memoryIndex?: { slot: string; tags: string[] }[];
    };
    const memSlots = (ctx.memory ?? []).map((x) => x.slot);
    const indexSlots = (ctx.memoryIndex ?? []).map((x) => x.slot);
    assert.ok(memSlots.includes("沟通偏好"));
    assert.equal(memSlots.includes("饮品与咖啡"), false);
    assert.equal(memSlots.includes("近期：健康状况"), false); // cold 14d short health exited L1
    assert.ok(indexSlots.includes("饮品与咖啡"));
    assert.ok(indexSlots.includes("项目：StarBridge"));

    // Exact slot search (`memory_recall({ slots })`) retrieves contextual & expired-from-L1 items cleanly.
    const slotHits = store.memory.search(
      m2.conversationKey,
      '["mock","alice"]',
      undefined,
      10,
      true,
      {
        slots: ["饮品与咖啡", "近期：健康状况"],
      },
    );
    assert.equal(slotHits.length, 2);

    // Subagent memory card for `coding` keeps communication style + coding project, excludes coffee & health.
    const codingCard = extractSubagentMemoryCard(
      recalled,
      "coding",
      ["检查 StarBridge 仓库的路由实现"],
      nowIso,
    );
    assert.ok(codingCard);
    assert.ok(codingCard.communicationStyle.some((s) => s.includes("结论先行")));
    assert.ok(codingCard.relevantMemory.some((s) => s.slot === "项目：StarBridge"));
    assert.equal(
      codingCard.relevantMemory.some((s) => s.slot === "饮品与咖啡"),
      false,
    );
    assert.equal(
      codingCard.relevantMemory.some((s) => s.slot === "近期：健康状况"),
      false,
    );
  } finally {
    store.close();
  }
});

test("memory organizer handles short replies, 8h time gaps, multi-msg evidence, silent retire, and duplicate consolidation", async () => {
  const store = new PlatformStore(":memory:");
  const seenInputs: string[] = [];
  const provider: ModelProvider = {
    id: "mock",
    simulated: true,
    async health() {
      return { ok: true };
    },
    async *stream(request: ModelRequest) {
      if (request.purpose === "memory") {
        seenInputs.push(request.input);
        const parsed = JSON.parse(request.input) as {
          trigger: string;
          messages: { id?: string; text: string; gapFromPrevious?: string }[];
        };
        const current = parsed.messages.find((m) => m.id === parsed.trigger)!;
        if (current.text === "C#") {
          yield {
            type: "text_delta",
            text: JSON.stringify({
              kind: "profile",
              slot: "技术栈",
              content: "主力语言 C#",
              horizon: "long",
              activation: "contextual",
              tags: ["C#", "编程"],
              evidence: [parsed.trigger],
            }),
          };
        } else if (current.text.includes("退烧好了")) {
          // Verify cross-time gap was surfaced to the LLM (08:00 -> 16:00 = 8小时)
          assert.equal(current.gapFromPrevious, "8小时");
          const prevUser = parsed.messages.find((m) => m.text.includes("低烧"));
          yield {
            type: "text_delta",
            text: [
              JSON.stringify({
                action: "retire",
                kind: "profile",
                slot: "近期：健康状况",
                content: "用户已退烧恢复",
                evidence: [parsed.trigger],
              }),
              JSON.stringify({
                kind: "preference",
                slot: "饮品与咖啡",
                content: "喜欢冰美式和冷萃",
                horizon: "long",
                activation: "contextual",
                tags: ["咖啡", "饮品"],
                evidence: prevUser?.id ? [prevUser.id, parsed.trigger] : [parsed.trigger],
                supersedes: ["旧咖啡槽"],
              }),
            ].join("\n"),
          };
        } else {
          yield { type: "text_delta", text: '{"action":"skip"}' };
        }
      } else {
        yield { type: "text_delta", text: "收到" };
      }
      yield { type: "end", reason: "stop" };
    },
  };
  const platform = new AgentPlatform(
    store,
    () =>
      new ModelRouter(new Map([["mock", provider]]), {
        ...defaultModelConfiguration,
        routes: { ...defaultModelConfiguration.routes, memory: ["mock-chat"] },
      }),
    { ready: () => true, send: async () => ({ messageId: crypto.randomUUID() }) },
  );
  try {
    // 08:00 morning message + pre-existing active memories (including a duplicate)
    const morning = event(1, "早上有点低烧刚吃了布洛芬", false);
    morning.payload.message.sentAt = "2026-12-17T00:00:00Z"; // 08:00 Asia/Shanghai
    platform.receive("mock", morning);
    await platform.idle();

    const convKey = store.archive.conversations()[0]!.id;
    const morningMsg = store.archive.messages(convKey)[0]!;
    store.memory.capture(
      morningMsg,
      "profile",
      "近期：健康状况",
      "[2026-12-17] 低烧吃布洛芬",
      [morningMsg.id],
      { horizon: "short", activation: "global" },
    );
    store.memory.capture(morningMsg, "preference", "旧咖啡槽", "喜欢冰美式", [morningMsg.id]);

    // Short 2-char reply ("C#") must NOT be filtered out by any length hardcode.
    const shortReply = event(2, "C#", false);
    shortReply.payload.message.sentAt = "2026-12-17T00:05:00Z";
    platform.receive("mock", shortReply);
    await platform.idle();
    assert.ok(
      store.memory.list(convKey).some((m) => m.slot === "技术栈" && m.content.includes("C#")),
    );

    // 16:00 afternoon message (8 hours later): silently retires resolved fever + consolidates duplicate coffee slot using multi-message same-speaker evidence!
    const afternoon = event(3, "退烧好了，下午来杯冷萃", false);
    afternoon.payload.message.sentAt = "2026-12-17T08:05:00Z"; // 16:05 Asia/Shanghai
    platform.receive("mock", afternoon);
    await platform.idle();

    const active = store.memory.list(convKey);
    const withRetired = store.memory.list(convKey, true);
    assert.equal(
      active.some((m) => m.slot === "近期：健康状况"),
      false,
    );
    assert.equal(
      active.some((m) => m.slot === "旧咖啡槽"),
      false,
    );
    assert.ok(active.some((m) => m.slot === "饮品与咖啡" && m.content.includes("冷萃")));
    const retiredHealth = withRetired.find((m) => m.slot === "近期：健康状况");
    assert.ok(retiredHealth?.validTo);

    // Operator can restore a silently retired memory cleanly.
    const restored = store.memory.restore(convKey, retiredHealth!.id);
    assert.notEqual(restored, "missing");
    assert.ok(store.memory.list(convKey).some((m) => m.slot === "近期：健康状况"));
  } finally {
    await platform.stop();
    store.close();
  }
});

test("Platform Users & Groups unify cross-group qq-official OpenIDs, roles, and time-aware LLM memory consolidation", async () => {
  const store = new PlatformStore(":memory:");
  let consolidationPrompt = "";
  const provider: ModelProvider = {
    id: "mock",
    simulated: true,
    async health() {
      return { ok: true };
    },
    async *stream(request: ModelRequest) {
      if (request.purpose === "memory" && request.system.includes("跨账号记忆归并")) {
        consolidationPrompt = request.input;
        yield {
          type: "text_delta",
          text: [
            JSON.stringify({
              kind: "profile",
              slot: "所在地",
              content: "深圳（2026-12 最新）",
              horizon: "long",
              activation: "global",
              tags: ["所在地", "城市"],
              supersedes: ["所在地 (合并)"],
            }),
            JSON.stringify({
              action: "retire",
              kind: "profile",
              slot: "近期：健康状况",
              content: "14天前低烧已过期",
            }),
          ].join("\n"),
        };
      } else {
        yield { type: "text_delta", text: "收到" };
      }
      yield { type: "end", reason: "stop" };
    },
  };
  const platform = new AgentPlatform(
    store,
    () =>
      new ModelRouter(new Map([["mock", provider]]), {
        ...defaultModelConfiguration,
        routes: { ...defaultModelConfiguration.routes, memory: ["mock-chat"] },
      }),
    { ready: () => true, send: async () => ({ messageId: crypto.randomUUID() }) },
  );
  try {
    // Same human in qq-official Group A and Group B gets two DIFFERENT OpenIDs!
    const msgA = store.archive.ingest("qq-conn", {
      v: 1,
      kind: "event",
      seq: 1,
      ts: "2026-12-01T08:00:00Z",
      payload: {
        type: "message.created",
        self: false,
        message: {
          messageId: "m-a",
          conversation: {
            platform: "qq-official",
            conversationId: "grp-a",
            kind: "group",
            name: "技术群 A",
          },
          sender: { platform: "qq-official", userId: "OPENID_GRP_A", nickname: "阿星" },
          segments: [{ type: "text", text: "我在北京写代码，今天低烧" }],
          sentAt: "2026-12-01T08:00:00Z",
        },
      },
    })!;
    const msgB = store.archive.ingest("qq-conn", {
      v: 1,
      kind: "event",
      seq: 2,
      ts: "2026-12-15T08:00:00Z",
      payload: {
        type: "message.created",
        self: false,
        message: {
          messageId: "m-b",
          conversation: {
            platform: "qq-official",
            conversationId: "grp-b",
            kind: "group",
            name: "咖啡群 B",
          },
          sender: { platform: "qq-official", userId: "OPENID_GRP_B", nickname: "阿星" },
          segments: [{ type: "text", text: "我搬到深圳啦，平时只喝浅烘手冲" }],
          sentAt: "2026-12-15T08:00:00Z",
        },
      },
    })!;

    // GroupsRepository tracked both groups & members incrementally.
    const groups = store.groups.list("group");
    assert.equal(groups.length, 2);
    assert.ok(groups.some((g) => g.name === "技术群 A" && g.memberCount === 1));
    assert.ok(groups.some((g) => g.name === "咖啡群 B" && g.memberCount === 1));

    // Capture memories separately under each OpenID's initial Platform User.
    store.memory.capture(msgA, "profile", "所在地", "北京", [msgA.id], {
      horizon: "long",
      activation: "global",
    });
    store.memory.capture(msgA, "profile", "近期：健康状况", "[2026-12-01] 着凉低烧", [msgA.id], {
      horizon: "short",
      activation: "global",
    });
    store.memory.capture(msgB, "profile", "所在地", "深圳", [msgB.id], {
      horizon: "long",
      activation: "global",
    });
    store.memory.capture(msgB, "preference", "饮品与咖啡", "只喝浅烘手冲", [msgB.id], {
      horizon: "long",
      activation: "contextual",
      tags: ["咖啡"],
    });

    const userAId = store.users.resolveUserId('["qq-official","OPENID_GRP_A"]')!;
    const userBId = store.users.resolveUserId('["qq-official","OPENID_GRP_B"]')!;
    assert.notEqual(userAId, userBId);

    // Grant admin role to User A, then bind Group B OpenID onto User A!
    const userA = store.users.get(userAId)!;
    store.users.update(userAId, userA.revision, { role: "admin", displayName: "阿星（主号）" });
    const bound = store.users.bindAccount(userAId, '["qq-official","OPENID_GRP_B"]');
    assert.equal(typeof bound, "object");
    if (typeof bound === "string") assert.fail(bound);
    assert.equal(bound.user.accounts.length, 2);
    assert.equal(bound.needsConsolidation, true);

    // Both OpenIDs now share the canonical Platform User ID AND admin role!
    assert.equal(store.users.resolveUserId('["qq-official","OPENID_GRP_B"]'), userAId);
    assert.equal(store.settings.roleFor('["qq-official","OPENID_GRP_B"]'), "admin");

    // Enforce unique displayName on manual create/rename.
    assert.equal(store.users.create({ displayName: "阿星（主号）" }), "duplicate_name");

    // Time-aware LLM consolidation merges conflicting locations by recency & retires stale fever,
    // attaching a rollback snapshot onto bound.mergeId.
    assert.ok(bound.mergeId);
    const consolidated = await platform.consolidateUserMemories(userAId, undefined, bound.mergeId);
    assert.equal(consolidated.consolidated, true);
    assert.equal(consolidated.usedModel, true);
    assert.match(consolidationPrompt, /recordedAt/);

    const finalMems = store.memory.listBySubject(userAId, false);
    assert.ok(finalMems.some((m) => m.slot === "所在地" && m.content.includes("深圳")));
    assert.ok(finalMems.some((m) => m.slot === "饮品与咖啡" && m.content.includes("浅烘手冲")));
    assert.equal(
      finalMems.some((m) => m.slot === "近期：健康状况"),
      false,
    );

    // Recalling from Group A now sees the unified coffee preference learned in Group B!
    const recalledInGrpA = store.memory.recall(msgA);
    assert.ok(recalledInGrpA.some((m) => m.slot === "饮品与咖啡"));

    // Undo merge atomically restores source user, account binding, original memories, and reverses consolidation!
    assert.equal(store.users.recentMerges().length, 1);
    const undone = store.users.undoMerge(bound.mergeId);
    assert.equal(typeof undone, "object");
    if (typeof undone === "string") assert.fail(undone);
    assert.equal(undone.restoredUser.id, userBId);
    assert.equal(undone.restoredMemoryCount, 2);
    assert.equal(store.users.resolveUserId('["qq-official","OPENID_GRP_B"]'), userBId);
    const memsAfterUndoA = store.memory.listBySubject(userAId, false);
    const memsAfterUndoB = store.memory.listBySubject(userBId, false);
    assert.ok(memsAfterUndoA.some((m) => m.slot === "所在地" && m.content === "北京"));
    assert.ok(memsAfterUndoA.some((m) => m.slot === "近期：健康状况"));
    assert.ok(memsAfterUndoB.some((m) => m.slot === "所在地" && m.content === "深圳"));
    assert.ok(memsAfterUndoB.some((m) => m.slot === "饮品与咖啡"));
    assert.equal(store.users.undoMerge(bound.mergeId), "already_undone");

    // Group rename locks alias cleanly.
    const grpA = groups.find((g) => g.externalGroupId === "grp-a")!;
    const renamed = store.groups.update(grpA.conversationKey, grpA.revision, {
      name: "核心研发群",
      notes: "主力交流群",
    });
    assert.equal(typeof renamed, "object");
    if (typeof renamed === "string") assert.fail(renamed);
    assert.equal(renamed.name, "核心研发群");
    assert.equal(renamed.nameLocked, true);
  } finally {
    await platform.stop();
    store.close();
  }
});

test("organizeMemory anchors omitted/external evidence for speaker preferences while enforcing safety checks", async () => {
  const store = new PlatformStore(":memory:");
  const provider: ModelProvider = {
    id: "mock",
    simulated: true,
    async health() {
      return { ok: true };
    },
    async *stream(request) {
      if (request.purpose === "memory") {
        const parsed = JSON.parse(request.input) as { trigger: string };
        yield {
          type: "text_delta",
          text: [
            {
              kind: "preference",
              slot: "沟通雷点",
              content: "反感「喵」口癖和颜文字，要求主动屏蔽",
              horizon: "long",
              activation: "global",
              tags: ["沟通雷点", "人设覆盖"],
            },
            {
              kind: "preference",
              slot: "外部ID引用",
              content: "通过外部 messageId 也能被映射保存",
              horizon: "long",
              activation: "global",
              evidence: ["ext-msg-101"],
            },
            {
              kind: "preference",
              slot: "伪造ID应被拒",
              content: "不应该写入",
              evidence: ["fabricated-id-999"],
            },
            {
              kind: "consensus",
              slot: "单人共识应被拒",
              content: "单人不能形成群共识",
              evidence: [parsed.trigger],
            },
          ]
            .map((entry) => JSON.stringify(entry))
            .join("\n"),
        };
      } else {
        yield { type: "text_delta", text: "好的。" };
      }
      yield { type: "end", reason: "stop" };
    },
  };
  const platform = new AgentPlatform(
    store,
    () =>
      new ModelRouter(new Map([["mock", provider]]), {
        ...defaultModelConfiguration,
        routes: {
          ...defaultModelConfiguration.routes,
          memory: defaultModelConfiguration.routes.synth ?? [],
        },
      }),
    { ready: () => true, send: async () => ({ messageId: crypto.randomUUID() }) },
  );
  try {
    platform.receive("mock", {
      ...event(1, "平时别对我用喵和颜文字，我看着难受", false),
      payload: {
        ...event(1, "平时别对我用喵和颜文字，我看着难受", false).payload,
        message: {
          ...event(1, "平时别对我用喵和颜文字，我看着难受", false).payload.message,
          messageId: "ext-msg-101",
          sender: { platform: "mock", userId: "u1", nickname: "墨白" },
        },
      },
    });
    await platform.idle();
    const convKey = store.archive.messages()[0]!.conversationKey;
    const active = store.memory.list(convKey);
    assert.ok(active.some((m) => m.slot === "沟通雷点" && m.activation === "global"));
    assert.ok(active.some((m) => m.slot === "外部ID引用"));
    assert.equal(
      active.some((m) => m.slot === "伪造ID应被拒" || m.slot === "单人共识应被拒"),
      false,
    );
  } finally {
    await platform.stop();
    store.close();
  }
});

test("pending memory resumes and batches two speakers without mixing their evidence", async () => {
  const store = new PlatformStore(":memory:");
  const alice = store.archive.ingest("mock", event(1, "我喜欢冰美式。", false))!;
  const pendingKey = `memory.pending:${alice.conversationKey}`;
  store.settings.set(pendingKey, [alice.id]);
  const inputs: { triggers: string[] }[] = [];
  const provider: ModelProvider = {
    id: "mock",
    simulated: true,
    async health() {
      return { ok: true };
    },
    async *stream(request) {
      assert.equal(request.purpose, "memory");
      const input = JSON.parse(request.input) as { triggers: string[] };
      inputs.push(input);
      const [first, second, third] = input.triggers;
      yield {
        type: "text_delta",
        text: [
          { kind: "preference", slot: "饮品", content: "喜欢冰美式", evidence: [first] },
          { kind: "preference", slot: "饮品", content: "喜欢乌龙茶", evidence: [second] },
          { kind: "preference", slot: "饮品", content: "改喝拿铁", evidence: [third] },
          {
            kind: "preference",
            slot: "串台",
            content: "喜欢两种饮品",
            evidence: [first, second],
          },
        ]
          .map((entry) => JSON.stringify(entry))
          .join("\n"),
      };
      yield { type: "end", reason: "stop" };
    },
  };
  const platform = new AgentPlatform(
    store,
    () =>
      new ModelRouter(new Map([["mock", provider]]), {
        ...defaultModelConfiguration,
        routes: {
          ...defaultModelConfiguration.routes,
          memory: defaultModelConfiguration.routes.synth ?? [],
        },
      }),
    { ready: () => true, send: async () => ({ messageId: crypto.randomUUID() }) },
  );
  try {
    platform.resumePendingMemory();
    const next = event(2, "我喜欢乌龙茶。", false);
    next.payload.message.sender = { platform: "mock", userId: "bob", nickname: "Bob" };
    platform.receive("mock", next);
    platform.receive("mock", event(3, "我现在改喝拿铁。", false));
    assert.equal(inputs.length, 0);
    await platform.idle();

    const [, bob, corrected] = store.archive.messages(alice.conversationKey);
    assert.ok(bob && corrected);
    assert.equal(inputs.length, 1);
    assert.deepEqual(inputs[0]!.triggers, [alice.id, bob.id, corrected.id]);
    const items = store.memory.list(alice.conversationKey);
    assert.equal(items.length, 2);
    assert.notEqual(items[0]!.subject, items[1]!.subject);
    assert.equal(items.find(({ evidenceId }) => evidenceId === corrected.id)?.content, "改喝拿铁");
    assert.equal(items.find(({ evidenceId }) => evidenceId === bob.id)?.content, "喜欢乌龙茶");
    assert.equal(store.settings.get(pendingKey), undefined);
  } finally {
    await platform.stop();
    store.close();
  }
});

test("memory batching defers under 15 messages, flushes before compaction, and records outbound memory tokens", async () => {
  const store = new PlatformStore(":memory:");
  let organizeCalls = 0;
  let compactCalls = 0;
  let organizeSeenBeforeCompact = 0;
  const provider: ModelProvider = {
    id: "mock",
    simulated: false,
    async health() {
      return { ok: true };
    },
    async *stream(request) {
      if (request.system.includes("会话压缩")) {
        compactCalls++;
        organizeSeenBeforeCompact = organizeCalls;
        const parsed = JSON.parse(request.input) as { lines: Array<{ ids: string[] }> };
        yield { type: "usage", input: 320, output: 80, cachedInput: 100 };
        yield {
          type: "text_delta",
          text: JSON.stringify({
            kind: "summary",
            slot: "话题：压缩前讨论",
            content: "成员聊到了咖啡与日常。",
            evidence: [parsed.lines[0]!.ids[0]!, parsed.lines.at(-1)!.ids.at(-1)!],
          }),
        };
      } else {
        organizeCalls++;
        const parsed = JSON.parse(request.input) as {
          triggers: string[];
          messages: { id?: string; text: string }[];
        };
        const espressoTrigger = parsed.triggers.find((id) =>
          parsed.messages.find((m) => m.id === id)?.text.includes("浅烘耶加雪菲"),
        );
        yield { type: "usage", input: 450, output: 90, cachedInput: 200 };
        yield {
          type: "text_delta",
          text: espressoTrigger
            ? JSON.stringify({
                kind: "preference",
                slot: "咖啡偏好",
                content: "常喝浅烘耶加雪菲",
                evidence: [espressoTrigger],
              })
            : '{"action":"skip"}',
        };
      }
      yield { type: "end", reason: "stop" };
    },
  };
  const platform = new AgentPlatform(
    store,
    () =>
      new ModelRouter(new Map([["mock", provider]]), {
        ...defaultModelConfiguration,
        routes: {
          ...defaultModelConfiguration.routes,
          memory: defaultModelConfiguration.routes.synth ?? [],
        },
      }),
    { ready: () => true, send: async () => ({ messageId: crypto.randomUUID() }) },
  );
  try {
    // Send 14 silent messages (< 15 batch threshold): organizer must NOT fire immediately.
    for (let seq = 1; seq <= 14; seq++) {
      platform.receive(
        "mock",
        event(
          seq,
          seq === 3 ? "我最近每天早上都喝浅烘耶加雪菲手冲。" : `普通闲聊第 ${seq} 条`,
          false,
        ),
      );
    }
    assert.equal(organizeCalls, 0);

    // Compacting the conversation MUST flush the deferred pending memory batch FIRST!
    const allMessages = store.archive.messages(store.archive.conversations()[0]!.id);
    const convKey = allMessages[0]!.conversationKey;
    const anchor = allMessages.at(-1)!;
    const compacted = await platform.compactConversation(
      convKey,
      anchor.id,
      new AbortController().signal,
      { keepRecent: 2 },
    );
    assert.equal(compacted.compacted, true);
    assert.equal(compactCalls, 1);
    assert.equal(organizeCalls, 1);
    assert.equal(organizeSeenBeforeCompact, 1);
    assert.ok(
      store.memory
        .list(convKey)
        .some((item) => item.slot === "咖啡偏好" && item.content.includes("耶加雪菲")),
    );

    // Outbound LLM usage ledger must contain BOTH memory organize AND compact calls!
    const usageEvents = store.usage.list();
    assert.equal(usageEvents.length, 2);
    assert.ok(
      usageEvents.some(
        (e) =>
          e.agentId === "system.memory" &&
          e.source === "memory.organize" &&
          e.input === 450 &&
          e.output === 90,
      ),
    );
    assert.ok(
      usageEvents.some(
        (e) =>
          e.agentId === "system.memory" &&
          e.source === "memory.compact" &&
          e.input === 320 &&
          e.output === 80,
      ),
    );
  } finally {
    await platform.stop();
    store.close();
  }
});

test("memory_items sensitive column physically isolates group recall and deduplicates cross-conversation global slots", () => {
  const store = new PlatformStore(":memory:");
  try {
    const g1Evt = event(1, "我平时爱喝大杯加浓美式", false);
    g1Evt.payload.message.conversation.conversationId = "group-1";
    const g2Evt = event(2, "我平时也喝大杯加浓美式，偶尔换燕麦拿铁", false);
    g2Evt.payload.message.conversation.conversationId = "group-2";
    const dmEvt = event(3, "我私下记录一个体检隐私指标", false);
    dmEvt.payload.message.conversation = {
      platform: "mock",
      conversationId: "dm-1",
      kind: "private",
      name: "DM",
    };

    const m1 = store.archive.ingest("mock", g1Evt)!;
    const m2 = store.archive.ingest("mock", g2Evt)!;
    const mDm = store.archive.ingest("mock", dmEvt)!;

    // 1) Cross-conversation global slot dedup: capturing same global slot in group-2 retires group-1 duplicate.
    assert.equal(
      store.memory.capture(m1, "preference", "咖啡偏好", "大杯加浓美式", [m1.id], {
        scopeMode: "global",
      }),
      true,
    );
    assert.equal(
      store.memory.capture(m2, "preference", "咖啡偏好", "大杯加浓美式或燕麦拿铁", [m2.id], {
        scopeMode: "global",
      }),
      true,
    );
    const activeGroup1 = store.memory.list(m1.conversationKey);
    const activeGroup2 = store.memory.list(m2.conversationKey);
    assert.equal(activeGroup1.filter((x) => x.slot === "咖啡偏好").length, 0);
    assert.equal(activeGroup2.filter((x) => x.slot === "咖啡偏好").length, 1);

    // 2) Physical sensitive column blocks group recall/search even if scopeMode were global.
    assert.equal(
      store.memory.capture(mDm, "profile", "体检记录", "私密健康指标", [mDm.id], {
        scopeMode: "global",
        sensitive: true,
      }),
      true,
    );
    const dmItems = store.memory.list(mDm.conversationKey);
    assert.equal(dmItems[0]?.sensitive, true);
    const recalledInGroup = store.memory.recall(m2);
    assert.ok(!recalledInGroup.some((x) => x.slot === "体检记录"));
    const searchedInGroup = store.memory.search(
      m2.conversationKey,
      store.users.resolveMessageUserId(m2),
      "体检",
      10,
      true,
    );
    assert.equal(searchedInGroup.length, 0);
  } finally {
    store.close();
  }
});
