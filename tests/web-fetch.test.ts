import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import {
  assertSafePublicUrl,
  createHostText,
  extractHtmlContent,
  extractReadableHtmlContent,
  isBlockedIp,
  loadExtensionPlugin,
  sanitizeMarkdownContent,
  stripXmlHtmlText,
  ToolArtifactStore,
} from "@agent-platform/tools";

const webFetchPluginEntry = resolve(
  process.cwd(),
  "../agent-platform-extensions/mcp/plugins/web-fetch/index.mjs",
);

test("assertSafePublicUrl and isBlockedIp block private, loopback, metadata, and non-HTTP URLs", async () => {
  assert.equal(isBlockedIp("127.0.0.1"), true);
  assert.equal(isBlockedIp("10.0.0.5"), true);
  assert.equal(isBlockedIp("169.254.169.254"), true);
  assert.equal(isBlockedIp("::1"), true);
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

test("extractDocsLinks, extractReadableHtmlContent, and sanitizeMarkdownContent preserve structured tables and links", async () => {
  const url = "https://docs.example.com/docs/";
  const noise = Array.from({ length: 32 }, (_, i) => `<a href="/${i}">Other</a>`).join("");
  const html = `<html><body><aside>${noise}
    <a href="https://other.example.com/">流式会话</a>
    <a href="https://user@docs.example.com/">流式会话</a>
    <a href="#here">流式会话</a>
    <a href="stream#x"><!--[--><b>流式会话</b><!--]--></a>
    <a href="stream">流式会话</a>
    </aside><main><h1>Docs</h1><table><tr><th>Plan</th><th>Price</th></tr><tr><td>Pro</td><td>$20</td></tr></table></main></body></html>`;

  const readable = await extractReadableHtmlContent(html, url, true, "流式会话");
  assert.deepEqual(readable.links, [{ text: "流式会话", url: url + "stream" }]);
  assert.match(readable.text, /Pro/);
  assert.match(readable.text, /\$20/);

  const mdDocs = createHostText().docsLinks(
    "- [**MCP** servers](/mcp)\n",
    "https://docs.example.com/",
    "MCP",
  );
  assert.deepEqual(mdDocs, [{ title: "MCP servers", url: "https://docs.example.com/mcp" }]);

  const raw = extractHtmlContent(
    "<html><title>T</title><body><p>Hello &amp; world</p></body></html>",
    url,
    false,
  );
  assert.equal(raw.title, "T");
  assert.match(raw.text, /Hello & world/);
  assert.equal(stripXmlHtmlText("<b>A &amp; B</b>"), "A & B");
  assert.match(sanitizeMarkdownContent("# Title\n\n| A | B |\n| - | - |\n| 1 | 2 |"), /Title/);

  const dir = mkdtempSync(join(tmpdir(), "docs-links-"));
  try {
    const store = new ToolArtifactStore("docs", dir, 240);
    const offloaded = store.maybeOffload("web_fetch", {
      url,
      docsQuery: "流式会话",
      links: readable.links,
      content: "Overview ".repeat(120),
    });
    assert.deepEqual(offloaded?.links, readable.links);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("extension web-fetch plugin extracts HTML, honors focus/docsQuery, and flags HTTP errors with isError", async (t) => {
  if (!existsSync(webFetchPluginEntry)) {
    t.skip("sibling agent-platform-extensions repo not present");
    return;
  }
  const html = `<html><head><title>Pricing</title></head><body>
    <nav><a href="/docs/streaming">Streaming Guide</a></nav>
    <main><p>${"Intro paragraph. ".repeat(40)}</p><p>Enterprise SLA guarantees 99.95% uptime.</p></main>
  </body></html>`;
  const plugin = await loadExtensionPlugin(webFetchPluginEntry, {
    httpOptions: {
      assertPublicUrl: async () => {},
      fetchImpl: async (input) => {
        const href = String(input);
        if (href.includes("/403")) return new Response("Forbidden", { status: 403 });
        return new Response(html, { headers: { "content-type": "text/html; charset=utf-8" } });
      },
    },
  });

  const okRes = await plugin.invoke("web_fetch", {
    url: "https://docs.example.com/pricing",
    focus: "Enterprise SLA",
    docsQuery: "Streaming",
    mode: "http",
  });
  const okData = okRes.data as {
    focusMatched: boolean;
    content: string;
    links: Array<{ url: string }>;
  };
  assert.equal(okData.focusMatched, true);
  assert.match(okData.content, /99\.95% uptime/);
  assert.equal(okData.links[0]?.url, "https://docs.example.com/docs/streaming");

  const errRes = await plugin.invoke("web_fetch", {
    url: "https://docs.example.com/403",
    mode: "http",
  });
  assert.equal((errRes.data as { isError?: boolean; status?: number })?.isError, true);
  assert.equal((errRes.data as { status?: number })?.status, 403);
});
