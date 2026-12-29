import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { PlatformStore } from "@agent-platform/store";
import { loadExtensionPlugin } from "@agent-platform/tools";
import { BuiltinMcpRegistry } from "../backends/server/src/builtin-mcp.js";
import { CredentialVault } from "../backends/server/src/credentials.js";
import { ExtensionManager } from "../backends/server/src/extensions/index.js";
import { McpExtensions } from "../backends/server/src/mcp.js";

const searchPluginEntry = resolve(
  process.cwd(),
  "../agent-platform-extensions/mcp/plugins/search/index.mjs",
);

test("extension search plugin runs Exa + Tavily concurrently with cross-verification and URL deduplication", async (t) => {
  if (!existsSync(searchPluginEntry)) {
    t.skip("sibling agent-platform-extensions repo not present");
    return;
  }
  const seenUrls: string[] = [];
  const plugin = await loadExtensionPlugin(searchPluginEntry, {
    resolveSecrets: (slot) =>
      slot === "search.exa" ? ["exa-key-1"] : slot === "search.tavily" ? ["tavily-key-1"] : [],
    httpOptions: {
      assertPublicUrl: async () => {},
      fetchImpl: async (input, init) => {
        const href = String(input);
        seenUrls.push(href);
        if (href.startsWith("https://api.exa.ai/")) {
          const body = JSON.parse(String(init?.body ?? "{}")) as { startPublishedDate?: string };
          assert.ok(body.startPublishedDate, "Exa request should receive timeRange start date");
          return Response.json({
            results: [
              {
                url: "https://docs.example.com/pricing/?utm_source=exa#top",
                title: "Official Pricing",
                highlights: ["Pro plan costs $20/month with 100k quota."],
                publishedDate: "2026-12-20T00:00:00.000Z",
              },
              {
                url: "https://blog.example.com/release",
                title: "Release Notes",
                text: "v2.0 shipped with faster tool execution.",
                publishedDate: "2026-12-22T00:00:00.000Z",
              },
            ],
          });
        }
        if (href.startsWith("https://api.tavily.com/")) {
          const body = JSON.parse(String(init?.body ?? "{}")) as { start_date?: string };
          assert.ok(body.start_date, "Tavily request should receive timeRange start_date");
          return Response.json({
            results: [
              {
                url: "https://docs.example.com/pricing",
                title: "Official Pricing",
                content: "Pro plan is $20/month.",
                published_date: "2026-12-20",
              },
            ],
          });
        }
        return new Response("", { status: 503 });
      },
    },
  });

  const res = await plugin.invoke("web_search", {
    query: "example pro pricing",
    timeRange: "30d",
    scope: "docs",
  });
  const data = res.data as {
    crossVerifiedCount: number;
    sources: Array<{ url: string; providers: string[]; publishedAt: string | null }>;
    providers: Record<string, string>;
  };
  assert.ok(seenUrls.some((u) => u.startsWith("https://api.exa.ai/")));
  assert.ok(seenUrls.some((u) => u.startsWith("https://api.tavily.com/")));
  assert.equal(data.providers.exa, "ok");
  assert.equal(data.providers.tavily, "ok");
  assert.equal(data.crossVerifiedCount, 1);
  assert.equal(data.sources[0]!.url, "https://docs.example.com/pricing");
  assert.deepEqual(data.sources[0]!.providers.sort(), ["exa", "tavily"]);
});

test("extension search plugin falls back to free public sources without API keys and rotates keys on 429", async (t) => {
  if (!existsSync(searchPluginEntry)) {
    t.skip("sibling agent-platform-extensions repo not present");
    return;
  }
  const bingXml = `<?xml version="1.0"?><rss><channel><item><title>Public Guide</title><link>https://www.bing.com/news/apiclick.aspx?url=${encodeURIComponent("https://official.example.org/guide?utm_medium=rss")}</link><description>Official guide summary</description><pubDate>Mon, 21 Dec 2026 08:00:00 GMT</pubDate></item></channel></rss>`;
  const freePlugin = await loadExtensionPlugin(searchPluginEntry, {
    httpOptions: {
      assertPublicUrl: async () => {},
      fetchImpl: async (input) => {
        const href = String(input);
        if (href.includes("bing.com/search")) {
          return new Response(bingXml, { headers: { "content-type": "application/xml" } });
        }
        if (href.includes("hn.algolia.com")) {
          return Response.json({
            hits: [
              {
                objectID: "42",
                title: "Guide Discussion",
                url: "https://official.example.org/guide",
                points: 120,
                num_comments: 30,
                created_at: "2026-12-21T09:00:00.000Z",
              },
            ],
          });
        }
        return new Response("", { status: 404 });
      },
    },
  });

  const freeRes = await freePlugin.invoke("web_search", { query: "official guide" });
  const freeData = freeRes.data as {
    crossVerifiedCount: number;
    sources: Array<{ url: string; providers: string[] }>;
    providers: Record<string, string>;
  };
  assert.equal(freeData.providers.exa, "not_configured");
  assert.equal(freeData.providers.bing_web, "ok");
  assert.equal(freeData.providers.hn_algolia, "ok");
  assert.equal(freeData.crossVerifiedCount, 1);
  assert.equal(freeData.sources[0]!.url, "https://official.example.org/guide");

  const seenAuths: string[] = [];
  const rotatingPlugin = await loadExtensionPlugin(searchPluginEntry, {
    resolveSecrets: (slot) => (slot === "search.exa" ? ["exa-rate-limited", "exa-backup"] : []),
    httpOptions: {
      assertPublicUrl: async () => {},
      fetchImpl: async (input, init) => {
        const href = String(input);
        if (href.startsWith("https://api.exa.ai/")) {
          const auth = new Headers(init?.headers).get("x-api-key") ?? "";
          seenAuths.push(auth);
          if (auth.includes("exa-rate-limited")) return new Response("limited", { status: 429 });
          return Response.json({
            results: [{ url: "https://docs.example.org/ok", title: "OK", text: "Rotated key ok" }],
          });
        }
        return new Response("", { status: 503 });
      },
    },
  });
  const rotated = await rotatingPlugin.invoke("web_search", {
    query: "rotation check",
    provider: "exa",
  });
  assert.deepEqual(seenAuths, ["exa-rate-limited", "exa-backup"]);
  assert.match(rotated.text ?? "", /docs\.example\.org\/ok/);

  const failingPlugin = await loadExtensionPlugin(searchPluginEntry, {
    httpOptions: {
      assertPublicUrl: async () => {},
      fetchImpl: async () => new Response("down", { status: 503 }),
    },
  });
  const failed = await failingPlugin.invoke("web_search", { query: "all fail", provider: "exa" });
  assert.equal((failed.data as { isError?: boolean })?.isError, true);
});

test("ExtensionManager migrates legacy builtin-search:configuration keys into unified search plugin", async (t) => {
  const catalogPath = resolve(process.cwd(), "../agent-platform-extensions/mcp/catalog.json");
  if (!existsSync(catalogPath)) {
    t.skip("sibling agent-platform-extensions repo not present");
    return;
  }
  const dir = mkdtempSync(join(tmpdir(), "search-migration-"));
  const store = new PlatformStore(":memory:");
  try {
    const vault = new CredentialVault(join(dir, "master.key"));
    store.settings.set("builtin-search:configuration", {
      revision: 3,
      enabled: true,
      credentials: {
        exa: [
          { id: "k1", encrypted: vault.encrypt("exa-old-1"), status: "ok", checkedAt: null },
          { id: "k2", encrypted: vault.encrypt("exa-old-2"), status: "ok", checkedAt: null },
        ],
        tavily: [
          { id: "t1", encrypted: vault.encrypt("tav-old-1"), status: "ok", checkedAt: null },
        ],
      },
    });
    const registry = new BuiltinMcpRegistry();
    const mcp = new McpExtensions(store, {});
    const extensions = new ExtensionManager(store, mcp, {
      dataDir: dir,
      localMcpCatalog: catalogPath,
      builtinRegistry: registry,
      vault,
    });
    await extensions.reloadMcpPlugins();

    const searchAdapter = extensions.pluginAdapter("search");
    assert.ok(searchAdapter, "unified search extension plugin should be mounted");
    assert.equal(searchAdapter.revealSecret("search.exa"), "exa-old-1,exa-old-2");
    assert.equal(searchAdapter.revealSecret("search.tavily"), "tav-old-1");
    assert.equal(registry.get("search").builtinView().enabled, true);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
