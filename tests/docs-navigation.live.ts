// node --conditions=development --import tsx --test tests/docs-navigation.live.ts
import test from "node:test";
import assert from "node:assert/strict";
import { callWebFetchMcp, WebFetchClient } from "@agent-platform/tools";

const cases = [
  [
    "https://bot.q.qq.com/wiki/develop/api-v2/dev-prepare/api-call-guide.html",
    "获取访问凭证",
    "/access-token.html",
    /access.?_token/i,
  ],
  [
    "https://bot.q.qq.com/wiki/sitemap.xml",
    "api-call-guide",
    "/api-call-guide.html",
    /api\.bot\.qq\.com/,
  ],
  ["https://docs.shiroka.org/", "插件开发", "/plugin/", /插件/],
  [
    "https://docs.shiroka.org/plugin/",
    "流式会话",
    "/plugin/qq/official-stream",
    /IQOfficialMessageStream|BeginStream/,
  ],
  ["https://opencode.ai/docs/", "MCP servers", "/docs/mcp-servers/", /mcp\.servers/i],
  ["https://opencode.ai/docs/llms.txt", "MCP servers", "/docs/mcp-servers/", /mcp\.servers/i],
  ["https://clovernt.github.io/docs/core", "manifest", "/docs/core/plugins/manifest", /manifest/i],
] as const;

for (const [url, docsQuery, path, expected] of cases) {
  test(`${url} → ${docsQuery}`, async () => {
    const client = new WebFetchClient();
    const result = (await callWebFetchMcp(client, {}, { url, docsQuery, mode: "http" })) as {
      links: { url: string }[];
    };
    const best = result.links[0]?.url;
    assert.ok(best && best.endsWith(path), JSON.stringify(result.links));
    const page = await client.fetchPage({ url: best, mode: "http" });
    assert.match(page.content, expected);
  });
}
