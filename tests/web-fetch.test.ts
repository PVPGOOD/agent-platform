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
  WebFetchClient,
} from "@agent-platform/tools";
import { PlatformStore } from "@agent-platform/store";
import { BuiltinMcpRegistry } from "../backends/server/src/builtin-mcp.js";
import { WebFetchMcpConfiguration } from "../backends/server/src/web-fetch-mcp.js";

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
    { url: "https://static.example.com/" },
  )) as { modeUsed: string; title: string; content: string; links: { url: string }[] };
  assert.equal(staticRes.modeUsed, "http");
  assert.equal(staticRes.title, "ShiroBot Docs");
  assert.ok(staticRes.content.includes("# ShiroBot"));
  assert.ok(!staticRes.content.includes("ignore me"));
  assert.equal(staticRes.links[0]?.url, "https://static.example.com/plugin/index");
  assert.equal(browserCalls, 0);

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

test("WebFetchMcpConfiguration auto-registers in BuiltinMcpRegistry and persists settings", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-platform-webfetch-"));
  const store = new PlatformStore(path.join(dir, "platform.sqlite"));
  const registry = new BuiltinMcpRegistry().register(new WebFetchMcpConfiguration(store));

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
    assert.equal(registry.tools().length, 1);
    assert.equal(registry.agentToolViews()[0]?.available, true);

    const checked = await registry.check("web-fetch");
    assert.ok(checked.checkedAt);
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
