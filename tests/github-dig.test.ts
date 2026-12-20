import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  callGitHubMcp,
  GitHubClient,
  githubGetFileContentsInput,
  githubToolSpecs,
} from "@agent-platform/tools";
import { PlatformStore } from "@agent-platform/store";
import { BuiltinMcpRegistry } from "../backends/server/src/builtin-mcp.js";
import { GitHubMcpConfiguration } from "../backends/server/src/github-mcp.js";
import { CredentialVault } from "../backends/server/src/credentials.js";

test("GitHubClient lists org repos, decodes README, and paginates commits with author/frequency stats", async () => {
  const fakeFetch: typeof fetch = async (input) => {
    const url = String(input);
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
          created_at: "2026-02-15T03:18:43Z",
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
          content: Buffer.from("# ShiroBot\nSee docs/guide.md").toString("base64"),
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
  assert.equal(info.createdAt, "2026-02-15T03:18:43Z");
  assert.equal(info.license, "GPL-3.0");
  assert.ok(info.readme?.includes("docs/guide.md"));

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

test("GitHubClient covers full read-only toolsets: repos/files, search, issues, pull_requests, actions", async () => {
  const fakeFetch: typeof fetch = async (input) => {
    const url = String(input);
    if (url.endsWith("/contents/docs")) {
      return new Response(
        JSON.stringify([
          { type: "file", name: "guide.md", path: "docs/guide.md", size: 128 },
          { type: "dir", name: "api", path: "docs/api", size: 0 },
        ]),
        { status: 200 },
      );
    }
    if (url.endsWith("/contents/docs/guide.md")) {
      const content = ["line 1", "line 2", "line 3", "line 4"].join("\n");
      return new Response(
        JSON.stringify({
          type: "file",
          name: "guide.md",
          path: "docs/guide.md",
          size: content.length,
          sha: "file-sha-1",
          encoding: "base64",
          content: Buffer.from(content).toString("base64"),
          html_url: "https://github.com/ShirokaProject/ShiroBot/blob/main/docs/guide.md",
        }),
        { status: 200 },
      );
    }
    if (url.endsWith("/contents/bin/logo.png")) {
      return new Response(
        JSON.stringify({
          type: "file",
          name: "logo.png",
          path: "bin/logo.png",
          size: 8,
          encoding: "base64",
          content: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]).toString("base64"),
        }),
        { status: 200 },
      );
    }
    if (url.includes("/branches?")) {
      return new Response(
        JSON.stringify([{ name: "main", protected: true, commit: { sha: "1234567890abcdef" } }]),
        { status: 200 },
      );
    }
    if (url.endsWith("/commits/abc1234")) {
      return new Response(
        JSON.stringify({
          sha: "abc1234567890",
          html_url: "https://github.com/ShirokaProject/ShiroBot/commit/abc1234",
          author: { login: "alice" },
          commit: {
            message: "feat: docs",
            author: { name: "Alice", date: "2026-12-12T00:00:00Z" },
          },
          stats: { additions: 10, deletions: 2, total: 12 },
          files: [
            {
              filename: "docs/guide.md",
              status: "modified",
              additions: 10,
              deletions: 2,
              changes: 12,
              patch: "@@ -1,2 +1,10 @@\n+hello",
            },
          ],
        }),
        { status: 200 },
      );
    }
    if (url.includes("/releases?")) {
      return new Response(
        JSON.stringify([
          {
            tag_name: "v1.2.0",
            name: "v1.2.0",
            draft: false,
            prerelease: false,
            published_at: "2026-12-11T00:00:00Z",
            body: "Release notes",
            html_url: "https://github.com/ShirokaProject/ShiroBot/releases/tag/v1.2.0",
            author: { login: "alice" },
            assets: [{ name: "ShiroBot.zip", size: 1024, download_count: 5 }],
          },
        ]),
        { status: 200 },
      );
    }
    if (url.includes("/search/repositories?")) {
      return new Response(
        JSON.stringify({
          total_count: 1,
          items: [
            {
              full_name: "ShirokaProject/Shirobot.Plugin.MyParser",
              description: "Parser plugin",
              language: "C#",
              default_branch: "main",
              stargazers_count: 8,
              forks_count: 1,
              archived: false,
              pushed_at: "2026-12-10T00:00:00Z",
              html_url: "https://github.com/ShirokaProject/Shirobot.Plugin.MyParser",
            },
          ],
        }),
        { status: 200 },
      );
    }
    if (url.includes("/search/code?")) {
      return new Response(
        JSON.stringify({
          total_count: 1,
          items: [
            {
              name: "guide.md",
              path: "docs/guide.md",
              html_url: "https://github.com/ShirokaProject/ShiroBot/blob/main/docs/guide.md",
              repository: { full_name: "ShirokaProject/ShiroBot" },
              text_matches: [{ fragment: "Plugin lifecycle hook" }],
            },
          ],
        }),
        { status: 200 },
      );
    }
    if (url.includes("/issues?")) {
      return new Response(
        JSON.stringify([
          {
            number: 12,
            title: "Add docs",
            state: "open",
            user: { login: "alice" },
            labels: [{ name: "docs" }],
            comments: 1,
            created_at: "2026-12-01T00:00:00Z",
            updated_at: "2026-12-02T00:00:00Z",
            html_url: "https://github.com/ShirokaProject/ShiroBot/issues/12",
          },
          {
            number: 13,
            title: "This is a PR",
            state: "open",
            comments: 0,
            created_at: "2026-12-01T00:00:00Z",
            updated_at: "2026-12-02T00:00:00Z",
            html_url: "https://github.com/ShirokaProject/ShiroBot/pull/13",
            pull_request: { url: "https://api.github.com/repos/ShirokaProject/ShiroBot/pulls/13" },
          },
        ]),
        { status: 200 },
      );
    }
    if (url.endsWith("/issues/12")) {
      return new Response(
        JSON.stringify({
          number: 12,
          title: "Add docs",
          state: "open",
          body: "Please add docs",
          user: { login: "alice" },
          labels: [{ name: "docs" }],
          assignees: [{ login: "bob" }],
          comments: 1,
          created_at: "2026-12-01T00:00:00Z",
          updated_at: "2026-12-02T00:00:00Z",
          closed_at: null,
          html_url: "https://github.com/ShirokaProject/ShiroBot/issues/12",
        }),
        { status: 200 },
      );
    }
    if (url.includes("/issues/12/comments") || url.includes("/issues/13/comments")) {
      return new Response(
        JSON.stringify([
          { id: 1, user: { login: "bob" }, body: "On it!", created_at: "2026-12-02T00:00:00Z" },
        ]),
        { status: 200 },
      );
    }
    if (url.includes("/pulls?")) {
      return new Response(
        JSON.stringify([
          {
            number: 13,
            title: "feat: parser",
            state: "open",
            draft: false,
            user: { login: "bob" },
            head: { ref: "feat/parser" },
            base: { ref: "main" },
            created_at: "2026-12-05T00:00:00Z",
            updated_at: "2026-12-06T00:00:00Z",
            merged_at: null,
            html_url: "https://github.com/ShirokaProject/ShiroBot/pull/13",
          },
        ]),
        { status: 200 },
      );
    }
    if (url.endsWith("/pulls/13")) {
      return new Response(
        JSON.stringify({
          number: 13,
          title: "feat: parser",
          state: "open",
          draft: false,
          merged: false,
          body: "Implements parser",
          user: { login: "bob" },
          head: { ref: "feat/parser" },
          base: { ref: "main" },
          commits: 2,
          additions: 40,
          deletions: 5,
          changed_files: 1,
          created_at: "2026-12-05T00:00:00Z",
          updated_at: "2026-12-06T00:00:00Z",
          merged_at: null,
          html_url: "https://github.com/ShirokaProject/ShiroBot/pull/13",
        }),
        { status: 200 },
      );
    }
    if (url.includes("/pulls/13/files")) {
      return new Response(
        JSON.stringify([
          { filename: "src/parser.cs", status: "added", additions: 40, deletions: 5 },
        ]),
        { status: 200 },
      );
    }
    if (url.includes("/actions/workflows?")) {
      return new Response(
        JSON.stringify({
          total_count: 1,
          workflows: [
            {
              id: 101,
              name: "CI",
              path: ".github/workflows/ci.yml",
              state: "active",
              html_url: "https://github.com/ShirokaProject/ShiroBot/actions/workflows/ci.yml",
            },
          ],
        }),
        { status: 200 },
      );
    }
    if (url.includes("/actions/runs?")) {
      return new Response(
        JSON.stringify({
          total_count: 1,
          workflow_runs: [
            {
              id: 999,
              name: "CI",
              run_number: 42,
              event: "push",
              status: "completed",
              conclusion: "success",
              head_branch: "main",
              head_sha: "abc1234567",
              created_at: "2026-12-12T00:00:00Z",
              updated_at: "2026-12-12T00:05:00Z",
              html_url: "https://github.com/ShirokaProject/ShiroBot/actions/runs/999",
            },
          ],
        }),
        { status: 200 },
      );
    }
    return new Response("not found", { status: 404 });
  };

  const client = new GitHubClient(fakeFetch);

  // Path traversal rejected at schema layer
  assert.throws(() =>
    githubGetFileContentsInput.parse({
      owner: "ShirokaProject",
      repo: "ShiroBot",
      path: "../secret",
    }),
  );

  // Directory listing sorts dirs first
  const dirListing = (await callGitHubMcp(client, "ghp_test", "github_get_file_contents", {
    owner: "ShirokaProject",
    repo: "ShiroBot",
    path: "/docs/",
  })) as { type: string; entries: { name: string; type: string }[] };
  assert.equal(dirListing.type, "dir");
  assert.equal(dirListing.entries[0]?.name, "api");
  assert.equal(dirListing.entries[1]?.name, "guide.md");

  // File reading supports line slicing
  const fileSlice = (await callGitHubMcp(client, "ghp_test", "github_get_file_contents", {
    owner: "ShirokaProject",
    repo: "ShiroBot",
    path: "docs/guide.md",
    startLine: 2,
    endLine: 3,
  })) as { type: string; content: string; totalLines: number; truncated: boolean };
  assert.equal(fileSlice.type, "file");
  assert.equal(fileSlice.content, "line 2\nline 3");
  assert.equal(fileSlice.totalLines, 4);
  assert.equal(fileSlice.truncated, true);

  // Binary file detection
  const bin = await client.getFileContents({
    owner: "ShirokaProject",
    repo: "ShiroBot",
    path: "bin/logo.png",
  });
  assert.equal("binary" in bin && bin.binary, true);

  const branches = await client.listBranches({ owner: "ShirokaProject", repo: "ShiroBot" });
  assert.equal(branches.branches[0]?.name, "main");
  assert.equal(branches.branches[0]?.sha, "1234567");
  assert.equal(branches.branches[0]?.protected, true);

  const { result: commit, rawArtifact } = await client.withRawJson((scopedClient) =>
    scopedClient.getCommit({ owner: "ShirokaProject", repo: "ShiroBot", sha: "abc1234" }),
  );
  assert.equal(commit.sha, "abc1234");
  assert.equal(commit.stats.additions, 10);
  assert.equal(commit.files[0]?.filename, "docs/guide.md");
  assert.ok(rawArtifact);
  assert.equal(JSON.parse(rawArtifact.rawText).responses[0].sha, "abc1234567890");

  const releases = await client.listReleases({ owner: "ShirokaProject", repo: "ShiroBot" });
  assert.equal(releases.releases[0]?.tagName, "v1.2.0");

  const repoSearch = await client.searchRepositories({ query: "org:ShirokaProject parser" });
  assert.equal(repoSearch.items[0]?.fullName, "ShirokaProject/Shirobot.Plugin.MyParser");

  const codeSearch = await client.searchCode({ query: "repo:ShirokaProject/ShiroBot plugin" });
  assert.equal(codeSearch.items[0]?.path, "docs/guide.md");
  assert.ok(codeSearch.items[0]?.fragments[0]?.includes("Plugin lifecycle hook"));

  // Run repoDigest against mocked GitHub endpoints to verify single-call hash-free digest + ASCII tree.
  const digestClient = new GitHubClient(async (input) => {
    const url = String(input);
    if (url.endsWith("/repos/org/demo")) {
      return new Response(
        JSON.stringify({
          full_name: "org/demo",
          description: "Fast demo repo",
          default_branch: "main",
          stargazers_count: 120,
          forks_count: 10,
          open_issues_count: 3,
          archived: false,
          fork: false,
          topics: ["ai", "mcp"],
          license: { spdx_id: "MIT" },
          pushed_at: new Date().toISOString(),
          html_url: "https://github.com/org/demo",
        }),
      );
    }
    if (url.endsWith("/repos/org/demo/languages")) {
      return new Response(JSON.stringify({ TypeScript: 9000, Shell: 1000 }));
    }
    if (url.includes("/repos/org/demo/commits")) {
      return new Response(
        JSON.stringify([
          {
            sha: "abcdef1234567890abcdef1234567890abcdef12",
            author: { login: "alice" },
            commit: {
              message: "feat: add lazy mcp",
              author: { name: "Alice", date: new Date().toISOString() },
            },
          },
        ]),
      );
    }
    if (url.includes("/repos/org/demo/releases")) {
      return new Response(
        JSON.stringify([
          {
            tag_name: "v1.0.0",
            name: "v1.0.0",
            published_at: "2026-12-01T00:00:00Z",
            prerelease: false,
          },
        ]),
      );
    }
    if (url.endsWith("/repos/org/demo/readme")) {
      return new Response(
        JSON.stringify({
          encoding: "base64",
          content: Buffer.from("# Demo\n## Architecture\n### Core\n").toString("base64"),
        }),
      );
    }
    if (url.includes("/git/trees/main")) {
      return new Response(
        JSON.stringify({
          tree: [
            { path: "package.json", type: "blob" },
            { path: "src", type: "tree" },
            { path: "src/main.ts", type: "blob" },
            { path: "node_modules/foo/index.js", type: "blob" },
          ],
        }),
      );
    }
    return new Response("not found", { status: 404 });
  });
  const digest = await digestClient.repoDigest({ owner: "org", repo: "demo" });
  assert.equal(digest.repo, "org/demo");
  assert.equal(digest.maintenance.status, "active");
  assert.equal(digest.maintenance.recentCommits[0]?.sha, "abcdef1");
  assert.deepEqual(digest.readmeOutline, ["# Demo", "## Architecture", "### Core"]);
  assert.match(digest.asciiTree, /src\//);
  assert.doesNotMatch(digest.asciiTree, /node_modules/);
  assert.ok(digest.keyFiles?.includes("src/main.ts"));
  assert.doesNotMatch(JSON.stringify(digest), /[0-9a-f]{40}/);

  // Issues list filters out PRs
  const issues = await client.listIssues({ owner: "ShirokaProject", repo: "ShiroBot" });
  assert.equal(issues.total, 1);
  assert.equal(issues.issues[0]?.number, 12);

  const issue = await client.getIssue({
    owner: "ShirokaProject",
    repo: "ShiroBot",
    issueNumber: 12,
  });
  assert.equal(issue.comments?.[0]?.author, "bob");

  const prs = await client.listPullRequests({ owner: "ShirokaProject", repo: "ShiroBot" });
  assert.equal(prs.pullRequests[0]?.number, 13);

  const pr = await client.getPullRequest({
    owner: "ShirokaProject",
    repo: "ShiroBot",
    pullNumber: 13,
  });
  assert.equal(pr.files?.[0]?.filename, "src/parser.cs");
  assert.equal(pr.comments?.[0]?.body, "On it!");

  const workflows = await client.listWorkflows({ owner: "ShirokaProject", repo: "ShiroBot" });
  assert.equal(workflows.workflows[0]?.name, "CI");

  const runs = await client.listWorkflowRuns({ owner: "ShirokaProject", repo: "ShiroBot" });
  assert.equal(runs.runs[0]?.conclusion, "success");
});

test("BuiltinMcpRegistry auto-registers GitHubMcpConfiguration, encrypts secrets, checks rate limit, and filters toolsets", async () => {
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
  const registry = new BuiltinMcpRegistry().register(
    new GitHubMcpConfiguration(store, vault, new GitHubClient(fakeFetch)),
  );

  try {
    const initial = registry.list()[0]!;
    assert.equal(initial.id, "github");
    assert.equal(initial.enabled, false);
    assert.equal(initial.toolsets.length, 5);
    assert.equal(registry.tools().length, 0);

    const enabled = registry.patch("github", {
      revision: 1,
      enabled: true,
      secrets: { token: "ghp_test_token_123" },
    });
    assert.equal(enabled.enabled, true);
    const tokenField = enabled.fields.find((f) => f.key === "token");
    assert.equal(tokenField?.kind === "secret" && tokenField.hasValue, true);
    assert.equal(registry.tools().length, githubToolSpecs.length);

    // Restrict to repos + search only (7 + 2 = 9 tools)
    const narrowed = registry.patch("github", {
      revision: enabled.revision,
      enabled: true,
      toolsets: ["repos", "search"],
    });
    assert.deepEqual(
      narrowed.toolsets.filter((t) => t.enabled).map((t) => t.id),
      ["repos", "search"],
    );
    assert.equal(registry.tools().length, 10);
    assert.ok(registry.tools().some((t) => t.contract.name === "github_get_file_contents"));
    assert.ok(!registry.tools().some((t) => t.contract.name === "github_list_issues"));
    const agentViews = registry.agentToolViews();
    assert.equal(agentViews.find((t) => t.id === "github_get_file_contents")?.available, true);
    assert.equal(agentViews.find((t) => t.id === "github_list_issues")?.available, false);

    const checked = await registry.check("github");
    assert.equal(checked.status, "ok");
    assert.ok(checked.statusSummary?.includes("4999 / 5000"));

    const cleared = registry.patch("github", {
      revision: checked.revision,
      enabled: true,
      secrets: { token: null },
    });
    const clearedField = cleared.fields.find((f) => f.key === "token");
    assert.equal(clearedField?.kind === "secret" && clearedField.hasValue, false);
    const anonChecked = await registry.check("github");
    assert.ok(anonChecked.statusSummary?.includes("59 / 60"));
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Release body survives MCP and archive grep past the preview, with partial coverage explicit", async () => {
  const body = "摘要".repeat(1250) + "\n执行助手在独立上下文中委派任务";
  const store = new PlatformStore(":memory:");
  const args = { owner: "example", repo: "sample", limit: 1 };
  const conversationKey = "release-audit";
  const archive = (result: unknown) =>
    store.research.record({
      conversationKey,
      runId: "test",
      tool: "github_list_releases",
      args,
      result,
    }).recordId;
  try {
    for (const hasMore of [true, false]) {
      const client = new GitHubClient(async () =>
        Response.json([{ tag_name: "v1", body }], {
          headers: hasMore ? { Link: '<https://api.github.com/page2>; rel="next"' } : {},
        }),
      );
      const result = (await callGitHubMcp(client, undefined, "github_list_releases", args)) as {
        hasMore: boolean;
        releases: { body: string }[];
      };
      assert.equal(result.releases[0]?.body, body);
      assert.equal(result.hasMore, hasMore);
      const recordId = archive(result);
      const match = store.research.read({ conversationKey, recordId, grep: "委派" });
      assert.ok("totalMatches" in match && match.totalMatches === 1);
      assert.equal(Boolean("sourceIncomplete" in match && match.sourceIncomplete), hasMore);
      assert.match(JSON.stringify(match.matches[0]), /"release":"v1"/);
      const line = match.matches[0]!.line;
      const range = store.research.read({
        recordId,
        conversationKey,
        startLine: line,
        endLine: line,
      });
      assert.ok("content" in range && range.content.includes("委派"));
      const detail = store.research.read({
        conversationKey,
        recordId,
        jsonPath: "releases[0].body",
      });
      assert.ok("content" in detail && detail.content === body);
    }
    const legacy = archive({ releases: [{ body: body.slice(0, 900) + "\n...(truncated)" }] });
    const miss = store.research.read({ conversationKey, recordId: legacy, grep: "委派" });
    assert.ok("totalMatches" in miss && miss.totalMatches === 0 && miss.sourceIncomplete);
  } finally {
    store.close();
  }
});

test("GitHub keeps pagination offsets and distinguishes a complete window from branch history", async () => {
  const client = new GitHubClient(async (input) => {
    const query = new URL(String(input)).searchParams;
    assert.equal(query.get("per_page"), "100");
    const start = (Number(query.get("page")) - 1) * 100;
    return Response.json(
      Array.from({ length: start === 0 ? 100 : 2 }, (_, i) => ({
        sha: String(start + i),
        commit: { author: { name: start ? "B" : "A" } },
      })),
    );
  });
  const params = { owner: "org", repo: "demo", since: "2026-10-01" };
  const cap = await client.repoCommits({ ...params, maxCommits: 101 });
  assert.equal(cap.totalFetched, 101);
  assert.equal(cap.truncated, true);
  assert.equal(cap.authors[1]?.commits, 1);
  const result = await client.repoCommits({ ...params, maxCommits: 500 });
  assert.equal(result.selection.scope, "window");
  assert.equal(result.selection.complete, true);
  assert.match(result.coverage, /仅筛选/);
});
