import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import test from "node:test";
import { mcpUiResponseSchema } from "@agent-platform/api-contracts";
import {
  createHostHttp,
  createMemoryStorageBacking,
  createScopedHostStorage,
  createVaultFetch,
  loadExtensionPlugin,
  validateToolArgs,
} from "@agent-platform/tools";

test("Host HTTP enforces SSRF guard and neutral user agent", async () => {
  const seenHeaders: Record<string, string>[] = [];
  const http = createHostHttp({
    assertPublicUrl: async (url) => {
      if (url.hostname === "127.0.0.1" || url.hostname === "169.254.169.254") {
        throw new Error(`Blocked private address: ${url.hostname}`);
      }
    },
    fetchImpl: async (_url, init) => {
      const h: Record<string, string> = {};
      new Headers(init?.headers).forEach((v, k) => {
        h[k.toLowerCase()] = v;
      });
      seenHeaders.push(h);
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    },
  });

  await assert.rejects(() => http.fetchPublic("http://127.0.0.1:3100/secret"), /Blocked private/);
  await assert.rejects(
    () => http.fetchPublic("http://169.254.169.254/latest/meta-data/"),
    /Blocked private/,
  );
  await assert.rejects(() => http.fetchPublic("https://user:pass@example.com/"), /credentials/);

  const res = await http.fetchPublic("https://example.com/data.json");
  assert.equal(res.ok, true);
  assert.deepEqual(res.json(), { ok: true });
  assert.ok(seenHeaders[0]?.["user-agent"]?.includes("Mozilla/5.0"));
  assert.ok(!/agent-platform|moshiro/i.test(seenHeaders[0]?.["user-agent"] ?? ""));
});

test("VaultFetch injects secrets strictly for declared HTTPS origins without exposing them", async () => {
  let capturedAuth: string | undefined;
  const http = createHostHttp({
    assertPublicUrl: async () => {},
    fetchImpl: async (_url, init) => {
      capturedAuth = new Headers(init?.headers).get("authorization") ?? undefined;
      return new Response(JSON.stringify({ items: [] }), { status: 200 });
    },
  });
  const vault = createVaultFetch({
    rules: [{ slot: "github.token", allowedOrigins: ["https://api.github.com"] }],
    resolveSecret: (slot) => (slot === "github.token" ? "ghp_host_only_secret" : null),
    http,
  });

  // Undeclared slot blocked
  await assert.rejects(
    () => vault.fetchWithSecret("other.token", "https://api.github.com/user"),
    /not declared/,
  );
  // Wrong origin blocked
  await assert.rejects(
    () => vault.fetchWithSecret("github.token", "https://evil.example.com/steal"),
    /not allowed/,
  );
  // HTTP blocked
  await assert.rejects(
    () => vault.fetchWithSecret("github.token", "http://api.github.com/user"),
    /require HTTPS/,
  );
  // Declared HTTPS origin succeeds and injects Authorization header only on the host side
  const res = await vault.fetchWithSecret(
    "github.token",
    "https://api.github.com/search/repositories?q=test",
  );
  assert.equal(res.ok, true);
  assert.equal(capturedAuth, "Bearer ghp_host_only_secret");
  assert.ok(!res.text.includes("ghp_host_only_secret"));
});

test("validateToolArgs validates types, defaults, enums, and rejects unknown keys", () => {
  const schema = {
    type: "object" as const,
    required: ["query"],
    properties: {
      query: { type: "string" as const, minLength: 2, maxLength: 50 },
      limit: { type: "integer" as const, minimum: 1, maximum: 20, default: 5 },
      mode: { type: "string" as const, enum: ["fast", "deep"] as const },
    },
  };
  assert.deepEqual(validateToolArgs(schema, { query: "rust" }), { query: "rust", limit: 5 });
  assert.throws(() => validateToolArgs(schema, { query: "a" }), />= 2/);
  assert.throws(() => validateToolArgs(schema, { query: "rust", extra: 1 }), /Unexpected/);
  assert.throws(() => validateToolArgs(schema, { query: "rust", mode: "bad" }), /one of/);
});

test("loads zero-dep info-feeds plugin from extensions repo and executes tools through Host API", async (t) => {
  const pluginEntry = resolve(
    process.cwd(),
    "../agent-platform-extensions/mcp/plugins/info-feeds/index.mjs",
  );
  if (!existsSync(pluginEntry)) {
    t.skip("sibling agent-platform-extensions repo not present");
    return;
  }
  const plugin = await loadExtensionPlugin(pluginEntry, {
    catalogDir: resolve(process.cwd(), "../agent-platform-extensions/mcp"),
    httpOptions: {
      assertPublicUrl: async () => {},
      fetchImpl: async (url) => {
        const href = String(url);
        if (href.includes("wikipedia.org")) {
          return new Response(
            JSON.stringify({
              title: "Rust",
              extract: "<b>Rust</b> is a systems programming language.",
              content_urls: { desktop: { page: "https://zh.wikipedia.org/wiki/Rust" } },
            }),
            { status: 200 },
          );
        }
        if (href.includes("hn.algolia.com/api/v1/search?query=")) {
          return new Response(
            JSON.stringify({
              hits: [
                {
                  objectID: "42",
                  title: "Zero-dep Node 24 plugins",
                  url: "https://example.com/node24",
                  story_text: "<p>Fast &amp; clean</p>",
                },
              ],
            }),
            { status: 200 },
          );
        }
        if (href.includes("hn.algolia.com")) {
          return new Response(
            JSON.stringify({
              hits: [{ objectID: "1", title: "HN Front", url: "https://example.com/hn" }],
            }),
            { status: 200 },
          );
        }
        return new Response(
          "<rss><channel><item><title>Demo</title><link>https://example.com/rss</link><description><![CDATA[<b>Hi</b>]]></description></item></channel></rss>",
          {
            status: 200,
          },
        );
      },
    },
  });

  assert.equal(plugin.manifest.id, "info-feeds");
  assert.equal(plugin.manifest.tools.length, 3);

  const wiki = await plugin.invoke("wiki_lookup", { topic: "Rust" });
  assert.ok(wiki.text?.includes("Rust is a systems programming language."));
  assert.ok(!wiki.text?.includes("<b>"));

  const search = await plugin.invoke("info_search", { query: "node24", limit: 3 });
  assert.ok(search.text?.includes("Zero-dep Node 24 plugins"));
  assert.equal(search.sources?.length, 1);

  const digest = await plugin.invoke("info_digest", { category: "engineering", limit: 5 });
  assert.ok(digest.sources && digest.sources.length > 0);
  const ui = await plugin.renderView("preview", {
    state: { viewTab: "items", category: "engineering" },
  });
  const parsedUi = mcpUiResponseSchema.safeParse(ui);
  assert.equal(parsedUi.success, true);
  assert.equal(parsedUi.data?.nodes[0]?.type, "section");
  const sourcesUi = await plugin.renderView("preview", { state: { viewTab: "sources" } });
  assert.equal(mcpUiResponseSchema.safeParse(sourcesUi).success, true);
  await assert.rejects(() => plugin.invoke("info_search", { query: "a" }), />= 2/);
});

test("loads zero-dep web-fetch, search, github, and moshiro plugins through Host API", async (t) => {
  const pluginsRoot = resolve(process.cwd(), "../agent-platform-extensions/mcp/plugins");
  if (!existsSync(pluginsRoot)) {
    t.skip("sibling agent-platform-extensions repo not present");
    return;
  }

  const capturedHeaders: Record<string, Record<string, string>> = {};
  const recordFetch: typeof fetch = async (url, init) => {
    const href = String(url);
    const h: Record<string, string> = {};
    new Headers(init?.headers).forEach((v, k) => {
      h[k.toLowerCase()] = v;
    });
    capturedHeaders[new URL(href).origin] = h;

    if (href.startsWith("https://example.org/article")) {
      return new Response(
        '<html><head><title>Demo Page</title></head><body><p>Hello <b>World</b></p><a href="/next">Next</a></body></html>',
        { status: 200, headers: { "content-type": "text/html" } },
      );
    }
    if (href.startsWith("https://api.exa.ai/search")) {
      return new Response("rate limited", { status: 429 });
    }
    if (href.startsWith("https://api.tavily.com/search")) {
      return new Response(
        JSON.stringify({
          results: [{ url: "https://example.com/t", title: "Tavily Hit", content: "<p>Found</p>" }],
        }),
        { status: 200 },
      );
    }
    if (href.includes("/search/repositories")) {
      return new Response(
        JSON.stringify({
          items: [
            {
              full_name: "org/repo",
              html_url: "https://github.com/org/repo",
              stargazers_count: 10,
              description: "Fast repo",
            },
          ],
        }),
        { status: 200 },
      );
    }
    if (href.includes("/contents/README.md")) {
      return new Response(
        JSON.stringify({
          encoding: "base64",
          content: Buffer.from("# Hello Repo\n", "utf8").toString("base64"),
          size: 13,
          html_url: "https://github.com/org/repo/blob/main/README.md",
        }),
        { status: 200 },
      );
    }
    if (href.includes("/commits")) {
      return new Response(
        JSON.stringify([
          {
            sha: "abcdef1234567",
            commit: { message: "feat: init", author: { date: "2026-12-26T00:00:00Z" } },
            html_url: "https://github.com/org/repo/commit/abcdef1",
          },
        ]),
        { status: 200 },
      );
    }
    if (href.includes("/issues")) {
      return new Response(
        JSON.stringify([
          {
            number: 1,
            title: "Bug #1",
            state: "open",
            html_url: "https://github.com/org/repo/issues/1",
          },
        ]),
        { status: 200 },
      );
    }
    return new Response(
      JSON.stringify({
        items: [
          { title: "Bug #1", state: "open", html_url: "https://github.com/org/repo/issues/1" },
        ],
      }),
      { status: 200 },
    );
  };

  const httpOptions = { assertPublicUrl: async () => {}, fetchImpl: recordFetch };

  const webFetch = await loadExtensionPlugin(resolve(pluginsRoot, "web-fetch/index.mjs"), {
    httpOptions,
  });
  const wfRes = await webFetch.invoke("web_fetch", { url: "https://example.org/article" });
  assert.ok(wfRes.text?.includes("Demo Page"));
  assert.ok(wfRes.text?.includes("Hello") && wfRes.text?.includes("World"));
  assert.ok(!wfRes.text?.includes("<b>"));

  const search = await loadExtensionPlugin(resolve(pluginsRoot, "search/index.mjs"), {
    httpOptions,
    resolveSecret: (slot) =>
      slot === "search.exa" ? "exa-secret" : slot === "search.tavily" ? "tav-secret" : null,
  });
  // Exa returns 429 -> automatically falls back to Tavily with its scoped secret header
  const searchRes = await search.invoke("web_search", { query: "agent plugins" });
  assert.ok(searchRes.text?.includes("Tavily Hit"));
  assert.equal(capturedHeaders["https://api.exa.ai"]?.["x-api-key"], "exa-secret");
  assert.equal(capturedHeaders["https://api.tavily.com"]?.authorization, "Bearer tav-secret");
  assert.ok(!searchRes.text?.includes("tav-secret"));

  const github = await loadExtensionPlugin(resolve(pluginsRoot, "github/index.mjs"), {
    httpOptions,
    resolveSecret: (slot) => (slot === "github.token" ? "gh-secret" : null),
  });
  assert.equal(github.manifest.tools.filter((t) => t.risk === "read").length, 16);
  const repos = await github.invoke("github_search_repositories", { query: "agent" });
  assert.ok(repos.text?.includes("org/repo"));
  assert.equal(capturedHeaders["https://api.github.com"]?.authorization, "Bearer gh-secret");
  assert.ok(!repos.text?.includes("gh-secret"));

  const readme = await github.invoke("github_get_file_contents", {
    owner: "org",
    repo: "repo",
    path: "README.md",
  });
  assert.ok(readme.text?.includes("# Hello Repo"));

  const commits = await github.invoke("github_repo_commits", { owner: "org", repo: "repo" });
  assert.ok(commits.text?.includes("abcdef1") && commits.text?.includes("feat: init"));

  const issues = await github.invoke("github_list_issues", { owner: "org", repo: "repo" });
  assert.ok(issues.text !== undefined);

  const moshiro = await loadExtensionPlugin(resolve(pluginsRoot, "moshiro/index.mjs"), {
    httpOptions,
  });
  const mh = await moshiro.invoke("moshiro_health", {});
  assert.ok(mh.text?.includes("Moshiro"));
});

test("createScopedHostStorage isolates namespaces, validates keys, and enforces byte limits", () => {
  const backing = createMemoryStorageBacking();
  const alpha = createScopedHostStorage(backing, "alpha");
  const beta = createScopedHostStorage(backing, "beta");

  alpha.set("cursor", { page: 3 });
  assert.deepEqual(alpha.get("cursor"), { page: 3 });
  assert.equal(beta.get("cursor"), null);
  assert.deepEqual(alpha.listKeys(), ["cursor"]);
  assert.deepEqual(beta.listKeys(), []);

  assert.throws(() => alpha.set("../escape", 1), /Invalid plugin storage key/);
  assert.throws(() => alpha.set("huge", "x".repeat(300 * 1024)), /exceeds/);

  alpha.delete("cursor");
  assert.equal(alpha.get("cursor"), null);
});
