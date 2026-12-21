import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { ApiClient } from "@agent-platform/api-contracts";
import { PlatformStore } from "@agent-platform/store";
import {
  HybridSearch,
  callSearchMcp,
  parseArxivAtom,
  parseBingRss,
  parseGoogleNewsRss,
  parseHnAlgolia,
  parseWikipediaSearch,
} from "@agent-platform/tools";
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

test("saved search keys are preserved and health checks can target one provider or one key", async () => {
  const directory = await temporaryDirectory("search-key-list");
  const store = new PlatformStore(":memory:");
  const calls: string[] = [];
  try {
    const vault = new CredentialVault(join(directory, "master.key"));
    store.settings.set("builtin-search:configuration", {
      revision: 7,
      enabled: true,
      credentials: {
        exa: [
          {
            id: crypto.randomUUID(),
            encrypted: vault.encrypt("fixture-old-exa"),
            status: "unchecked",
            checkedAt: null,
          },
        ],
        tavily: [
          {
            id: crypto.randomUUID(),
            encrypted: vault.encrypt("fixture-tavily"),
            status: "unchecked",
            checkedAt: null,
          },
        ],
      },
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
    const savedKey = search.view().providers.exa.credentials[0]!;
    const saved = search.patch({
      revision: 7,
      enabled: true,
      credentials: { exa: [{ id: savedKey.id }, { key: "fixture-new-exa" }] },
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
    await search.check({ provider: "exa", credentialId: savedKey.id });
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
  const result = await callSearchMcp(search, { exa: "fixture", tavily: "fixture" }, input, signal);
  assert.deepEqual(result.providers, { exa: "ok", tavily: "ok" });
  assert.deepEqual(
    result.sources.map(({ url }) => url),
    ["https://news.example.org/latest", "https://example.org/undated"],
  );
  assert.deepEqual(
    result.sources.map(({ publishedAt }) => publishedAt),
    ["2026-11-18", null],
  );
  const limited = await callSearchMcp(
    search,
    { exa: "fixture", tavily: "fixture" },
    { ...input, limit: 1 },
    signal,
  );
  assert.deepEqual(limited.sources, result.sources.slice(0, 1));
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
    const href = String(url);
    if (!href.includes("exa.ai") && !href.includes("tavily.com")) {
      return new Response(null, { status: 404 });
    }
    const provider = href.includes("exa.ai") ? "exa" : "tavily";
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
  const merged = await callSearchMcp(search, keys, { query: "public prices" }, signal);
  assert.deepEqual(called, ["exa", "tavily"]);
  assert.equal(merged.sources.length, 1);
  assert.deepEqual(merged.sources[0]?.providers, ["exa", "tavily"]);
  assert.equal(merged.sources[0]?.url, "https://example.org/prices");
  fail = true;
  const partial = await callSearchMcp(search, keys, { query: "public prices" }, signal);
  assert.deepEqual(partial.providers, { exa: "limited", tavily: "ok" });
  assert.deepEqual(partial.sources[0]?.providers, ["tavily"]);
});

test("keyless search follows default research assignments and preserves credentials and opt-outs", async () => {
  const directory = await temporaryDirectory("search-mcp");
  const db = join(directory, "platform.sqlite");
  const keyPath = join(directory, "master.key");
  const fixtureKey = "fixture-key-do-not-return";
  const provider = new HybridSearch(async () => Response.json({ results: [] }));
  let store = new PlatformStore(db);
  try {
    let search = new SearchMcpConfiguration(store, new CredentialVault(keyPath), provider);
    assert.equal(search.view().enabled, true);
    assert.deepEqual(search.view().providers.exa.credentials, []);
    const defaultMcp = new AgentMcp(store, new McpExtensions(store, {}), search);
    assert.deepEqual(defaultMcp.view("research.agent").toolIds, ["web_search"]);
    assert.deepEqual(defaultMcp.view("chat.main").toolIds, []);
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
    store.close();
    store = new PlatformStore(db);
    search = new SearchMcpConfiguration(store, new CredentialVault(keyPath), provider);
    assert.equal(search.view().enabled, false);
    assert.deepEqual(search.tools(), []);
    const exa = search.view().providers.exa.credentials;
    assert.equal(exa.length, 1);
    const keyless = search.patch({
      revision: search.view().revision,
      enabled: true,
      credentials: { exa: [] },
    });
    assert.deepEqual(keyless.providers.exa.credentials, []);
    assert.equal(keyless.enabled, true);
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
    if (!href.includes("exa.ai") && !href.includes("tavily.com")) {
      return new Response(null, { status: 404 });
    }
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

test("free search sources (Bing Web/News, HN Algolia, Wikipedia, arXiv) cross-verify and boost corroborated hits", async () => {
  const bingWebXml = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0"><channel>
  <item>
    <title>Example AI Pricing</title>
    <link>https://example.ai/pricing?utm_source=bing</link>
    <description>Official free tier and rate limits for Example AI.</description>
    <pubDate>Wed, 16 Dec 2026 08:00:00 GMT</pubDate>
  </item>
  <item>
    <title>Example AI Community Guide</title>
    <link>https://community.example.org/guide</link>
    <description>How to use Example AI via OpenCode and third-party gateways.</description>
    <pubDate>Tue, 15 Dec 2026 08:00:00 GMT</pubDate>
  </item>
</channel></rss>`;
  const bingNewsXml = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:News="http://www.bing.com/news"><channel>
  <item>
    <title>Example AI updates free quota</title>
    <link>https://www.bing.com/news/apiclick.aspx?ref=FexRss&amp;url=https%3A%2F%2Fnews.example.org%2Fquota</link>
    <description>Updated daily limits take effect today.</description>
    <pubDate>Wed, 16 Dec 2026 09:00:00 GMT</pubDate>
    <News:Source>TechWire</News:Source>
  </item>
</channel></rss>`;
  const hnJson = {
    hits: [
      {
        objectID: "42001",
        title: "Example AI free tier discussion",
        url: "https://example.ai/pricing/",
        points: 128,
        num_comments: 42,
        created_at: "2026-12-16T10:00:00Z",
      },
    ],
  };
  const wikiJson = {
    query: {
      search: [
        {
          title: "WebSocket",
          snippet: "<span>WebSocket</span> is a computer communications protocol.",
          timestamp: "2026-12-10T00:00:00Z",
        },
      ],
    },
  };
  const arxivXml = `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <entry>
    <id>https://arxiv.org/abs/2612.01234</id>
    <title>Efficient Multi-Hop Search</title>
    <summary>We study multi-hop retrieval across heterogeneous web sources.</summary>
    <published>2026-12-12T00:00:00Z</published>
  </entry>
</feed>`;

  const bingParsed = parseBingRss(bingNewsXml, 5);
  assert.equal(bingParsed[0]!.url, "https://news.example.org/quota");
  assert.ok(bingParsed[0]!.snippet.includes("TechWire"));
  assert.equal(parseHnAlgolia(hnJson, 5)[0]!.url, "https://example.ai/pricing");
  assert.equal(
    parseWikipediaSearch(wikiJson, "en", 3)[0]!.url,
    "https://en.wikipedia.org/wiki/WebSocket",
  );
  assert.equal(parseArxivAtom(arxivXml, 3)[0]!.url, "https://arxiv.org/abs/2612.01234");

  const search = new HybridSearch(async (url) => {
    const href = String(url);
    if (href.includes("exa.ai")) {
      return Response.json({
        results: [
          {
            url: "https://single-source.example.net/post",
            title: "Single Source Post",
            highlights: ["Only Exa returned this."],
          },
          {
            url: "https://example.ai/pricing",
            title: "Example AI Pricing",
            highlights: ["Official pricing page."],
          },
        ],
      });
    }
    if (href.includes("tavily.com")) return new Response(null, { status: 429 });
    if (href.includes("bing.com/news/search")) return new Response(bingNewsXml, { status: 200 });
    if (href.includes("bing.com/search")) return new Response(bingWebXml, { status: 200 });
    if (href.includes("hn.algolia.com")) return Response.json(hnJson);
    if (href.includes("wikipedia.org")) return Response.json(wikiJson);
    if (href.includes("export.arxiv.org")) return new Response(arxivXml, { status: 200 });
    return new Response(null, { status: 404 });
  });

  const result = await search.search(
    { query: "Example AI free pricing", scope: "general" },
    { exa: "fixture-exa", tavily: "fixture-tavily" },
    new AbortController().signal,
  );
  assert.equal(result.providers.exa, "ok");
  assert.equal(result.providers.tavily, "limited");
  assert.equal(result.providers.bing_web, "ok");
  assert.equal(result.providers.hn_algolia, "ok");
  assert.equal(result.crossVerifiedCount, 1);
  // Corroborated URL (exa + bing_web + hn_algolia) must rank first ahead of single-source Exa hit.
  assert.equal(result.sources[0]!.url, "https://example.ai/pricing");
  assert.deepEqual(result.sources[0]!.providers, ["exa", "bing_web", "hn_algolia"]);

  // Publication scope triggers arXiv even when paid providers are absent.
  const pubResult = await search.search(
    { query: "multi-hop search", scope: "publication" },
    {},
    new AbortController().signal,
  );
  assert.equal(pubResult.providers.arxiv, "ok");
  assert.ok(pubResult.sources.some((s) => s.url === "https://arxiv.org/abs/2612.01234"));

  // Concept scope triggers Wikipedia even when paid providers are absent.
  const conceptResult = await search.search(
    { query: "WebSocket", scope: "concept" },
    {},
    new AbortController().signal,
  );
  assert.equal(conceptResult.providers.wikipedia, "ok");
  assert.ok(conceptResult.sources.some((s) => s.url.includes("wikipedia.org/wiki/WebSocket")));
});

test("quick scoped news keeps independent same-title articles, filters hosts and bounds snippets", async () => {
  const calls: string[] = [];
  const search = new HybridSearch(async (url) => {
    calls.push(String(url));
    if (String(url).includes("bing.com/search"))
      return new Response(
        "<rss><channel><item><title>Independent article</title><link>https://outside.example/</link></item></channel></rss>",
      );
    return Response.json({
      results: Array.from({ length: 6 }, (_, i) => ({
        title: "Shared headline with details",
        url: "https://news.example/" + i,
        content: "x".repeat(900),
      })),
    });
  });
  const results = await search.search(
    { query: "Update", scope: "news", domains: ["news.example"], depth: "quick" },
    { tavily: "fixture" },
    new AbortController().signal,
  );
  assert.equal(results.sources.length, 5);
  assert.equal(results.crossVerifiedCount, 0);
  assert.ok(
    results.sources.every(
      (s) => s.snippet.length <= 360 && new URL(s.url).hostname === "news.example",
    ),
  );
  assert.ok(calls.some((url) => url.includes("bing.com/search")));
  assert.equal(calls.length, 2);
});
