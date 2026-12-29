import assert from "node:assert/strict";
import test from "node:test";
import {
  canReadMemory,
  extractDomainHints,
  normalizeMemorySlot,
  normalizeStringList,
  validateAtomicMemoryContent,
  type MemoryAccessEntry,
  type MemoryHintEntry,
} from "@agent-platform/domains";
import {
  SteeringChannel,
  assembleContext,
  formatJsonl,
  formatSteeringJsonl,
  parseJsonl,
  sanitizeAndMergeBursts,
  sanitizeChatText,
  segmentBySilence,
} from "@agent-platform/core";
import { PlatformStore, type ArchivedMessage } from "@agent-platform/store";

function makeArchived(
  id: string,
  text: string,
  sentAt: string,
  options?: { self?: boolean; userId?: string; nickname?: string; conv?: string },
): ArchivedMessage {
  const userId = options?.userId ?? "u1";
  return {
    id,
    connectorId: "mock-1",
    conversationKey: options?.conv ?? "mock-1:group-1",
    self: options?.self ?? false,
    message: {
      messageId: `msg-${id}`,
      sentAt,
      conversation: {
        conversationId: "group-1",
        platform: "mock",
        kind: "group",
        name: "Test Group",
      },
      sender: {
        platform: "mock",
        userId,
        nickname: options?.nickname ?? userId,
      },
      segments: [{ type: "text", text }],
    },
  };
}

test("canReadMemory enforces 3-scope physical firewall and sensitive gate", () => {
  const sharedUser: MemoryAccessEntry = {
    ownerKind: "user",
    ownerId: "u1",
    scope: "user",
    tier: "index",
    sensitive: false,
    sourceConversationKey: "conv-a",
    status: "active",
  };
  const sensitiveUser: MemoryAccessEntry = { ...sharedUser, sensitive: true };
  const privateDm: MemoryAccessEntry = {
    ...sharedUser,
    scope: "private",
    sensitive: true,
    sourceConversationKey: "dm-u1",
  };
  const groupEntry: MemoryAccessEntry = {
    ownerKind: "group",
    ownerId: "group-a",
    scope: "group",
    tier: "core",
    sensitive: false,
    sourceConversationKey: "group-a",
    status: "active",
  };

  // sharedUser
  assert.equal(
    canReadMemory(sharedUser, {
      kind: "chat",
      userId: "u1",
      conversationKey: "group-b",
      isPrivate: false,
    }),
    true,
  );
  assert.equal(
    canReadMemory(sharedUser, {
      kind: "chat",
      userId: "u2",
      conversationKey: "group-b",
      isPrivate: false,
    }),
    false,
  );
  assert.equal(
    canReadMemory(sharedUser, {
      kind: "subagent",
      userId: "u1",
      conversationKey: "group-b",
      isPrivate: false,
    }),
    true,
  );
  assert.equal(canReadMemory(sharedUser, { kind: "public_search", userId: "u1" }), true);

  // sensitiveUser stays out of subagent and public_search
  assert.equal(
    canReadMemory(sensitiveUser, {
      kind: "chat",
      userId: "u1",
      conversationKey: "group-b",
      isPrivate: false,
    }),
    true,
  );
  assert.equal(
    canReadMemory(sensitiveUser, {
      kind: "subagent",
      userId: "u1",
      conversationKey: "group-b",
      isPrivate: false,
    }),
    false,
  );
  assert.equal(canReadMemory(sensitiveUser, { kind: "public_search", userId: "u1" }), false);

  // privateDm strictly sealed to owning user inside exact DM conversation
  assert.equal(
    canReadMemory(privateDm, {
      kind: "chat",
      userId: "u1",
      conversationKey: "dm-u1",
      isPrivate: true,
    }),
    true,
  );
  assert.equal(
    canReadMemory(privateDm, {
      kind: "chat",
      userId: "u1",
      conversationKey: "dm-other",
      isPrivate: true,
    }),
    false,
  );
  assert.equal(
    canReadMemory(privateDm, {
      kind: "chat",
      userId: "u1",
      conversationKey: "dm-u1",
      isPrivate: false,
    }),
    false,
  );
  assert.equal(
    canReadMemory(privateDm, {
      kind: "chat",
      userId: "u1",
      conversationKey: "group-a",
      isPrivate: false,
    }),
    false,
  );
  assert.equal(
    canReadMemory(privateDm, {
      kind: "subagent",
      userId: "u1",
      conversationKey: "dm-u1",
      isPrivate: true,
    }),
    false,
  );
  assert.equal(canReadMemory(privateDm, { kind: "public_search", userId: "u1" }), false);
  assert.equal(canReadMemory(privateDm, { kind: "console", includePrivate: false }), false);
  assert.equal(canReadMemory(privateDm, { kind: "console", includePrivate: true }), true);

  // groupEntry strictly scoped to its own group
  assert.equal(
    canReadMemory(groupEntry, {
      kind: "chat",
      userId: "u1",
      conversationKey: "group-a",
      isPrivate: false,
    }),
    true,
  );
  assert.equal(
    canReadMemory(groupEntry, {
      kind: "chat",
      userId: "u1",
      conversationKey: "group-b",
      isPrivate: false,
    }),
    false,
  );
  assert.equal(canReadMemory(groupEntry, { kind: "public_search", userId: "u1" }), false);

  // expired ephemeral & non-active entries are excluded from runtime viewers
  const expired: MemoryAccessEntry = {
    ...sharedUser,
    tier: "ephemeral",
    expiresAt: "2026-01-01T00:00:00.000Z",
  };
  assert.equal(
    canReadMemory(
      expired,
      { kind: "chat", userId: "u1", conversationKey: "group-a", isPrivate: false },
      Date.parse("2026-01-02T00:00:00.000Z"),
    ),
    false,
  );
  assert.equal(
    canReadMemory(
      { ...sharedUser, status: "retired" },
      { kind: "chat", userId: "u1", conversationKey: "group-a", isPrivate: false },
    ),
    false,
  );
});

test("extractDomainHints excludes private and sensitive entries", () => {
  const entries: MemoryHintEntry[] = [
    {
      ownerKind: "user",
      ownerId: "u1",
      scope: "user",
      tier: "index",
      sensitive: false,
      sourceConversationKey: null,
      status: "active",
      topic: "项目与仓库",
      slot: "agent-platform",
      aliases: ["主仓"],
      tags: ["TypeScript", "SQLite"],
    },
    {
      ownerKind: "user",
      ownerId: "u1",
      scope: "private",
      tier: "index",
      sensitive: true,
      sourceConversationKey: "dm-u1",
      status: "active",
      topic: "私密偏好",
      slot: "secret-slot",
      aliases: ["secret-alias"],
      tags: ["secret-tag"],
    },
    {
      ownerKind: "user",
      ownerId: "u1",
      scope: "user",
      tier: "index",
      sensitive: true,
      sourceConversationKey: "group-1",
      status: "active",
      topic: "心理创伤",
      slot: "sensitive-slot",
      aliases: [],
      tags: ["sensitive-tag"],
    },
  ];
  const hints = extractDomainHints(entries, "u1");
  assert.equal(hints.length, 1);
  assert.equal(hints[0]!.topic, "项目与仓库");
  assert.ok(hints[0]!.terms.includes("主仓"));
  assert.ok(!JSON.stringify(hints).includes("secret"));
  assert.ok(!JSON.stringify(hints).includes("sensitive"));
});

test("normalizeMemorySlot, normalizeStringList, and validateAtomicMemoryContent enforce hygiene", () => {
  assert.equal(normalizeMemorySlot("Alice：咖啡口味", ["Alice"]), "咖啡口味");
  assert.equal(normalizeMemorySlot("Alice: coffee", ["alice"]), "coffee");
  assert.equal(normalizeMemorySlot("近期：睡眠不足", ["Alice"]), "近期：睡眠不足");

  assert.deepEqual(normalizeStringList(["a", "A", " b ", "", "c"], 2, 10), ["a", "b"]);

  assert.deepEqual(validateAtomicMemoryContent("  喜欢浅烘冰美式，不爱苦味  "), {
    ok: true,
    value: "喜欢浅烘冰美式，不爱苦味",
  });
  assert.deepEqual(validateAtomicMemoryContent(""), { ok: false, reason: "empty" });
  assert.deepEqual(validateAtomicMemoryContent("x".repeat(241)), { ok: false, reason: "too_long" });
  assert.deepEqual(validateAtomicMemoryContent("14:46 重装系统；15:04 分区；15:49 登录失败"), {
    ok: false,
    reason: "timestamp_diary",
  });
});

test("parseJsonl enforces strict single-line JSONL, supports skip, and rejects legacy wrapper", () => {
  const schema = {
    safeParse(input: unknown) {
      if (
        input &&
        typeof input === "object" &&
        "action" in input &&
        "slot" in input &&
        (input.action === "upsert" || input.action === "retire") &&
        typeof input.slot === "string"
      ) {
        return { success: true as const, data: { action: input.action, slot: input.slot } };
      }
      return {
        success: false as const,
        error: { issues: [{ path: ["slot"], message: "invalid record" }] },
      };
    },
  };
  const raw = [
    '{"action":"upsert","slot":"咖啡"}',
    '{"action":"skip"}',
    '{"items":[{"action":"upsert","slot":"legacy"}]}',
    "not json at all",
    '{"action":"retire","slot":"旧状态"}',
  ].join("\n");

  const parsed = parseJsonl(raw, schema, { allowSkipAction: true });
  assert.deepEqual(parsed.items, [
    { action: "upsert", slot: "咖啡" },
    { action: "retire", slot: "旧状态" },
  ]);
  assert.equal(parsed.skipped, 1);
  assert.equal(parsed.invalidLines, 2);
  assert.match(parsed.errors[0]!, /legacy/);

  const roundtrip = formatJsonl(parsed.items);
  assert.equal(parseJsonl(roundtrip, schema).items.length, 2);
});

test("sanitizeChatText and sanitizeAndMergeBursts collapse hashes, share links, probes, and rapid bursts", () => {
  const dirty = [
    "看下 A71776835C55B09CB1B10B9EC7961234.webp",
    "还有 https://v.douyin.com/abc123/?utm_source=foo&iid=999",
    "以及 https://b23.tv/xyz789",
    "exitCode: 0",
    "traceroute to 1.1.1.1",
  ].join("\n");
  const clean = sanitizeChatText(dirty, { compact: true });
  assert.ok(clean.includes("[图片]"));
  assert.ok(clean.includes("[抖音分享]"));
  assert.ok(clean.includes("[B站分享]"));
  assert.ok(!clean.includes("A71776835C55B09CB1B10B9EC7961234"));
  assert.ok(!clean.includes("utm_source"));
  assert.ok(!clean.includes("exitCode"));
  assert.ok(!clean.includes("traceroute"));

  const msgs = [
    makeArchived("1", "zip * a.zip", "2026-12-26T10:00:00.000Z", { userId: "u1", nickname: "A" }),
    makeArchived("2", "zip拖走", "2026-12-26T10:00:08.000Z", { userId: "u1", nickname: "A" }),
    makeArchived("3", "重新部署", "2026-12-26T10:00:15.000Z", { userId: "u1", nickname: "A" }),
    makeArchived("4", "就行了", "2026-12-26T10:00:20.000Z", { userId: "u1", nickname: "A" }),
    makeArchived("5", "收到，确实简单", "2026-12-26T10:00:25.000Z", { self: true }),
    makeArchived("6", "半小时后新话题", "2026-12-26T10:30:00.000Z", {
      userId: "u1",
      nickname: "A",
    }),
  ];
  const merged = sanitizeAndMergeBursts(msgs, { compact: true });
  assert.equal(merged.length, 3);
  assert.deepEqual(merged[0]!.ids, ["1", "2", "3", "4"]);
  assert.equal(merged[0]!.text, "zip * a.zip / zip拖走 / 重新部署 / 就行了");

  const segments = segmentBySilence(msgs, { silenceGapMs: 15 * 60 * 1000 });
  assert.equal(segments.length, 2);
  assert.equal(segments[0]!.messages.length, 5);
  assert.equal(segments[1]!.messages.length, 1);
});

test("SteeringChannel prioritizes interrupts and formats compact JSONL", async () => {
  const channel = new SteeringChannel(2);
  const ac = new AbortController();
  const waiter = channel.waitForInterrupt(ac.signal);

  channel.emit({ kind: "worker_milestone", urgency: "info", workerId: "w1", summary: "step 1" });
  channel.emit({
    kind: "worker_milestone",
    urgency: "interrupt",
    workerId: "w1",
    summary: "blocked",
  });
  channel.emit({
    kind: "verify_diff",
    urgency: "interrupt",
    targetMessageId: "m1",
    correction: "outdated",
  });

  const woke = await waiter;
  assert.equal(woke?.kind, "worker_milestone");
  assert.equal(channel.hasInterrupt(), true);
  const drained = channel.drain();
  // Info event should have been dropped to keep both interrupts within maxQueueSize=2
  assert.equal(drained.length, 2);
  assert.equal(
    drained.every((e) => e.urgency === "interrupt"),
    true,
  );
  const jsonl = formatSteeringJsonl(drained);
  assert.equal(jsonl.split("\n").length, 2);
});

test("assembleContext dynamically scores activeMemoryHits across arbitrary A->B->D->E->F chains", () => {
  const history = [
    makeArchived("m1", "今天聊起以前那次校园演出，其实挺难过的", "2026-12-26T09:00:00.000Z"),
    makeArchived("m2", "转聊一下数据库索引", "2026-12-26T09:05:00.000Z"),
    makeArchived("m3", "又聊到早饭吃什么", "2026-12-26T09:10:00.000Z"),
    makeArchived("m4", "对了，周末打算去看看咖啡店", "2026-12-26T09:15:00.000Z"),
  ];
  const current = makeArchived("m5", "最近喝浅烘有点多", "2026-12-26T09:20:00.000Z");
  const memory = [
    {
      id: "mem-trauma",
      conversationId: "mock-1:group-1",
      conversationName: "Test Group",
      subject: "u1",
      subjectName: "u1",
      kind: "profile" as const,
      slot: "校园演出",
      revision: 1,
      content: "曾经历不愉快的校园演出，提起时会暗暗伤心",
      status: "active" as const,
      source: "self" as const,
      evidenceId: "m1",
      validFrom: "2026-12-20T09:00:00.000Z",
      validTo: null,
      horizon: "long" as const,
      activation: "contextual" as const,
      scopeMode: "conversation" as const,
      tags: ["情绪", "往事"],
    },
    {
      id: "mem-coffee",
      conversationId: "mock-1:group-1",
      conversationName: "Test Group",
      subject: "u1",
      subjectName: "u1",
      kind: "preference" as const,
      slot: "咖啡口味",
      revision: 1,
      content: "偏爱浅烘冰美式",
      status: "active" as const,
      source: "self" as const,
      evidenceId: "m4",
      validFrom: "2026-12-25T09:00:00.000Z",
      validTo: null,
      horizon: "long" as const,
      activation: "contextual" as const,
      scopeMode: "global" as const,
      tags: ["咖啡", "浅烘"],
    },
  ];
  const ctx = JSON.parse(assembleContext(current, history, "member", [], memory)) as {
    activeMemoryHits?: { slot: string; relevance: number }[];
  };
  assert.ok(ctx.activeMemoryHits && ctx.activeMemoryHits.length === 2);
  // Both the 4-turns-ago trauma mention AND the recent coffee cue surface dynamically, ranked by recency
  assert.equal(ctx.activeMemoryHits[0]!.slot, "咖啡口味");
  assert.equal(ctx.activeMemoryHits[1]!.slot, "校园演出");
  assert.ok(ctx.activeMemoryHits[0]!.relevance > ctx.activeMemoryHits[1]!.relevance);
});

test("memory.retire filters strictly by kind so cross-kind supersede never retires the newly written entry", () => {
  const store = new PlatformStore(":memory:");
  try {
    const base1 = makeArchived("m-1", "我平时喝浅烘手冲", "2026-12-26T09:00:00.000Z");
    const base2 = makeArchived("m-2", "以后点咖啡我都偏爱浅烘冰美式", "2026-12-26T09:05:00.000Z");
    const m1 = store.archive.ingest("mock-1", {
      v: 1,
      kind: "event",
      seq: 1,
      ts: base1.message.sentAt,
      payload: { type: "message.created", self: false, message: base1.message },
    });
    const m2 = store.archive.ingest("mock-1", {
      v: 1,
      kind: "event",
      seq: 2,
      ts: base2.message.sentAt,
      payload: { type: "message.created", self: false, message: base2.message },
    });
    assert.ok(m1 && m2);
    assert.equal(store.memory.capture(m1, "profile", "咖啡习惯", "平时喝浅烘手冲", [m1.id]), true);
    assert.equal(
      store.memory.capture(m2, "preference", "咖啡习惯", "偏爱浅烘冰美式", [m2.id]),
      true,
    );

    const retired = store.memory.retire(m2, "profile", "咖啡习惯", "更新/合并至 咖啡习惯");
    assert.equal(retired, true);

    const active = store.memory
      .list(m2.conversationKey)
      .filter((entry) => entry.slot === "咖啡习惯");
    assert.equal(active.length, 1);
    assert.equal(active[0]!.kind, "preference");
    assert.equal(active[0]!.content, "偏爱浅烘冰美式");
  } finally {
    store.close();
  }
});
