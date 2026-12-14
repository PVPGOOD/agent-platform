import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { GitHubClient } from "@agent-platform/tools";
import { PlatformStore } from "@agent-platform/store";
import { GitHubMcpConfiguration } from "../backends/server/src/github-mcp.js";
import { CredentialVault } from "../backends/server/src/credentials.js";

test("GitHubClient lists org repos, decodes README, and paginates commits with author/frequency stats", async () => {
  const requests: string[] = [];
  const fakeFetch: typeof fetch = async (input) => {
    const url = String(input);
    requests.push(url);
    if (url.includes("/orgs/ShirokaProject/repos")) {
      return new Response(
        JSON.stringify([
          {
            name: "ShiroBot",
            full_name: "ShirokaProject/ShiroBot",
            description: "C# bot framework",
            language: "C#",
            default_branch: "main",
            stargazers_count: 10,
            forks_count: 2,
            archived: false,
            pushed_at: "2026-12-10T10:00:00Z",
            updated_at: "2026-12-10T10:00:00Z",
            html_url: "https://github.com/ShirokaProject/ShiroBot",
          },
        ]),
        { status: 200 },
      );
    }
    if (url.endsWith("/repos/ShirokaProject/ShiroBot")) {
      return new Response(
        JSON.stringify({
          full_name: "ShirokaProject/ShiroBot",
          description: "C# bot framework",
          default_branch: "main",
          stargazers_count: 10,
          forks_count: 2,
          open_issues_count: 1,
          archived: false,
          license: { spdx_id: "GPL-3.0" },
          pushed_at: "2026-12-10T10:00:00Z",
          updated_at: "2026-12-10T10:00:00Z",
          html_url: "https://github.com/ShirokaProject/ShiroBot",
        }),
        { status: 200 },
      );
    }
    if (url.endsWith("/languages")) {
      return new Response(JSON.stringify({ "C#": 95000 }), { status: 200 });
    }
    if (url.endsWith("/readme")) {
      return new Response(
        JSON.stringify({
          encoding: "base64",
          content: Buffer.from("# ShiroBot\nPlugin bot framework").toString("base64"),
        }),
        { status: 200 },
      );
    }
    if (url.includes("/commits?") && url.includes("page=1")) {
      return new Response(
        JSON.stringify([
          {
            sha: "aaaaaaa111",
            author: { login: "alice" },
            commit: {
              message: "feat: add plugin",
              author: { name: "Alice", date: "2026-12-10T10:00:00Z" },
            },
          },
          {
            sha: "bbbbbbb222",
            author: { login: "alice" },
            commit: {
              message: "fix: parse",
              author: { name: "Alice", date: "2026-12-03T10:00:00Z" },
            },
          },
          {
            sha: "ccccccc333",
            author: { login: "bob" },
            commit: {
              message: "docs: readme",
              author: { name: "Bob", date: "2026-11-26T10:00:00Z" },
            },
          },
        ]),
        { status: 200 },
      );
    }
    return new Response("not found", { status: 404 });
  };

  const client = new GitHubClient(fakeFetch);
  const repos = await client.listRepos({ owner: "ShirokaProject" });
  assert.equal(repos.total, 1);
  assert.equal(repos.repos[0]?.fullName, "ShirokaProject/ShiroBot");

  const info = await client.repoInfo({ owner: "ShirokaProject", repo: "ShiroBot" });
  assert.equal(info.license, "GPL-3.0");
  assert.ok(info.readme?.includes("Plugin bot framework"));

  const commits = await client.repoCommits({
    owner: "ShirokaProject",
    repo: "ShiroBot",
    maxCommits: 500,
  });
  assert.equal(commits.totalFetched, 3);
  assert.equal(commits.truncated, false);
  assert.equal(commits.authors[0]?.login, "alice");
  assert.equal(commits.authors[0]?.commits, 2);
  assert.equal(commits.frequency.spanDays, 14);
  assert.ok(commits.frequency.avgPerWeek > 0);
});

test("GitHubMcpConfiguration encrypts optional token, checks rate limit, and exposes 3 read-only tools", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-platform-ghmcp-"));
  const store = new PlatformStore(path.join(dir, "platform.sqlite"));
  const vault = new CredentialVault(path.join(dir, "master.key"));
  const fakeFetch: typeof fetch = async (_input, init) => {
    const auth = (init?.headers as Record<string, string>)?.authorization;
    return new Response(
      JSON.stringify({
        resources: {
          core: {
            limit: auth ? 5000 : 60,
            remaining: auth ? 4999 : 59,
            reset: 1800000000,
          },
        },
      }),
      { status: 200 },
    );
  };
  const cfg = new GitHubMcpConfiguration(store, vault, new GitHubClient(fakeFetch));

  try {
    assert.equal(cfg.view().enabled, false);
    assert.equal(cfg.tools().length, 0);

    const enabled = cfg.patch({ revision: 1, enabled: true, token: "ghp_test_token_123" });
    assert.equal(enabled.enabled, true);
    assert.equal(enabled.hasToken, true);
    assert.equal(cfg.tools().length, 3);

    const checked = await cfg.check();
    assert.equal(checked.status, "ok");
    assert.equal(checked.limit, 5000);
    assert.equal(checked.remaining, 4999);

    const cleared = cfg.patch({ revision: checked.revision, enabled: true, token: null });
    assert.equal(cleared.hasToken, false);
    const anonChecked = await cfg.check();
    assert.equal(anonChecked.limit, 60);
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
