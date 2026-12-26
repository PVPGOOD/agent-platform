import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { PlatformStore } from "@agent-platform/store";
import {
  InfoFeedsClient,
  parseAnthropicHtml,
  parseRssOrAtom,
  resolveSearchFilters,
} from "@agent-platform/tools";
import { BuiltinMcpRegistry } from "../backends/server/src/builtin-mcp.js";
import { CredentialVault } from "../backends/server/src/credentials.js";
import { ExtensionPluginMcpAdapter } from "../backends/server/src/extensions/plugin-adapter.js";

test("resolveSearchFilters converts timeRange into absolute Asia/Shanghai date bounds", () => {
  const res = resolveSearchFilters({
    query: "Model Context Protocol",
    scope: "concept",
    timeRange: "30d",
  });
  assert.equal(res.scope, "concept");
  assert.equal(res.topic, "general");
  assert.ok(res.startDate && /^\d{4}-\d{2}-\d{2}$/.test(res.startDate));
  assert.ok(res.endDate && /^\d{4}-\d{2}-\d{2}$/.test(res.endDate));
  assert.ok(res.startDate <= res.endDate);
});

test("parseRssOrAtom parses RSS 2.0 and Atom entries cleanly", () => {
  const rss = `<?xml version="1.0"?>
  <rss version="2.0"><channel>
    <item>
      <title><![CDATA[Introducing GPT-Next]]></title>
      <link>https://openai.com/index/gpt-next/</link>
      <description><![CDATA[<p>New reasoning model.</p>]]></description>
      <pubDate>Mon, 14 Dec 2026 08:00:00 GMT</pubDate>
    </item>
  </channel></rss>`;
  const items = parseRssOrAtom(rss, {
    id: "openai",
    name: "OpenAI News",
    category: "official_blogs",
    tags: ["ai", "openai"],
  });
  assert.equal(items.length, 1);
  assert.equal(items[0]?.title, "Introducing GPT-Next");
  assert.equal(items[0]?.summary, "New reasoning model.");
  assert.equal(items[0]?.untrusted, true);

  const atom = `<?xml version="1.0"?>
  <feed xmlns="http://www.w3.org/2005/Atom">
    <entry>
      <title>Building effective agents</title>
      <link rel="alternate" href="https://simonwillison.net/2026/Dec/14/agents/" />
      <summary>Notes on tool loops.</summary>
      <updated>2026-12-14T09:00:00Z</updated>
    </entry>
  </feed>`;
  const atomItems = parseRssOrAtom(atom, {
    id: "simon_willison",
    name: "Simon Willison",
    category: "engineering",
    tags: ["ai"],
  });
  assert.equal(atomItems.length, 1);
  assert.equal(atomItems[0]?.url, "https://simonwillison.net/2026/Dec/14/agents/");
});

test("parseAnthropicHtml extracts engineering and news articles", () => {
  const html = `<html><body>
    <a href="/engineering/building-effective-agents">Building effective agents Dec 10, 2026</a>
    <a href="/news/claude-4">Claude 4 release Dec 12, 2026</a>
  </body></html>`;
  const items = parseAnthropicHtml(html, "https://www.anthropic.com");
  assert.equal(items.length, 2);
  assert.equal(items[0]?.url, "https://www.anthropic.com/engineering/building-effective-agents");
  assert.ok(items[0]?.publishedAt?.startsWith("2026-12-10"));
});

test("InfoFeedsClient aggregates HN, HF Papers, and boosts preferred user topics", async () => {
  const nowIso = new Date().toISOString();
  const fakeFetch = (async (input: string | URL) => {
    const url = String(input);
    if (url.includes("hn.algolia.com")) {
      return new Response(
        JSON.stringify({
          hits: [
            {
              objectID: "1001",
              title: "Show HN: Lightweight .NET 11 Bot Framework",
              url: "https://example.com/dotnet-bot",
              points: 120,
              num_comments: 35,
              created_at: nowIso,
            },
            {
              objectID: "1002",
              title: "Random CSS trick",
              url: "https://example.com/css",
              points: 300,
              num_comments: 80,
              created_at: nowIso,
            },
          ],
        }),
        { status: 200 },
      );
    }
    if (url.includes("huggingface.co/api/daily_papers")) {
      return new Response(
        JSON.stringify([
          {
            title: "Agentic Context Offloading",
            publishedAt: nowIso,
            paper: { id: "2612.00001", upvotes: 95, summary: "Offload tool outputs to JSON." },
          },
        ]),
        { status: 200 },
      );
    }
    return new Response("not found", { status: 404 });
  }) as typeof fetch;

  const client = new InfoFeedsClient({
    request: fakeFetch,
    resolveDns: async () => ["93.184.216.34"],
  });

  const digest = await client.digest(
    {
      category: "all",
      timeRange: "7d",
      sources: ["hn", "hf_papers"],
      preferTopics: [".NET 11", "Bot"],
      limit: 5,
      refresh: true,
    },
    { enabledToolsets: ["community", "papers"] },
  );
  assert.equal(digest.items.length, 3);
  // Topic boost lifts the .NET 11 story above higher-point generic CSS story
  assert.equal(digest.items[0]?.source, "hn");
  assert.match(digest.items[0]?.title ?? "", /\.NET 11/);
});

test("info-feeds extension plugin auto-registers in BuiltinMcpRegistry", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-platform-info-feeds-"));
  const store = new PlatformStore(path.join(dir, "platform.sqlite"));
  const vault = new CredentialVault(path.join(dir, "master.key"));
  const adapter = await ExtensionPluginMcpAdapter.create({
    entryFilePath: path.resolve("../agent-platform-extensions/mcp/plugins/info-feeds/index.mjs"),
    catalogDir: path.resolve("../agent-platform-extensions/mcp"),
    store,
    vault,
  });
  const registry = new BuiltinMcpRegistry().register(adapter);
  try {
    const initial = registry.list().find((item) => item.id === "info-feeds")!;
    assert.equal(initial.enabled, false);
    assert.equal(initial.tools.length, 3);
    assert.equal(initial.toolsets.length, 7);
    assert.ok(initial.uiViews?.some((v) => v.id === "preview"));

    const enabled = registry.patch("info-feeds", {
      revision: initial.revision,
      enabled: true,
      values: { customRssUrls: "https://example.com/rss.xml" },
    });
    assert.equal(enabled.enabled, true);
    assert.equal(registry.tools().length, 3);
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("InfoFeedsClient wikiLookup fetches Wikipedia summary and falls back cleanly", async () => {
  const fakeFetch = (async (input: string | URL) => {
    const url = String(input);
    if (url.includes("en.wikipedia.org/w/api.php") && url.includes("list=search")) {
      return new Response(
        JSON.stringify({
          query: {
            search: [
              { title: "QUIC", snippet: "QUIC is a transport layer protocol" },
              { title: "HTTP/3", snippet: "HTTP/3 runs over QUIC" },
            ],
          },
        }),
        { status: 200 },
      );
    }
    if (url.includes("en.wikipedia.org/api/rest_v1/page/summary/QUIC")) {
      return new Response(
        JSON.stringify({
          title: "QUIC",
          description: "General-purpose transport layer network protocol",
          extract: "QUIC is a general-purpose transport layer network protocol designed by Google.",
          content_urls: { desktop: { page: "https://en.wikipedia.org/wiki/QUIC" } },
        }),
        { status: 200 },
      );
    }
    return new Response("not found", { status: 404 });
  }) as typeof fetch;

  const client = new InfoFeedsClient({
    request: fakeFetch,
    resolveDns: async () => ["91.198.174.192"],
  });
  const res = await client.wikiLookup({ query: "QUIC", lang: "auto", includeDetails: false });
  assert.ok(res.found);
  assert.equal(res.lang, "en");
  assert.equal(res.title, "QUIC");
  assert.match(res.summary, /transport layer network protocol/);
});

test("InfoFeedsClient parses CISA KEV and GitHub Security Advisories under security toolset", async () => {
  const today = new Date().toISOString().slice(0, 10);
  const fakeFetch = (async (input: string | URL) => {
    const url = String(input);
    if (url.includes("known_exploited_vulnerabilities.json")) {
      return new Response(
        JSON.stringify({
          vulnerabilities: [
            {
              cveID: "CVE-2026-99999",
              vendorProject: "ExampleVendor",
              product: "EdgeGateway",
              vulnerabilityName: "Remote Code Execution",
              dateAdded: today,
              shortDescription: "Active exploitation in the wild.",
              knownRansomwareCampaignUse: "Known",
            },
          ],
        }),
        { status: 200 },
      );
    }
    if (url.includes("api.github.com/advisories")) {
      return new Response(
        JSON.stringify([
          {
            ghsa_id: "GHSA-test-1234-5678",
            cve_id: "CVE-2026-88888",
            html_url: "https://github.com/advisories/GHSA-test-1234-5678",
            summary: "Prototype pollution in demo-pkg",
            severity: "high",
            published_at: new Date().toISOString(),
            vulnerabilities: [{ package: { ecosystem: "npm", name: "demo-pkg" } }],
          },
        ]),
        { status: 200 },
      );
    }
    return new Response("<rss><channel></channel></rss>", { status: 200 });
  }) as typeof fetch;

  const client = new InfoFeedsClient({
    request: fakeFetch,
    resolveDns: async () => ["93.184.216.34"],
  });
  const res = await client.digest(
    { category: "security", timeRange: "7d", limit: 10, refresh: true },
    { enabledToolsets: ["security"] },
  );
  assert.ok(res.items.some((item) => item.id === "cisa_kev:CVE-2026-99999"));
  assert.ok(res.items.some((item) => item.id === "ghsa:GHSA-test-1234-5678"));
});

test("feed search filters before fetch, deduplicates tracking links and isolates custom feed caches", async () => {
  const calls: string[] = [];
  const now = new Date().toUTCString();
  const client = new InfoFeedsClient({
    resolveDns: async () => ["93.184.216.34"],
    request: async (url) => {
      const host = new URL(String(url)).hostname;
      calls.push(host);
      return new Response(
        "<rss><channel>" +
          ["?utm_source=a", "?utm_source=b", "?id=2"]
            .map(
              (s) =>
                "<item><title>Runtime release</title><link>https://" +
                host +
                "/article" +
                s +
                "</link><pubDate>" +
                now +
                "</pubDate></item>",
            )
            .join("") +
          "</channel></rss>",
      );
    },
  });
  const options = {
    enabledToolsets: ["world_news" as const],
    customRssUrls: ["https://one.example/rss"],
  };
  const input = {
    query: "Runtime",
    category: "engineering",
    timeRange: "7d",
    minPoints: 10,
    limit: 5,
  } as const;
  const first = await client.search(input, options);
  assert.equal(first.items.length, 2);
  assert.equal(client.listSources(options).find((x) => x.id === "custom_1")?.cachedCount, 3);
  await client.search(input, options);
  const changed = { ...options, customRssUrls: ["https://two.example/rss"] };
  assert.equal(client.listSources(changed).find((x) => x.id === "custom_1")?.cachedCount, null);
  const second = await client.search(input, changed);
  assert.equal(new URL(second.items[0]!.url).hostname, "two.example");
  assert.deepEqual(calls, ["one.example", "two.example"]);
  await assert.rejects(client.search(input, changed, AbortSignal.abort()), { name: "AbortError" });
});
