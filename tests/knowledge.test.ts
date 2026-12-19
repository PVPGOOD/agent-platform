import assert from "node:assert/strict";
import test from "node:test";
import { PlatformStore, type DeliveryRecord } from "@agent-platform/store";
import { InfoFeedsClient } from "@agent-platform/tools";
import { event } from "./helpers.js";

test("knowledge retains indexed articles after refresh failure and ranks newer matches first", () => {
  const store = new PlatformStore(":memory:");
  try {
    const source = { id: "publisher", name: "Publisher" };
    const fresh = new Date().toISOString();
    const old = new Date(Date.now() - 150 * 86_400_000).toISOString();
    const base = { title: "Gemini 发布", summary: "Research notes", tags: ["AI"] };
    store.knowledge.recordFeed(source, old, {
      items: [{ ...base, url: "https://example.org/old", publishedAt: old }],
    });
    store.knowledge.recordFeed(source, fresh, {
      items: [
        { ...base, url: "https://example.org/new#article", publishedAt: fresh },
        {
          ...base,
          url: "https://example.org/unrelated",
          publishedAt: fresh,
          title: "Pixel 发布",
          tags: ["Gemini", "AI"],
        },
        { ...base, url: "https://example.org/google", publishedAt: fresh, title: "Google 发布" },
      ],
    });
    store.knowledge.recordFeed(source, fresh, { error: "Unavailable" });
    assert.equal(store.knowledge.feedStatuses().get(source.id)?.succeededAt, fresh);
    assert.equal(store.knowledge.feedStatuses().get(source.id)?.error, "Unavailable");
    assert.deepEqual(
      store.knowledge.search({ query: "Gemini发布", tag: "AI" }).map(({ id }) => id),
      ["https://example.org/new", "https://example.org/old"],
    );
    assert.deepEqual(store.knowledge.search({ query: "Gemini", tag: "Rust" }), []);
    assert.deepEqual(store.knowledge.search({ query: "Go", tag: "AI" }), []);
    assert.deepEqual(
      store.knowledge.search({ query: "Gemini", since: fresh.slice(0, 10) }).map(({ id }) => id),
      ["https://example.org/new"],
    );
  } finally {
    store.close();
  }
});

test("knowledge only recalls delivered answers with matched citations in the originating conversation", () => {
  const store = new PlatformStore(":memory:");
  try {
    const archived = store.archive.ingest("mock", event(1, "Gemini release?"))!;
    const run = store.runs.create(archived);
    const url = "https://example.org/release";
    store.research.record({
      runId: run.id,
      conversationKey: run.conversationKey,
      tool: "web_fetch",
      args: { url },
      result: { url, title: "Release", content: "The release was published." },
    });
    const delivery: DeliveryRecord = {
      id: "delivery",
      connectorId: "mock",
      runId: run.id,
      state: "pending",
      action: {
        v: 1,
        kind: "action",
        id: "send",
        ts: run.createdAt,
        payload: {
          type: "message.send",
          conversation: archived.message.conversation,
          segments: [],
        },
      },
    };
    run.output = `A release is available. [Official](${url}#details)`;
    store.commitOutput(run, delivery, "Gemini release?");
    const search = {
      query: "Gemini",
      kind: "answer",
      conversationKey: run.conversationKey,
    } as const;
    assert.deepEqual(store.knowledge.search(search), []);
    run.state = "done";
    store.runs.save(run);
    assert.deepEqual(store.knowledge.search(search), []);
    store.deliveries.save({ ...delivery, state: "sent" });
    assert.equal(store.knowledge.search(search)[0]?.citations[0]?.url, url);
    assert.equal(store.knowledge.search({ ...search, tag: "release" }).length, 1);
    assert.deepEqual(store.knowledge.search({ ...search, conversationKey: "other" }), []);
    assert.deepEqual(store.knowledge.search({ query: "Gemini", kind: "answer" }), []);
  } finally {
    store.close();
  }
});

test("research continuation only offers completed, delivered work from the same actor and conversation", () => {
  const store = new PlatformStore(":memory:");
  try {
    const original = store.archive.ingest("mock", event(1, "Find the official docs"))!;
    const followup = store.archive.ingest("mock", event(2, "What was the default?"))!;
    const run = store.runs.create(original);
    run.state = "done";
    run.output = "The documented default is false.";
    store.runs.save(run);
    const candidates = () => store.runs.recentDeliveredResearch(followup, run.actorId, run.id);
    const delivery: DeliveryRecord = {
      id: "resume-delivery",
      connectorId: "mock",
      runId: run.id,
      state: "sent",
      action: {
        v: 1,
        kind: "action",
        id: "resume-send",
        ts: run.createdAt,
        payload: {
          type: "message.send",
          conversation: original.message.conversation,
          segments: [],
        },
      },
    };
    const node = {
      id: "resume-research",
      runId: run.id,
      parentId: null,
      kind: "agent",
      name: "research.agent",
      agentId: "research.agent",
      startedAt: run.createdAt,
    } as const;
    store.deliveries.save(delivery);
    store.executions.save({ ...node, state: "failed" });
    assert.deepEqual(candidates(), []);
    store.executions.save({ ...node, state: "done" });
    store.deliveries.save({ ...delivery, state: "unknown" });
    assert.deepEqual(candidates(), []);
    store.deliveries.save(delivery);
    assert.deepEqual(
      candidates().map(({ id }) => id),
      [run.id],
    );
    assert.deepEqual(store.runs.recentDeliveredResearch(followup, "another-actor", run.id), []);
    assert.deepEqual(
      store.runs.recentDeliveredResearch(
        { ...followup, conversationKey: "another-conversation" },
        run.actorId,
        run.id,
      ),
      [],
    );
  } finally {
    store.close();
  }
});

test("session ownership, delivery, concurrent resumes and local evidence stay isolated", async () => {
  const store = new PlatformStore(":memory:");
  try {
    const original = store.archive.ingest("mock", event(1, "first"))!;
    const followup = store.archive.ingest("mock", event(2, "next"))!;
    const run = store.runs.create(original);
    run.state = "done";
    run.output = "ok";
    store.runs.save(run);
    const { actorId, conversationKey } = run;
    const session = {
      sessionId: crypto.randomUUID(),
      template: "coding",
      role: "member",
      runId: run.id,
      rounds: [{ task: "t", findings: ["verified"], recordIds: [] }],
    };
    store.subagents.save(session, conversationKey, actorId);
    const recent = () => store.subagents.recent(followup, actorId);
    assert.deepEqual(recent(), []);
    store.executions.save({
      id: "match",
      name: "research_read",
      kind: "tool",
      agentId: "chat.main",
      parentId: null,
      runId: run.id,
      state: "done",
      startedAt: run.createdAt,
      output: {
        recordId: "res_a",
        tool: "github_list_releases",
        matches: [{ text: "the original", release: "v1" }],
      },
    });
    const excerpts = (actor = actorId) =>
      store.executions.recentExcerpts(conversationKey, actor, followup.message.sentAt);
    assert.deepEqual(excerpts(), []);
    store.deliveries.save({
      id: "d",
      runId: run.id,
      connectorId: "mock",
      state: "sent",
      action: {
        v: 1,
        kind: "action",
        id: "a",
        ts: run.createdAt,
        payload: {
          type: "message.send",
          conversation: original.message.conversation,
          segments: [],
        },
      },
    });
    assert.deepEqual(recent(), [session]);
    assert.equal(excerpts()[0]?.release, "v1");
    assert.equal(excerpts()[0]?.excerpt, "the original");
    assert.deepEqual(excerpts("other"), []);
    assert.deepEqual(store.subagents.recent(followup, "other"), []);
    assert.deepEqual(
      store.subagents.recent({ ...followup, conversationKey: "other" }, actorId),
      [],
    );
    const attempt = () =>
      store.subagents.withSession(session, conversationKey, actorId, async () => "accepted");
    await store.subagents.withSession(session, conversationKey, actorId, async () => {
      assert.deepEqual(await attempt(), { status: "busy" });
    });
    assert.equal(await attempt(), "accepted");
    assert.equal(store.subagents.close(session.sessionId, conversationKey, "other"), false);
    assert.equal(store.subagents.close(session.sessionId, conversationKey, actorId), true);
    assert.deepEqual(await attempt(), { status: "unavailable" });
    assert.deepEqual(recent(), []);
  } finally {
    store.close();
  }
});

test("knowledge finds official model docs and live status independently of RSS and history", () => {
  const store = new PlatformStore(":memory:");
  try {
    const official = { kind: "official" } as const;
    const cases = [
      ["Cloudflare", "状态", "https://www.cloudflarestatus.com/"],
      ["C#", "文档", "https://learn.microsoft.com/en-us/dotnet/csharp/"],
      ["Azure", "状态", "https://azure.status.microsoft/en-us/status/"],
      ["Gemini", "价格", "https://aistudio.google.com/docs/pricing"],
      ["Gemini", "状态", "https://aistudio.google.com/status"],
      ["GPT", "模型", "https://developers.openai.com/api/docs/models"],
      ["Claude", "状态", "https://status.claude.com/"],
      ["DeepSeek", "状态", "https://status.deepseek.com/"],
      ["OpenCode", "状态", "https://status.opencode.ai/"],
      ["OpenCode MCP", "文档", "https://opencode.ai/docs/mcp-servers"],
      ["Avalonia", "文档", "https://docs.avaloniaui.net/docs/welcome"],
      [
        "Copilot",
        "模型",
        "https://docs.github.com/en/copilot/reference/ai-models/supported-models",
      ],
      ["xAI", "模型", "https://docs.grok.com/developers/models"],
      ["Grok", "价格", "https://docs.grok.com/developers/models"],
      ["Grok", "状态", "https://status.x.ai/"],
      ["Grok", "状态", "https://data.x.ai/status/summary.json"],
    ] as const;
    for (const [query, tag, url] of cases) {
      const items = store.knowledge.search({ ...official, query, tag, limit: 4 });
      const entry = items.find(({ id }) => id === url);
      assert.ok(entry, `${query}/${tag} must return ${url}`);
      assert.equal(entry.indexedAt, null);
      assert.deepEqual(entry.citations, [{ url, verifiedAt: null }]);
    }
    assert.deepEqual(store.knowledge.search({ ...official, query: "Grok rust" }), []);
    assert.deepEqual(
      store.knowledge.search({ ...official, query: "GPT", since: "2020-01-01" }),
      [],
    );
    assert.equal(store.knowledge.search({ query: "Grok", tag: "状态" })[0]?.kind, "official");
    assert.equal(
      store.knowledge.search({ ...official, query: "Avalonia API" })[0]?.toolGroup,
      "mcp.avalonia",
    );
  } finally {
    store.close();
  }
});

test("RSS refresh rejects a redirect to a local address before requesting it", async () => {
  const requested: string[] = [];
  const client = new InfoFeedsClient({
    resolveDns: async () => ["93.184.215.14"],
    request: async (input) => {
      requested.push(String(input));
      return new Response(null, { status: 302, headers: { location: "https://127.0.0.1/feed" } });
    },
  });
  await assert.rejects(
    client.fetchRss({ id: "source", name: "Source", url: "https://example.org/feed", tags: [] }),
    /回环/,
  );
  assert.deepEqual(requested, ["https://example.org/feed"]);
});
