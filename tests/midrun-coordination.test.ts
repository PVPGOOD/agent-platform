import assert from "node:assert/strict";
import test from "node:test";
import {
  AgentPlatform,
  agentToolCatalog,
  buildOutboundSegments,
  partitionGroupHistory,
  shouldAttachQuote,
} from "@agent-platform/core";
import { chatAgent, DEFAULT_RESPONSE_SEGMENT } from "@agent-platform/domains";
import {
  defaultModelConfiguration,
  ModelRouter,
  type ModelProvider,
  type ModelRequest,
} from "@agent-platform/models";
import type { SendAction, UserRef } from "@agent-platform/protocol";
import { PlatformStore, type ArchivedMessage } from "@agent-platform/store";
import type { ToolCatalogEntry } from "@agent-platform/tools";
import { event, waitFor } from "./helpers.js";

test("buildOutboundSegments converts known @nicknames to protocol mentions while preserving code and emails", () => {
  const participants: UserRef[] = [
    { platform: "qq", userId: "u1", nickname: "小明" },
    { platform: "qq", userId: "u2", nickname: "小明同学" },
    { platform: "qq", userId: "u3", nickname: "Bob" },
  ];

  // Longest-nickname-first and preserves surrounding text cleanly.
  const hit = buildOutboundSegments("@小明同学 你看下，顺便问下 @小明 还有 @Bob~", participants, {
    isGroup: true,
  });
  assert.deepEqual(hit.mentionedUserIds, ["u2", "u1", "u3"]);
  assert.equal(hit.startsWithMentionOf("u2"), true);
  assert.equal(hit.startsWithMentionOf("u1"), false);
  assert.equal(hit.segments[0]?.type, "mention");
  assert.equal(hit.segments[0]?.type === "mention" && hit.segments[0].user.userId, "u2");

  // Preserves code blocks, inline code, emails, scoped npm packages, and ASCII word boundaries.
  const safe = buildOutboundSegments(
    "发邮件到 user@Bob.com 或者装 `@Bob/pkg`，还有 `@小明` 和 @Bobby 都别动：\n```\n@小明\n```\n真正喊一下 @Bob 就行",
    participants,
    { isGroup: true },
  );
  assert.deepEqual(safe.mentionedUserIds, ["u3"]);
  const mentionSegments = safe.segments.filter((seg) => seg.type === "mention");
  assert.equal(mentionSegments.length, 1);
  assert.equal(mentionSegments[0]?.type === "mention" && mentionSegments[0].user.userId, "u3");

  // Private DMs never convert @nickname into mention segments.
  const dm = buildOutboundSegments("@小明 晚安", participants, { isGroup: false });
  assert.deepEqual(dm.mentionedUserIds, []);
  assert.deepEqual(dm.segments, [{ type: "text", text: "@小明 晚安" }]);
});

test("shouldAttachQuote avoids spammy quoting on direct turns while quoting when context requires clarity", () => {
  const base = {
    isGroup: true,
    bubbleIndex: 0,
    recoveryReply: false,
    controlTurn: false,
    forceQuote: false,
    mergedAppendCount: 0,
    hasInterveningMessages: false,
    hadToolCalls: false,
    elapsedMs: 1_200,
    switchedSpeaker: false,
    startsWithMentionOfTarget: false,
  };

  // Smooth uninterrupted back-and-forth in group -> no forced quote.
  assert.equal(shouldAttachQuote(base), false);
  // Private DM -> no forced quote.
  assert.equal(shouldAttachQuote({ ...base, isGroup: false, hadToolCalls: true }), false);
  // Continuation bubbles -> never quote.
  assert.equal(shouldAttachQuote({ ...base, bubbleIndex: 1, hasInterveningMessages: true }), false);
  // Intervening messages -> always quote.
  assert.equal(shouldAttachQuote({ ...base, hasInterveningMessages: true }), true);
  // Merged follow-up -> quote latest target message.
  assert.equal(shouldAttachQuote({ ...base, mergedAppendCount: 1 }), true);
  // Long tool run -> quote unless reply already starts with @target.
  assert.equal(shouldAttachQuote({ ...base, hadToolCalls: true }), true);
  assert.equal(
    shouldAttachQuote({ ...base, hadToolCalls: true, startsWithMentionOfTarget: true }),
    false,
  );
  // Recovery / control / forceQuote -> always quote.
  assert.equal(shouldAttachQuote({ ...base, recoveryReply: true }), true);
  assert.equal(shouldAttachQuote({ ...base, controlTurn: true }), true);
  assert.equal(shouldAttachQuote({ ...base, forceQuote: true }), true);
});

test("partitionGroupHistory attributes unquoted assistant replies that start with a mention segment", () => {
  const conv = { platform: "mock", conversationId: "g-mention", kind: "group" as const };
  const makeMsg = (
    id: string,
    extId: string,
    self: boolean,
    userId: string,
    nickname: string,
    segments: ArchivedMessage["message"]["segments"],
    sentAt: string,
  ): ArchivedMessage => ({
    id,
    connectorId: "mock",
    conversationKey: "mock:g-mention",
    self,
    receivedAt: sentAt,
    message: {
      messageId: extId,
      conversation: conv,
      sender: { platform: "mock", userId, nickname },
      segments,
      sentAt,
    },
  });

  const m1 = makeMsg(
    "1",
    "e1",
    false,
    "alice",
    "小明",
    [{ type: "text", text: "帮我看看这个问题" }],
    "2026-12-16T01:00:00.000Z",
  );
  const m2 = makeMsg(
    "2",
    "e2",
    false,
    "bob",
    "阿强",
    [{ type: "text", text: "路过插句别的" }],
    "2026-12-16T01:00:02.000Z",
  );
  const m3 = makeMsg(
    "3",
    "e3",
    true,
    "bot",
    "Agent",
    [
      { type: "mention", user: { platform: "mock", userId: "alice", nickname: "小明" } },
      { type: "text", text: " 我刚帮你查完了~" },
    ],
    "2026-12-16T01:00:05.000Z",
  );
  const m4 = makeMsg(
    "4",
    "e4",
    false,
    "bob",
    "阿强",
    [{ type: "text", text: "那我问个新事" }],
    "2026-12-16T01:00:10.000Z",
  );

  const partForBob = partitionGroupHistory([m1, m2, m3, m4], m4, [], "bot");
  // Assistant reply m3 mentioned Alice, so it must NOT pollute Bob's direct history.
  assert.ok(!partForBob.direct.some((m) => m.id === "3"));
  assert.ok(
    partForBob.activeThread.some((entry) => entry.role === "assistant" && entry.replyTo === "小明"),
  );
});

test("mid-run bystander join injects relevant group member into active run while ignoring unrelated chatter", async () => {
  const store = new PlatformStore(":memory:");
  let releaseTool!: () => void;
  const toolGate = new Promise<void>((resolve) => {
    releaseTool = resolve;
  });
  let toolStarted = false;
  const sent: SendAction[] = [];
  const synthRequests: ModelRequest[] = [];

  const slowLookupTool: ToolCatalogEntry = {
    assigned: true,
    contract: {
      name: "slow_lookup",
      description: "slow lookup for midrun testing",
      requiredRole: "member",
      risk: "read",
      scope: "conversation",
      idempotent: true,
      sideEffects: false,
      timeoutMs: 10_000,
      category: "platform",
    },
    bind: () => ({
      contract: slowLookupTool.contract,
      parseInput: (input) => input,
      handler: async () => {
        toolStarted = true;
        await toolGate;
        return { commits: ["feat: refactor auth module", "fix: login token refresh"] };
      },
    }),
  };

  const provider: ModelProvider = {
    id: "mock",
    simulated: true,
    health: async () => ({ ok: true }),
    async *stream(request: ModelRequest) {
      if (request.purpose === "scene") {
        if (request.input.includes("登录模块")) {
          yield {
            type: "text_delta",
            text: JSON.stringify({
              relevant: true,
              wantsToJoin: true,
              reason: "群友顺着当前改动话题追问登录模块",
            }),
          };
        } else {
          yield {
            type: "text_delta",
            text: JSON.stringify({
              relevant: false,
              wantsToJoin: false,
              reason: "群友在聊晚饭，与项目改动无关",
            }),
          };
        }
        yield { type: "end", reason: "stop" };
        return;
      }
      synthRequests.push(request);
      const toolMsgs = request.messages?.filter((m) => m.role === "tool") ?? [];
      if (!toolMsgs.length) {
        yield { type: "tool_call", call: { id: "c1", name: "slow_lookup", args: {} } };
        yield { type: "end", reason: "tool_use" };
        return;
      }
      const allText = JSON.stringify(request.messages);
      assert.match(allText, /运行中群聊动态/);
      assert.match(allText, /阿强/);
      assert.match(allText, /登录模块/);
      assert.doesNotMatch(allText, /火锅/);
      yield {
        type: "text_delta",
        text: "最近主要重构了 auth 还有修了登录刷新哦~ @阿强 登录模块这次也一起修了 token refresh 啦！",
      };
      yield { type: "end", reason: "stop" };
    },
  };

  const platform = new AgentPlatform(
    store,
    () => new ModelRouter(new Map([["mock", provider]]), defaultModelConfiguration),
    {
      ready: () => true,
      send: async (_id, action) => {
        sent.push(action);
        return { messageId: crypto.randomUUID() };
      },
    },
    "bot",
    () => ({ ...chatAgent, allowedTools: [...chatAgent.allowedTools, "slow_lookup"] }),
    (id) => [...agentToolCatalog(id), slowLookupTool],
    (d) => d,
    () => false,
  );

  try {
    const aliceMsg = event(1, "这个项目最近改了啥", true);
    aliceMsg.payload.message.sender = { platform: "mock", userId: "alice", nickname: "小明" };
    platform.receive("mock", aliceMsg);
    await waitFor(() => toolStarted);

    // Unrelated bystander chatter while Alice's run is in flight -> should be ignored.
    const carolMsg = event(2, "今晚谁去吃潮汕牛肉火锅呀", false);
    carolMsg.payload.message.sender = { platform: "mock", userId: "carol", nickname: "阿花" };
    platform.receive("mock", carolMsg);

    // Relevant bystander joining the topic without @bot -> should be injected into Alice's run!
    const bobMsg = event(3, "我也想顺便问下，里面的登录模块这次改没改呀？", false);
    bobMsg.payload.message.sender = { platform: "mock", userId: "bob", nickname: "阿强" };
    platform.receive("mock", bobMsg);

    await new Promise((r) => setTimeout(r, 40));
    releaseTool();
    await platform.idle();

    // Only ONE reply sent (combining Alice's answer + Bob's joining question), with real @阿强 mention!
    assert.equal(sent.length, 1);
    const segments = sent[0]!.payload.segments;
    assert.equal(segments[0]?.type, "quote");
    assert.ok(
      segments.some((seg) => seg.type === "mention" && seg.user.userId === "bob"),
      "Outbound delivery should convert @阿强 into a real protocol mention segment",
    );
    assert.equal(synthRequests.length, 2);
  } finally {
    releaseTool();
    await platform.stop();
    store.close();
  }
});

test("same-user mid-run @append merges into one consolidated reply targeting the latest message", async () => {
  const store = new PlatformStore(":memory:");
  let releaseTool!: () => void;
  const toolGate = new Promise<void>((resolve) => {
    releaseTool = resolve;
  });
  let toolStarted = false;
  const sent: SendAction[] = [];

  const repoTool: ToolCatalogEntry = {
    assigned: true,
    contract: {
      name: "repo_check",
      description: "repo check",
      requiredRole: "member",
      risk: "read",
      scope: "conversation",
      idempotent: true,
      sideEffects: false,
      timeoutMs: 10_000,
      category: "platform",
    },
    bind: () => ({
      contract: repoTool.contract,
      parseInput: (input) => input,
      handler: async () => {
        toolStarted = true;
        await toolGate;
        return { commits: ["f18c58e feat(persona)", "01f81a2 feat: group thread continuity"] };
      },
    }),
  };

  const provider: ModelProvider = {
    id: "mock",
    simulated: true,
    health: async () => ({ ok: true }),
    async *stream(request: ModelRequest) {
      if (request.purpose === "scene") {
        yield {
          type: "text_delta",
          text: JSON.stringify({
            action: "merge_latest",
            intent: "refine",
            reason: "补充限定只看 commit 相关改动",
          }),
        };
        yield { type: "end", reason: "stop" };
        return;
      }
      const toolMsgs = request.messages?.filter((m) => m.role === "tool") ?? [];
      if (!toolMsgs.length) {
        yield { type: "tool_call", call: { id: "r1", name: "repo_check", args: {} } };
        yield { type: "end", reason: "tool_use" };
        return;
      }
      assert.match(JSON.stringify(request.messages), /用户追加消息/);
      assert.match(JSON.stringify(request.messages), /重点给我 commit相关的/);
      yield {
        type: "text_delta",
        text: "收到你的追加重点啦~ 最近两条核心 commit 是 f18c58e（人设优化）和 01f81a2（群聊连续性）哦♪",
      };
      yield { type: "end", reason: "stop" };
    },
  };

  const platform = new AgentPlatform(
    store,
    () => new ModelRouter(new Map([["mock", provider]]), defaultModelConfiguration),
    {
      ready: () => true,
      send: async (_id, action) => {
        sent.push(action);
        return { messageId: crypto.randomUUID() };
      },
    },
    "bot",
    () => ({ ...chatAgent, allowedTools: [...chatAgent.allowedTools, "repo_check"] }),
    (id) => [...agentToolCatalog(id), repoTool],
    (d) => d,
    () => false,
  );

  try {
    const m1 = event(1, "这个项目最近改了啥", true);
    m1.payload.message.sender = { platform: "mock", userId: "alice", nickname: "小明" };
    const m2 = event(2, "重点给我 commit相关的", true);
    m2.payload.message.sender = { platform: "mock", userId: "alice", nickname: "小明" };

    platform.receive("mock", m1);
    await waitFor(() => toolStarted);
    platform.receive("mock", m2);
    await new Promise((r) => setTimeout(r, 40));
    releaseTool();
    await platform.idle();

    // Consolidated into ONE single reply targeting/quoting the LAST message (m2)!
    assert.equal(sent.length, 1);
    assert.deepEqual(sent[0]!.payload.segments[0], {
      type: "quote",
      messageId: m2.payload.message.messageId,
    });
    const runs = store.runs.list();
    assert.equal(runs.length, 2);
    assert.ok(runs.every((r) => r.state === "done"));
    assert.ok(runs.some((r) => r.trace.some((t) => t.stage === "coalesce.absorbed")));
  } finally {
    releaseTool();
    await platform.stop();
    store.close();
  }
});

test("same-user mid-run independent @questions use reply_each and quote each message separately", async () => {
  const store = new PlatformStore(":memory:");
  let releaseFirst!: () => void;
  const firstGate = new Promise<void>((resolve) => {
    releaseFirst = resolve;
  });
  let firstStarted = false;
  const sent: SendAction[] = [];

  const provider: ModelProvider = {
    id: "mock",
    simulated: true,
    health: async () => ({ ok: true }),
    async *stream(request: ModelRequest) {
      if (request.purpose === "scene") {
        yield {
          type: "text_delta",
          text: JSON.stringify({
            action: "reply_each",
            intent: "separate_question",
            reason: "两条完全独立的问题，分别回复更清楚",
          }),
        };
        yield { type: "end", reason: "stop" };
        return;
      }
      if (request.input.includes("天气")) {
        firstStarted = true;
        await firstGate;
        yield { type: "text_delta", text: "今天深圳多云转晴，记得添件外套哦~" };
        yield { type: "end", reason: "stop" };
        return;
      }
      yield { type: "text_delta", text: "137 × 29 等于 3973 啦♪" };
      yield { type: "end", reason: "stop" };
    },
  };

  const platform = new AgentPlatform(
    store,
    () => new ModelRouter(new Map([["mock", provider]]), defaultModelConfiguration),
    {
      ready: () => true,
      send: async (_id, action) => {
        sent.push(action);
        return { messageId: crypto.randomUUID() };
      },
    },
    "bot",
    () => chatAgent,
    agentToolCatalog,
    (d) => d,
    () => false,
  );

  try {
    const m1 = event(1, "今天深圳天气怎么样", true);
    const m2 = event(2, "另外帮我算一下 137 * 29", true);
    platform.receive("mock", m1);
    await waitFor(() => firstStarted);
    platform.receive("mock", m2);
    await new Promise((r) => setTimeout(r, 40));
    releaseFirst();
    await platform.idle();

    // Two distinct replies, each quoting its corresponding original message!
    assert.equal(sent.length, 2);
    assert.deepEqual(sent[0]!.payload.segments[0], {
      type: "quote",
      messageId: m1.payload.message.messageId,
    });
    assert.deepEqual(sent[1]!.payload.segments[0], {
      type: "quote",
      messageId: m2.payload.message.messageId,
    });
  } finally {
    releaseFirst();
    await platform.stop();
    store.close();
  }
});

test("mid-stream draft suppression holds stale unsent bubble when same-user append arrives before delivery", async () => {
  const store = new PlatformStore(":memory:");
  let releaseDraft!: () => void;
  const draftGate = new Promise<void>((resolve) => {
    releaseDraft = resolve;
  });
  let draftStarted = false;
  let synthCalls = 0;
  const sent: SendAction[] = [];

  const provider: ModelProvider = {
    id: "mock",
    simulated: true,
    health: async () => ({ ok: true }),
    async *stream(request: ModelRequest) {
      if (request.purpose === "scene") {
        yield {
          type: "text_delta",
          text: JSON.stringify({
            action: "merge_latest",
            intent: "refine",
            reason: "补充重点，合并成一条回复",
          }),
        };
        yield { type: "end", reason: "stop" };
        return;
      }
      synthCalls++;
      if (synthCalls === 1) {
        draftStarted = true;
        yield { type: "text_delta", text: "<msg>这是过时的旧草稿" };
        await draftGate;
        yield { type: "text_delta", text: "</msg>" };
        yield { type: "end", reason: "stop" };
        return;
      }
      assert.match(JSON.stringify(request.messages), /只讲 commit/);
      yield { type: "text_delta", text: "<msg>这是合并后的新版 commit 重点回复啦♪</msg>" };
      yield { type: "end", reason: "stop" };
    },
  };

  const platform = new AgentPlatform(
    store,
    () => new ModelRouter(new Map([["mock", provider]]), defaultModelConfiguration),
    {
      ready: () => true,
      send: async (_id, action) => {
        sent.push(action);
        return { messageId: crypto.randomUUID() };
      },
    },
    "bot",
    () => ({
      ...chatAgent,
      responseSegment: { ...DEFAULT_RESPONSE_SEGMENT, enabled: true, splitDeliveries: true },
    }),
    agentToolCatalog,
    (d) => d,
    () => false,
  );

  try {
    const m1 = event(1, "这个项目最近改了啥", true);
    const m2 = event(2, "只讲 commit 相关的就行", true);
    platform.receive("mock", m1);
    await waitFor(() => draftStarted);
    platform.receive("mock", m2);
    await new Promise((r) => setTimeout(r, 40));
    releaseDraft();
    await platform.idle();

    // Stale draft MUST NOT have been sent; only the re-synthesized reply quoting m2 is delivered!
    assert.equal(synthCalls, 2);
    assert.equal(sent.length, 1);
    assert.deepEqual(sent[0]!.payload.segments[0], {
      type: "quote",
      messageId: m2.payload.message.messageId,
    });
    const textBody = sent[0]!.payload.segments
      .filter((s) => s.type === "text")
      .map((s) => s.text)
      .join("");
    assert.doesNotMatch(textBody, /过时的旧草稿/);
    assert.match(textBody, /commit 重点回复/);
  } finally {
    releaseDraft();
    await platform.stop();
    store.close();
  }
});
