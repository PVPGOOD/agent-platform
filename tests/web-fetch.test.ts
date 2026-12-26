import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  assertSafePublicUrl,
  callWebFetchMcp,
  extractHtmlContent,
  isBlockedIp,
  sanitizeMarkdownContent,
  stripXmlHtmlText,
  ToolArtifactStore,
  WebFetchClient,
  type RawToolArtifact,
} from "@agent-platform/tools";
import { PlatformStore } from "@agent-platform/store";
import { BuiltinMcpRegistry } from "../backends/server/src/builtin-mcp.js";
import { CredentialVault } from "../backends/server/src/credentials.js";
import { ExtensionPluginMcpAdapter } from "../backends/server/src/extensions/plugin-adapter.js";

test("docsQuery ranks the full navigation before sampling and preserves hits after offload", async () => {
  const url = "https://docs.example.com/docs/";
  const noise = Array.from({ length: 32 }, (_, i) => `<a href="/${i}">Other</a>`).join("");
  const html = `<html><body><aside>${noise}
    <a href="https://other.example.com/">流式会话</a>
    <a href="https://user@docs.example.com/">流式会话</a>
    <a href="#here">流式会话</a>
    <a href="stream#x"><!--[--><b>流式会话</b><!--]--></a>
    <a href="stream">流式会话</a>
    </aside><main>${"Overview ".repeat(120)}</main></body></html>`;
  let requests = 0;
  const client = new WebFetchClient({
    resolveDns: async () => ["93.184.216.34"],
    request: async () => {
      requests++;
      return new Response(html, { headers: { "content-type": "text/html" } });
    },
  });
  const page = await client.fetchPage({
    url,
    docsQuery: "流式会话",
    includeLinks: true,
    mode: "http",
  });
  assert.equal(requests, 1);
  assert.deepEqual(page.links, [{ text: "流式会话", url: url + "stream" }]);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "docs-links-"));
  try {
    const store = new ToolArtifactStore("docs", dir, 240);
    assert.deepEqual(store.maybeOffload("web_fetch", page)?.links, page.links);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  const normal = await client.fetchPage({ url, includeLinks: true, mode: "http" });
  assert.equal(normal.links.length, 25);
  assert.ok(!normal.links.some((x) => x.url.endsWith("stream")));
});

test("docsQuery reads Markdown and sitemap entries beyond the excerpt and rejects false index hits", async () => {
  const url = "https://docs.example.com/";
  const client = new WebFetchClient({
    resolveDns: async () => ["93.184.216.34"],
    request: async (input) => {
      if (String(input).endsWith("xml"))
        return new Response(
          `<urlset>${Array.from({ length: 12 }, (_, i) => `<url><loc>${url}api-call/${i}</loc></url>`).join("")}</urlset>`,
          { headers: { "content-type": "text/xml" } },
        );
      if (String(input).endsWith("txt"))
        return new Response(
          "Intro ".repeat(150) + "\n\n    [MCP servers](/code)\n\n- [**MCP** servers](/mcp)\n",
        );
      return new Response("<html><body>Welcome</body></html>", {
        headers: { "content-type": "text/html" },
      });
    },
  });
  const md = await client.fetchPage({
    url: url + "llms.txt",
    docsQuery: "MCP servers",
    maxChars: 500,
  });
  assert.deepEqual(md.links, [{ text: "MCP servers", url: url + "mcp" }]);
  const xml = await client.fetchPage({ url: url + "sitemap.xml", docsQuery: "api call" });
  assert.equal(xml.links.length, 8);
  assert.equal(xml.links[0]?.url, url + "api-call/0");
  assert.deepEqual(
    (await client.fetchPage({ url, docsQuery: "MCP servers", mode: "http" })).links,
    [],
  );
});

test("SSRF guard blocks loopback, private IPv4/IPv6, link-local, and local hostnames", async () => {
  assert.equal(isBlockedIp("127.0.0.1"), true);
  assert.equal(isBlockedIp("10.0.0.5"), true);
  assert.equal(isBlockedIp("172.16.1.1"), true);
  assert.equal(isBlockedIp("192.168.1.10"), true);
  assert.equal(isBlockedIp("169.254.169.254"), true);
  assert.equal(isBlockedIp("::1"), true);
  assert.equal(isBlockedIp("::ffff:127.0.0.1"), true);
  assert.equal(isBlockedIp("93.184.216.34"), false);

  await assert.rejects(() => assertSafePublicUrl("http://localhost:3100/api/v1/health"));
  await assert.rejects(() => assertSafePublicUrl("http://127.0.0.1:8080/"));
  await assert.rejects(() => assertSafePublicUrl("file:///C:/Windows/win.ini"));
  await assert.rejects(() =>
    assertSafePublicUrl("https://evil.example.com", async () => ["10.0.0.2"]),
  );

  const safe = await assertSafePublicUrl("https://docs.example.com/guide", async () => [
    "93.184.216.34",
  ]);
  assert.equal(safe.href, "https://docs.example.com/guide");
});

test("WebFetchClient extracts clean text/links from static HTML and falls back to browser on SPA shells", async () => {
  const staticHtml = `<!doctype html>
    <html>
      <head>
        <title>ShiroBot Docs</title>
        <meta name="description" content="Modular C# bot framework">
        <style>.hidden{display:none}</style>
      </head>
      <body>
        <main>
          <div data-state='{"marker":"<|end|>","hydration":"ignore embedded state"}'></div>
          <h1>ShiroBot</h1>
          <p>A lightweight modular bot framework built on .NET 11 with plugins and adapters. Read more in the guide below to get started quickly with your own plugin project.</p>
          <ul>
            <li><a href="/plugin/index">Plugin Guide</a></li>
            <li><a href="https://github.com/ShirokaProject/ShiroBot">GitHub Repo</a></li>
          </ul>
        </main>
        <script>console.log("ignore me")</script>
      </body>
    </html>`;

  const spaShellHtml = `<!doctype html>
    <html>
      <head><title>SPA App</title></head>
      <body>
        <div id="root"></div>
        <noscript>You need to enable JavaScript to run this app.</noscript>
        <script src="/bundle.js"></script>
      </body>
    </html>`;

  const renderedDom = `<!doctype html>
    <html>
      <head><title>SPA Rendered</title></head>
      <body>
        <main>
          <h1>Rendered Official Site</h1>
          <p>Dynamic content hydrated by client-side JavaScript inside headless browser.</p>
        </main>
      </body>
    </html>`;

  let browserCalls = 0;
  const fakeFetch: typeof fetch = async (input) => {
    const url = String(input);
    if (url.includes("static.example.com")) {
      return new Response(staticHtml, {
        status: 200,
        headers: { "content-type": "text/html; charset=utf-8" },
      });
    }
    return new Response(spaShellHtml, {
      status: 200,
      headers: { "content-type": "text/html; charset=utf-8" },
    });
  };

  const client = new WebFetchClient({
    request: fakeFetch,
    resolveDns: async () => ["93.184.216.34"],
    renderWithBrowser: async () => {
      browserCalls++;
      return renderedDom;
    },
  });

  // Static page uses HTTP directly
  const staticRes = (await callWebFetchMcp(
    client,
    { browserPath: process.execPath, enableBrowserFallback: true },
    { url: "https://static.example.com/", includeLinks: true },
  )) as { modeUsed: string; title: string; content: string; links: { url: string }[] };
  assert.equal(staticRes.modeUsed, "http");
  assert.equal(staticRes.title, "ShiroBot Docs");
  assert.ok(staticRes.content.includes("# ShiroBot"));
  assert.ok(!staticRes.content.includes("ignore me"));
  assert.ok(!staticRes.content.includes("ignore embedded state"));
  assert.equal(staticRes.links[0]?.url, "https://static.example.com/plugin/index");
  assert.equal(browserCalls, 0);
  assert.deepEqual((await client.fetchPage({ url: "https://static.example.com/" })).links, []);

  const focusedClient = new WebFetchClient({
    request: async () =>
      new Response(`${"Introduction ".repeat(200)}\nMeasured 8 GPU (H200) in this setup.\n`),
    resolveDns: async () => ["93.184.216.34"],
  });
  const focused = await focusedClient.fetchPage({
    url: "https://static.example.com/guide",
    focus: "GPU (H200)",
    maxChars: 500,
    includeLinks: false,
  });
  assert.equal(focused.focusMatched, true);
  assert.equal(focused.truncated, true);
  assert.match(focused.content, /Measured 8 GPU \(H200\)/);
  const focusedTerms = await focusedClient.fetchPage({
    url: "https://static.example.com/guide",
    focus: "H200 GPU 实测数量",
    maxChars: 500,
  });
  assert.equal(focusedTerms.focusMatched, true);
  assert.match(focusedTerms.content, /Measured 8 GPU \(H200\)/);

  const matrix = await new WebFetchClient({
    request: async () =>
      new Response(
        "| Metric | A | B |\n| --- | --- | --- |\n" +
          "| Other | 1 | 2 |\n".repeat(80) +
          "| Coding | 30% | 25% |\n" +
          "| More | 1 | 2 |\n".repeat(60),
      ),
    resolveDns: async () => ["93.184.216.34"],
  }).fetchPage({ url: "https://static.example.com/results", focus: "Coding", maxChars: 500 });
  assert.ok(
    matrix.content.includes("| Metric | A | B |\n| --- | --- | --- |\n| Coding | 30% | 25% |"),
  );
  // SPA shell automatically falls back to headless browser
  const spaRes = (await callWebFetchMcp(
    client,
    { browserPath: process.execPath, enableBrowserFallback: true },
    { url: "https://spa.example.com/" },
  )) as { modeUsed: string; title: string; content: string };
  assert.equal(spaRes.modeUsed, "browser");
  assert.equal(spaRes.title, "SPA Rendered");
  assert.ok(spaRes.content.includes("Dynamic content hydrated"));
  assert.equal(browserCalls, 1);

  // Pure HTML extractor sanity check
  const extracted = extractHtmlContent(staticHtml, "https://static.example.com", false);
  assert.equal(extracted.links.length, 0);
});

test("web-fetch extension plugin auto-registers in BuiltinMcpRegistry and persists settings", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-platform-webfetch-"));
  const store = new PlatformStore(path.join(dir, "platform.sqlite"));
  const vault = new CredentialVault(path.join(dir, "master.key"));
  const adapter = await ExtensionPluginMcpAdapter.create({
    entryFilePath: path.resolve("../agent-platform-extensions/mcp/plugins/web-fetch/index.mjs"),
    catalogDir: path.resolve("../agent-platform-extensions/mcp"),
    store,
    vault,
  });
  const registry = new BuiltinMcpRegistry().register(adapter);

  try {
    const initial = registry.list().find((item) => item.id === "web-fetch")!;
    assert.equal(initial.enabled, false);
    assert.equal(initial.tools[0]?.name, "web_fetch");
    assert.equal(registry.tools().length, 0);

    const updated = registry.patch("web-fetch", {
      revision: initial.revision,
      enabled: true,
      values: { enableBrowserFallback: true, timeoutSeconds: 30 },
    });
    assert.equal(updated.enabled, true);
    assert.equal(registry.tools().length, 2);
    assert.equal(registry.agentToolViews()[0]?.available, true);

    const checked = await registry.check("web-fetch");
    assert.ok(checked.checkedAt);
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("WebFetchClient.inspectImages downloads safe candidate images and blocks SSRF/non-images", async () => {
  const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const client = new WebFetchClient({
    resolveDns: async () => ["93.184.216.34"],
    request: async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.includes("ok.png")) {
        return new Response(pngBytes, { status: 200, headers: { "content-type": "image/png" } });
      }
      if (url.includes("unavailable.png")) throw new Error("private transport diagnostics");
      return new Response("<html>not an image</html>", {
        status: 200,
        headers: { "content-type": "text/x-private-header" },
      });
    },
  });
  const res = await client.inspectImages({
    urls: [
      "https://cdn.example.com/ok.png",
      "http://127.0.0.1/secret.png",
      "https://cdn.example.com/page",
    ],
    purpose: "比对二次元角色候选立绘",
  });
  assert.equal(res.loadedCount, 1);
  assert.equal(res.inspected[0]?.status, "ok");
  assert.equal(res.inspected[1]?.status, "failed");
  assert.equal(res.inspected[2]?.status, "failed");
  assert.doesNotMatch(JSON.stringify(res.inspected), /private|secret\.png/);
  const failed = await client.inspectImages({ urls: ["https://cdn.example.com/unavailable.png"] });
  assert.equal(failed.inspected[0]?.status, "failed");
  assert.doesNotMatch(JSON.stringify(failed), /private transport diagnostics/);
  assert.equal(res.__modelAttachments?.length, 1);
  assert.equal(res.__modelAttachments?.[0]?.mimeType, "image/png");
  assert.equal(res.__modelAttachments?.[0]?.dataBase64, pngBytes.toString("base64"));
});

test("WebFetchClient sanitizes HTML/Markdown tables via defuddle+linkedom, decodes XML entities, and preserves rawData via ToolArtifactStore", async () => {
  // 1. Verbose text/markdown with embedded raw HTML table (e.g. pricing page) + fenced HTML example
  const noisyMarkdown = [
    "# API Pricing",
    "",
    "<table>",
    "<thead>",
    "<tr>",
    "<th>\n\nFeature\n\n</th>",
    "<th>\n\nFree Tier\n\n</th>",
    "<th>\n\nPaid Tier\n\n</th>",
    "</tr>",
    "</thead>",
    "<tbody>",
    "<tr>",
    "<td>\n\nInput price\n\n</td>",
    "<td>\n\nNot available\n\n</td>",
    "<td>\n\n$0.75\n\n</td>",
    "</tr>",
    "</tbody>",
    "</table>",
    "",
    "<style>.banner{color:red}</style>",
    "<button>Copy Markdown</button>",
    "",
    "```html",
    '<div class="keep-example"><table><tr><td>literal code</td></tr></table></div>',
    "```",
  ].join("\n");

  const sanitizedMd = sanitizeMarkdownContent(noisyMarkdown);
  assert.match(sanitizedMd, /\| Feature \| Free Tier \| Paid Tier \|/);
  assert.match(sanitizedMd, /\| Input price \| Not available \| \$0\.75 \|/);
  assert.ok(!sanitizedMd.includes(".banner{color:red}"));
  assert.ok(!sanitizedMd.includes("Copy Markdown"));
  assert.ok(
    sanitizedMd.includes(
      '<div class="keep-example"><table><tr><td>literal code</td></tr></table></div>',
    ),
  );
  assert.ok(sanitizedMd.length < noisyMarkdown.length);

  // 2. HTML page with nav/footer/style/button chrome + table -> clean Markdown + __rawArtifact
  const rawHtml = `<!doctype html>
    <html>
      <head>
        <title>Pricing Guide</title>
        <style>.nav{display:flex}</style>
      </head>
      <body>
        <nav><a href="/">Home</a><button>Copy Markdown</button></nav>
        <main>
          <h1>DeepSeek Pricing</h1>
          <p>Prices are listed per 1M tokens with automatic prompt caching enabled for repeated prefixes.</p>
          <table>
            <thead><tr><th>Model</th><th>Cache Hit</th><th>Cache Miss</th></tr></thead>
            <tbody><tr><td>deepseek-flash</td><td>$0.02</td><td>$0.14</td></tr></tbody>
          </table>
        </main>
        <footer>© 2026 DeepSeek</footer>
      </body>
    </html>`;

  const client = new WebFetchClient({
    resolveDns: async () => ["93.184.216.34"],
    request: async (input) => {
      const url = String(input);
      if (url.includes("pricing.md")) {
        return new Response(noisyMarkdown, {
          status: 200,
          headers: { "content-type": "text/markdown; charset=utf-8" },
        });
      }
      if (url.includes("index.json")) {
        const bigJson = JSON.stringify({
          versions: Array.from({ length: 120 }, (_, i) => ({
            version: `v26.${i}.0`,
            lts: i === 15 ? "Krypton" : false,
          })),
        });
        return new Response(bigJson, {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(rawHtml, {
        status: 200,
        headers: { "content-type": "text/html; charset=utf-8" },
      });
    },
  });

  const htmlRes = (await client.fetchPage({
    url: "https://docs.example.com/pricing",
  })) as { content: string; __rawArtifact?: RawToolArtifact };
  assert.match(htmlRes.content, /DeepSeek Pricing/);
  assert.match(htmlRes.content, /\| deepseek-flash \| \$0\.02 \| \$0\.14 \|/);
  assert.ok(!htmlRes.content.includes(".nav{display:flex}"));
  assert.ok(!htmlRes.content.includes("Copy Markdown"));
  assert.ok(htmlRes.__rawArtifact);
  assert.ok(htmlRes.__rawArtifact.rawText.includes("<footer>© 2026 DeepSeek</footer>"));

  const mdRes = (await client.fetchPage({
    url: "https://docs.example.com/pricing.md",
  })) as { content: string; __rawArtifact?: RawToolArtifact };
  assert.match(mdRes.content, /\| Input price \| Not available \| \$0\.75 \|/);
  assert.ok(mdRes.__rawArtifact?.rawText.includes("<thead>"));

  const jsonRes = (await client.fetchPage({
    url: "https://docs.example.com/index.json",
    maxChars: 500,
  })) as { truncated: boolean; __rawArtifact?: RawToolArtifact };
  assert.equal(jsonRes.truncated, true);
  assert.ok(jsonRes.__rawArtifact);

  // 3. ToolArtifactStore.saveRaw persists raw HTML & raw JSON for on-demand artifact_grep/artifact_read
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-platform-raw-artifact-"));
  try {
    const artifacts = new ToolArtifactStore("run-raw-1", dir);
    const htmlMeta = artifacts.saveRaw("web_fetch", htmlRes.__rawArtifact!);
    const grepHtml = artifacts.grep({
      artifactId: htmlMeta.artifactId,
      pattern: "Copyright|© 2026",
      regex: true,
    });
    assert.ok(grepHtml.totalMatches >= 1);

    const jsonMeta = artifacts.saveRaw("web_fetch", jsonRes.__rawArtifact!);
    const readJson = artifacts.read({
      artifactId: jsonMeta.artifactId,
      jsonPath: "rawJson.versions[15]",
    });
    assert.match(readJson.content, /v26\.15\.0/);
    assert.match(readJson.content, /Krypton/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }

  // 4. Unified XML/HTML entity decoding handles numeric, hex, and double-encoded entities
  assert.equal(
    stripXmlHtmlText("Open AI&#039;s GPT &amp;#039;quote&#x27; &mdash; <b>clean</b>"),
    "Open AI's GPT 'quote' — clean",
  );
});

test("empty rendered leaderboard pages do not count as fetched evidence", async () => {
  for (const dom of ["  ", "<html><body><div id='root'></div></body></html>"]) {
    const client = new WebFetchClient({
      resolveDns: async () => ["93.184.216.34"],
      renderWithBrowser: async () => dom,
    });
    await assert.rejects(
      client.fetchPage(
        { url: "https://board.example.com/", mode: "browser" },
        { browserPath: process.execPath, enableBrowserFallback: true },
      ),
      /未返回网页内容|无可读正文/,
    );
  }
});

test("leaderboard metadata does not match across tags or scan through hydration data", () => {
  const body =
    '<script type="application/json">' +
    JSON.stringify(Array(16000).fill({ name: "model", score: 42 })) +
    "</script>";
  const html = '<meta content="unrelated" name="theme"><meta name="description">' + body;
  const read = (value: string) =>
    extractHtmlContent(value, "https://example.org", false).description;
  assert.equal(read(html), null);
  assert.equal(read('<meta content="A > B &amp; C" name="description">' + html), "A > B & C");
  assert.equal(read('<meta name="description" content="one"><meta content="two">'), "one");
});
