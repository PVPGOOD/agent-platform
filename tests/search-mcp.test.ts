import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { ApiClient } from "@agent-platform/api-contracts";
import { PlatformStore } from "@agent-platform/store";
import { HybridSearch, callSearchMcp, parseGoogleNewsRss } from "@agent-platform/tools";
import { AgentMcp } from "../backends/server/src/agent-mcp.js";
import { createApplication } from "../backends/server/src/app.js";
import { CredentialVault } from "../backends/server/src/credentials.js";
import { McpExtensions } from "../backends/server/src/mcp.js";
import { SearchMcpConfiguration } from "../backends/server/src/search-mcp.js";
import { temporaryDirectory } from "./helpers.js";

test("loopback console saves search and Agent MCP configuration without requiring an API token", async () => {
  const directory = await temporaryDirectory("search-local-api");
  const config = {
    host: "127.0.0.1",
    port: 3100,
    databasePath: ":memory:",
    keyPath: join(directory, "master.key"),
    connectorUrl: "ws://127.0.0.1:1",
    connectorToken: "",
    apiToken: "",
  };
  try {
    await assert.rejects(
      createApplication({ ...config, host: "0.0.0.0" }),
      /requires an API_TOKEN/,
    );
    for (const apiToken of ["", "fixture-platform-token"]) {
      const { app } = await createApplication({ ...config, apiToken });
      try {
        const address = await app.listen({ host: config.host, port: 0 });
        const api = new ApiClient(`${address}/api/v1`, apiToken);
        const health = await api.checkSearchMcp();
        assert.deepEqual(health.providers.exa.credentials, []);
        assert.deepEqual((await api.mcpCatalog()).servers, []);
        const request = {
          method: "PATCH" as const,
          url: "/api/v1/mcp/web-search",
          payload: {
            revision: 1,
            enabled: true,
            credentials: { exa: [{ key: "fixture-not-a-real-key" }] },
          },
        };
        const headers = {
          host: "127.0.0.1:3100",
          origin: "http://127.0.0.1:5173",
          ...(apiToken ? { authorization: `Bearer ${apiToken}` } : {}),
        };
        if (apiToken)
          assert.equal(
            (await app.inject({ ...request, headers: { host: headers.host } })).statusCode,
            401,
          );
        assert.equal(
          (await app.inject({ ...request, headers: { ...headers, origin: "https://example.org" } }))
            .statusCode,
          403,
        );
        const saved = await app.inject({ ...request, headers });
        assert.equal(saved.statusCode, 200, saved.body);
        assert.equal(saved.json().providers.exa.credentials.length, 1);
        assert.ok(!saved.body.includes("fixture-not-a-real-key"));
        const selection = await app.inject({
          method: "PUT",
          url: "/api/v1/agents/research.agent/mcp",
          headers,
          payload: { revision: 1, toolIds: ["web_search"] },
        });
        assert.equal(selection.statusCode, 200, selection.body);
        assert.deepEqual(selection.json().toolIds, ["web_search"]);
      } finally {
        await app.close();
      }
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("legacy search keys are preserved and health checks can target one provider or one key", async () => {
  const directory = await temporaryDirectory("search-key-list");
  const store = new PlatformStore(":memory:");
  const calls: string[] = [];
  try {
    const vault = new CredentialVault(join(directory, "master.key"));
    store.settings.set("builtin-search:configuration", {
      revision: 7,
      enabled: true,
      keys: { exa: vault.encrypt("fixture-old-exa"), tavily: vault.encrypt("fixture-tavily") },
      health: {},
    });
    const search = new SearchMcpConfiguration(
      store,
      vault,
      new HybridSearch(async (_url, options) => {
        const key = new Headers(options?.headers).get("Authorization")!;
        calls.push(key);
        return key.endsWith("old-exa")
          ? new Response(null, { status: 401 })
          : Response.json({ results: [] });
      }),
    );
    const legacy = search.view().providers.exa.credentials[0]!;
    const saved = search.patch({
      revision: 7,
      enabled: true,
      credentials: { exa: [{ id: legacy.id }, { key: "fixture-new-exa" }] },
    });
    assert.equal(saved.providers.tavily.credentials.length, 1);
    const checked = await search.check({ provider: "exa" });
    assert.deepEqual(calls, ["Bearer fixture-old-exa", "Bearer fixture-new-exa"]);
    assert.deepEqual(
      checked.providers.exa.credentials.map(({ status }) => status),
      ["auth", "ok"],
    );
    assert.equal(checked.providers.tavily.credentials[0]?.checkedAt, null);
    calls.length = 0;
    await search.check({ provider: "exa", credentialId: legacy.id });
    assert.deepEqual(calls, ["Bearer fixture-old-exa"]);
    assert.ok(!JSON.stringify(search.view()).includes("fixture-old-exa"));
  } finally {
    store.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("dated news maps provider filters, excludes out-of-range results and prioritizes fresher evidence", async () => {
  const search = new HybridSearch(async (url, options) => {
    const exa = String(url).includes("exa.ai");
    const body = JSON.parse(String(options?.body));
    if (exa) {
      assert.equal(body.category, "news");
      assert.equal(body.startPublishedDate, "2026-11-01T00:00:00.000Z");
      assert.equal(body.endPublishedDate, "2026-11-18T23:59:59.999Z");
      assert.deepEqual(body.includeDomains, ["example.org"]);
    } else {
      assert.equal(body.topic, "news");
      assert.equal(body.start_date, "2026-11-01");
      assert.equal(body.end_date, "2026-11-18");
      assert.deepEqual(body.include_domains, ["example.org"]);
    }
    return Response.json({
      results: [
        { url: "https://example.org/undated" },
        { url: "https://example.org/old", publishedDate: "2026-10-30" },
        { url: "https://unrelated.org/other", publishedDate: "2026-11-18" },
        { url: "https://news.example.org/latest", published_date: "2026-11-18" },
      ],
    });
  });
  const input = {
    query: "DDR5 retail prices",
    topic: "news" as const,
    startDate: "2026-11-01",
    endDate: "2026-11-18",
    domains: ["example.org"],
  };
  const signal = new AbortController().signal;
  const response = await callSearchMcp(
    search,
    { exa: "fixture", tavily: "fixture" },
    input,
    signal,
  );
  const result = JSON.parse(response.text[0]!);
  assert.deepEqual(result.providers, { exa: "ok", tavily: "ok" });
  assert.deepEqual(
    result.sources.map((hit: { url: string }) => hit.url),
    ["https://news.example.org/latest", "https://example.org/undated"],
  );
  assert.equal(result.sources[0].publishedAt, "2026-11-18");
  assert.equal(result.sources[1].publishedAt, null);
  await assert.rejects(
    callSearchMcp(
      search,
      { exa: "fixture" },
      {
        ...input,
        startDate: "2026-11-20",
      },
      signal,
    ),
  );
});

test("hybrid search merges duplicate links and retains the surviving provider on failure", async () => {
  let fail = false;
  const called: string[] = [];
  const search = new HybridSearch(async (url, options) => {
    const provider = String(url).includes("exa.ai") ? "exa" : "tavily";
    called.push(provider);
    const body = JSON.parse(String(options?.body));
    assert.equal(body.query, "public prices");
    assert.equal(options?.redirect, "error");
    assert.equal(new Headers(options?.headers).get("Authorization"), `Bearer fixture-${provider}`);
    if (fail && provider === "exa") return new Response(null, { status: 429 });
    return Response.json({
      results: [
        {
          url:
            provider === "exa"
              ? "https://example.org/prices?utm_source=search#section"
              : "https://example.org/prices/",
          title: "Public prices",
          highlights: ["Summary"],
        },
      ],
    });
  });
  const keys = { exa: "fixture-exa", tavily: "fixture-tavily" };
  const signal = new AbortController().signal;
  const first = await callSearchMcp(search, keys, { query: "public prices" }, signal);
  const merged = JSON.parse(first.text[0]!);
  assert.deepEqual(called, ["exa", "tavily"]);
  assert.equal(merged.sources.length, 1);
  assert.deepEqual(merged.sources[0].providers, ["exa", "tavily"]);
  assert.equal(merged.sources[0].url, "https://example.org/prices");
  fail = true;
  const partial = JSON.parse(
    (await callSearchMcp(search, keys, { query: "public prices" }, signal)).text[0]!,
  );
  assert.deepEqual(partial.providers, { exa: "limited", tavily: "ok" });
  assert.deepEqual(partial.sources[0].providers, ["tavily"]);
});

test("search credentials are durable and enabling the MCP does not grant any Agent access", async () => {
  const directory = await temporaryDirectory("search-mcp");
  const db = join(directory, "platform.sqlite");
  const keyPath = join(directory, "master.key");
  const fixtureKey = "fixture-key-do-not-return";
  const provider = new HybridSearch(async () => Response.json({ results: [] }));
  let store = new PlatformStore(db);
  try {
    let search = new SearchMcpConfiguration(store, new CredentialVault(keyPath), provider);
    assert.throws(() => search.patch({ revision: 1, enabled: true }));
    const saved = search.patch({
      revision: 1,
      enabled: true,
      credentials: { exa: [{ key: fixtureKey }] },
    });
    assert.equal(saved.providers.exa.credentials.length, 1);
    assert.ok(!JSON.stringify(saved).includes(fixtureKey));
    const record = store.settings.get("builtin-search:configuration");
    assert.ok(record);
    assert.ok(!JSON.stringify(record).includes(fixtureKey));
    store.close();
    store = new PlatformStore(db);
    search = new SearchMcpConfiguration(store, new CredentialVault(keyPath), provider);
    assert.equal((await search.check()).providers.exa.credentials[0]?.status, "ok");
    const agentMcp = new AgentMcp(store, new McpExtensions(store, {}), search);
    assert.deepEqual(agentMcp.tools("chat.main"), []);
    assert.ok(
      agentMcp.view("chat.main").tools.some((tool) => tool.id === "web_search" && tool.available),
    );
    assert.equal(agentMcp.view("research.agent").usesDefault, true);
    assert.deepEqual(
      agentMcp.tools("research.agent").map((tool) => tool.contract.name),
      ["web_search"],
    );
    // Explicitly removing web_search persists as custom override; saving default restores dynamic sync.
    const removed = agentMcp.save("research.agent", { revision: 1, toolIds: [] });
    assert.equal(removed.usesDefault, false);
    assert.deepEqual(agentMcp.tools("research.agent"), []);
    const restored = agentMcp.save("research.agent", {
      revision: removed.revision,
      toolIds: ["web_search"],
    });
    assert.equal(restored.usesDefault, true);
    assert.deepEqual(agentMcp.tools("chat.main"), []);
    const selected = agentMcp.tools("research.agent")[0]!;
    const bound = selected.bind({ read: () => [], delegate: async () => [] });
    search.patch({ revision: saved.revision, enabled: false });
    assert.deepEqual(agentMcp.tools("research.agent"), []);
    await assert.rejects(
      async () =>
        bound.handler(
          { query: "public prices" },
          {
            actorId: "fixture",
            role: "member",
            conversationId: "test",
            runId: "test",
            allowedTools: ["web_search"],
            signal: new AbortController().signal,
          },
        ),
      /已禁用/,
    );
  } finally {
    store.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("news search aggregates Google News RSS, caps per-host results and falls back when paid providers fail", async () => {
  const sampleRss = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0"><channel>
  <item>
    <title>印尼新副总统走访巴布亚 - 联合早报</title>
    <link>https://news.google.com/rss/articles/item1</link>
    <pubDate>Mon, 14 Dec 2026 12:00:00 GMT</pubDate>
    <source url="https://www.zaobao.com.sg">联合早报</source>
  </item>
  <item>
    <title>美印达成34亿美元合作协议 - 路透社</title>
    <link>https://news.google.com/rss/articles/item2</link>
    <pubDate>Sun, 13 Dec 2026 10:00:00 GMT</pubDate>
    <source url="https://www.reuters.com">路透社</source>
  </item>
  <item>
    <title>过旧的历史新闻 - 旧报</title>
    <link>https://news.google.com/rss/articles/old</link>
    <pubDate>Sun, 01 Nov 2026 10:00:00 GMT</pubDate>
    <source url="https://old.example.org">旧报</source>
  </item>
</channel></rss>`;
  const parsed = parseGoogleNewsRss(sampleRss, 5, "2026-12-08", "2026-12-16");
  assert.equal(parsed.length, 2);
  assert.ok(parsed[0]!.snippet.includes("联合早报"));
  assert.equal(parsed[0]!.publishedAt, "2026-12-14");

  const search = new HybridSearch(async (url) => {
    const href = String(url);
    if (href.includes("news.google.com/rss/search")) {
      return new Response(sampleRss, {
        status: 200,
        headers: { "Content-Type": "application/rss+xml" },
      });
    }
    return new Response(null, { status: 429 });
  });
  const result = await search.search(
    { query: "印尼 近期 新闻", scope: "news", startDate: "2026-12-08", endDate: "2026-12-16" },
    { exa: "fixture-exa", tavily: "fixture-tavily" },
    new AbortController().signal,
  );
  assert.equal(result.providers.exa, "limited");
  assert.equal(result.providers.tavily, "limited");
  assert.equal(result.providers.google_news, "ok");
  assert.equal(result.sources.length, 2);
  assert.deepEqual(result.sources[0]!.providers, ["google_news"]);
});

test("deep web_search enables advanced provider depth and preserves longer evidence snippets", async () => {
  const longText = "详细事实证据。".repeat(260);
  const seen: Record<string, unknown> = {};
  const search = new HybridSearch(async (url, options) => {
    const href = String(url);
    const body = JSON.parse(String(options?.body));
    if (href.includes("exa.ai")) {
      seen.exa = body;
      return Response.json({
        results: [
          {
            url: "https://reuters.com/world/sample-deep",
            title: "Deep Sample",
            highlights: ["要点一"],
            text: longText,
            publishedDate: "2026-12-15",
          },
        ],
      });
    }
    seen.tavily = body;
    return Response.json({
      results: [
        {
          url: "https://apnews.com/article/sample-deep",
          title: "AP Deep Sample",
          content: longText,
          published_date: "2026-12-15",
        },
      ],
    });
  });
  const result = await search.search(
    { query: "deep technical breakdown", scope: "docs", depth: "deep" },
    { exa: "fixture-exa", tavily: "fixture-tavily" },
    new AbortController().signal,
  );
  assert.equal((seen.tavily as { search_depth: string }).search_depth, "advanced");
  assert.equal((seen.tavily as { chunks_per_source: number }).chunks_per_source, 3);
  assert.equal(
    (seen.exa as { contents: { text: { maxCharacters: number } } }).contents.text.maxCharacters,
    1600,
  );
  assert.ok(result.sources[0]!.snippet.length > 1000);
  assert.ok(result.sources[0]!.snippet.length <= 1600);
});
