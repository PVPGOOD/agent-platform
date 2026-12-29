import test from "node:test";
import {
  invalidatesWorkspaceCache,
  readCacheKey,
} from "../packages/core/src/agents/tool-pipeline.js";
import { workspaceRequestSchema, type ApiClient } from "@agent-platform/api-contracts";
import { ExplorerCache } from "../frontends/console/src/pages/workbench/ExplorerCache.js";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  callSandboxMcp,
  DockerSandboxClient,
  sandboxExecInput,
  sandboxToolSpecs,
  type BuiltinToolHandlers,
  type DockerRunner,
  type SandboxOptions,
} from "@agent-platform/tools";
import { loadConversationMedia } from "@agent-platform/core";
import { readSkills } from "@agent-platform/domains";
import { PlatformStore, type ArchivedMessage } from "@agent-platform/store";
import { BuiltinMcpRegistry } from "../backends/server/src/builtin-mcp.js";
import { SandboxMcpConfiguration } from "../backends/server/src/sandbox-mcp.js";

test("DockerSandboxClient enforces 1c1g isolation flags, rejects path traversal, and runs commands in /workspace", async () => {
  assert.throws(() => sandboxExecInput.parse({ command: "ls", cwd: "../etc" }));
  assert.throws(() => sandboxExecInput.parse({ command: "ls", cwd: "/etc" }));

  const calls: string[][] = [];
  let created = false;
  const fakeRunner: DockerRunner = async (args) => {
    calls.push(args);
    if (args[0] === "inspect") {
      return created
        ? { exitCode: 0, stdout: "true\n", stderr: "" }
        : { exitCode: 1, stdout: "", stderr: "No such object" };
    }
    if (args[0] === "run") {
      created = true;
      return { exitCode: 0, stdout: "container-id\n", stderr: "" };
    }
    if (args[0] === "exec") {
      return { exitCode: 0, stdout: "moshiro\n", stderr: "" };
    }
    return { exitCode: 0, stdout: "29.2.1\n", stderr: "" };
  };

  const client = new DockerSandboxClient(fakeRunner);
  const options: SandboxOptions = {
    image: "agent-platform-sandbox:alpine",
    containerName: "agent-platform-sandbox",
    volumeName: "agent-platform-sandbox-workspace",
    cpus: "1",
    memoryMb: 1024,
    proxyUrl: "http://host.docker.internal:7897",
    timeoutSeconds: 30,
  };

  const result = (await callSandboxMcp(client, options, "sandbox_exec", {
    command: "ls",
    cwd: "moshiro",
  })) as { exitCode: number; workdir: string; stdout: string };

  assert.equal(result.exitCode, 0);
  assert.equal(result.workdir, "/workspace/moshiro");
  assert.equal(result.stdout.trim(), "moshiro");

  await client.patchFile({ path: "demo.txt", unifiedDiff: "@@ -1 +1 @@\n-a\n+b\n" }, options);
  const patches = calls.filter((args) => args.includes("patch"));
  assert.equal(patches.length, 2);
  assert.ok(patches[0]?.includes("--dry-run"));
  assert.ok(!patches[1]?.includes("--dry-run"));
  const runCall = calls.find((c) => c[0] === "run")!;
  assert.ok(runCall.includes("--cpus=1"));
  assert.ok(runCall.includes("--memory=1024m"));
  assert.ok(runCall.includes("--cap-drop=ALL"));
  assert.ok(runCall.includes("--user=1000:1000"));
  assert.ok(runCall.includes("HTTPS_PROXY=http://host.docker.internal:7897"));
});

test("SandboxMcpConfiguration auto-registers in BuiltinMcpRegistry and exposes sandbox tools", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-platform-sandbox-"));
  const store = new PlatformStore(path.join(dir, "platform.sqlite"));
  const fakeRunner: DockerRunner = async (args) => {
    if (args[0] === "version") return { exitCode: 0, stdout: "29.2.1", stderr: "" };
    if (args[0] === "image") return { exitCode: 0, stdout: "[]", stderr: "" };
    if (args[0] === "inspect") return { exitCode: 0, stdout: "true", stderr: "" };
    if (args[0] === "exec") return { exitCode: 0, stdout: "", stderr: "" };
    return { exitCode: 1, stdout: "", stderr: "" };
  };
  const registry = new BuiltinMcpRegistry().register(
    new SandboxMcpConfiguration(store, new DockerSandboxClient(fakeRunner)),
  );

  try {
    const initial = registry.list().find((item) => item.id === "sandbox")!;
    assert.equal(initial.enabled, false);
    const workspace = new SandboxMcpConfiguration(store, new DockerSandboxClient(fakeRunner));
    const request = {
      action: "exec",
      command: "pwd",
      mode: "docker",
      revision: initial.revision,
      path: "",
    } as const;
    await assert.rejects(workspace.workspace(request, true, true), /未启用/);
    assert.equal(initial.tools.length, 16);
    assert.equal(registry.tools().length, 0);

    const enabled = registry.patch("sandbox", {
      revision: initial.revision,
      enabled: true,
      values: { useDocker: true, memoryMb: 1024, proxyUrl: "http://host.docker.internal:7897" },
    });
    assert.equal(enabled.enabled, true);
    await assert.rejects(workspace.workspace(request, true, true), /配置已更改/);
    await assert.rejects(
      workspace.workspace({ ...request, revision: enabled.revision }, false, false),
      /管理令牌/,
    );
    await assert.rejects(
      workspace.workspace({ ...request, mode: "host" }, false, true),
      /管理令牌/,
    );
    assert.equal(registry.tools().length, 16);

    const checked = await registry.check("sandbox");
    assert.equal(checked.status, "ok");
    assert.ok(checked.statusSummary?.includes("agent-platform-sandbox:alpine"));

    const tools = registry.tools();
    assert.deepEqual(
      tools.filter((tool) => tool.defaultWorkspaceCommand).map((tool) => tool.contract.name),
      ["sandbox_exec"],
    );
    const entry = tools.find(({ contract }) => contract.name === "sandbox_status")!;
    const statusTool = entry.bind({} as BuiltinToolHandlers);
    const context = {
      actorId: "mock-owner",
      role: "owner" as const,
      conversationId: "simulator",
      runId: "test",
      allowedTools: ["sandbox_status", "sandbox_exec"],
      signal: new AbortController().signal,
    };
    const command = { tool: "sandbox_exec", requiredRole: "owner" };
    assert.deepEqual(
      ((await statusTool.handler({}, context)) as { commandExecution: unknown }).commandExecution,
      { ...command, role: "owner", authorized: true },
    );
    assert.deepEqual(
      (
        (await statusTool.handler({}, { ...context, role: "member" })) as {
          commandExecution: unknown;
        }
      ).commandExecution,
      { ...command, role: "member", authorized: false },
    );
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Docker workspace status distinguishes a file-only workspace from a failed listing", async () => {
  let listingFails = false;
  const client = new DockerSandboxClient(async (args) => {
    if (args[0] === "exec") {
      return listingFails
        ? { exitCode: 1, stdout: "", stderr: "listing failed" }
        : { exitCode: 0, stdout: "ENTRY\tprobe.txt\nENTRY\t.gitkeep\n", stderr: "" };
    }
    return { exitCode: 0, stdout: "true\n", stderr: "" };
  });
  const options: SandboxOptions = {
    mode: "docker",
    image: "agent-platform-sandbox:alpine",
    containerName: "agent-platform-sandbox",
    volumeName: "agent-platform-sandbox-workspace",
    cpus: "1",
    memoryMb: 1024,
    timeoutSeconds: 30,
  };

  const ready = await client.status(options);
  assert.equal(ready.ready, true);
  assert.deepEqual(ready.cachedRepos, []);
  assert.deepEqual(ready.workspaceEntries, ["probe.txt", ".gitkeep"]);

  listingFails = true;
  const failed = await client.status(options);
  assert.equal(failed.containerRunning, true);
  assert.equal(failed.ready, false);
  assert.match(failed.summary, /无法读取 .* 清单/);
});

test("SANDBOX_TOPOLOGY_SCRIPT generates tree, dotnet dependency edges and Mermaid graph", async () => {
  const { execFileSync } = await import("node:child_process");
  const { SANDBOX_TOPOLOGY_SCRIPT } = await import("@agent-platform/tools");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-platform-topology-"));
  try {
    fs.mkdirSync(path.join(dir, "src", "Core"), { recursive: true });
    fs.mkdirSync(path.join(dir, "src", "Plugin"), { recursive: true });
    fs.mkdirSync(path.join(dir, "node_modules", "ignored-pkg"), { recursive: true });
    fs.writeFileSync(path.join(dir, "README.md"), "# Demo");
    fs.writeFileSync(
      path.join(dir, "src", "Core", "Core.csproj"),
      `<Project><PropertyGroup><TargetFramework>net11.0</TargetFramework></PropertyGroup></Project>`,
    );
    fs.writeFileSync(
      path.join(dir, "src", "Plugin", "Plugin.csproj"),
      `<Project><PropertyGroup><TargetFramework>net11.0</TargetFramework></PropertyGroup><ItemGroup><ProjectReference Include="..\\Core\\Core.csproj" /><PackageReference Include="ShiroBot.SDK" Version="1.0.6" /></ItemGroup></Project>`,
    );
    fs.writeFileSync(path.join(dir, "src", "Plugin", "Plugin.cs"), "public class Plugin {}");

    const stdout = execFileSync(
      process.execPath,
      ["-e", SANDBOX_TOPOLOGY_SCRIPT, "--", "4", "100", "true"],
      { cwd: dir, encoding: "utf8" },
    );
    const report = JSON.parse(stdout) as {
      docs: string[];
      entryPoints: string[];
      modules: Array<{ name: string; kind: string; internalDeps: string[] }>;
      edges: Array<{ from: string; to: string }>;
      mermaid: string;
      tree: string;
    };

    assert.ok(report.docs.includes("README.md"));
    assert.ok(report.entryPoints.includes("src/Plugin/Plugin.cs"));
    assert.equal(report.modules.length, 2);
    assert.deepEqual(report.edges, [{ from: "Plugin", to: "Core" }]);
    assert.match(report.mermaid, /flowchart LR/);
    assert.match(report.mermaid, /n_Plugin --> n_Core/);
    assert.ok(!report.tree.includes("ignored-pkg"));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("SANDBOX_CODE_INSPECT_SCRIPT ranks largest TypeScript classes and finds references", async () => {
  const { execFileSync } = await import("node:child_process");
  const { SANDBOX_CODE_INSPECT_SCRIPT } = await import("@agent-platform/tools");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-platform-code-inspect-"));
  try {
    fs.writeFileSync(path.join(dir, "small.ts"), `export class SmallBox {\n  value = 1;\n}\n`);
    fs.writeFileSync(
      path.join(dir, "big.ts"),
      `import { SmallBox } from "./small";\nexport class MegaService {\n  box = new SmallBox();\n${"  step() { return 1; }\n".repeat(12)}}\n`,
    );

    const stdout = execFileSync(
      process.execPath,
      [
        "-e",
        SANDBOX_CODE_INSPECT_SCRIPT,
        "--",
        JSON.stringify({
          action: "largest_symbols",
          kind: "class",
          language: "typescript",
          limit: 5,
        }),
      ],
      {
        cwd: dir,
        encoding: "utf8",
        env: { ...process.env, NODE_PATH: path.resolve(process.cwd(), "node_modules") },
      },
    );
    const report = JSON.parse(stdout) as {
      items: Array<{ name: string; kind: string; lines: number }>;
    };
    assert.equal(report.items[0]?.name, "MegaService");
    assert.ok((report.items[0]?.lines ?? 0) > (report.items[1]?.lines ?? 0));

    const refStdout = execFileSync(
      process.execPath,
      [
        "-e",
        SANDBOX_CODE_INSPECT_SCRIPT,
        "--",
        JSON.stringify({ action: "references", query: "SmallBox", language: "typescript" }),
      ],
      {
        cwd: dir,
        encoding: "utf8",
        env: { ...process.env, NODE_PATH: path.resolve(process.cwd(), "node_modules") },
      },
    );
    const refReport = JSON.parse(refStdout) as { totalMatches: number };
    assert.ok(refReport.totalMatches >= 3);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("SANDBOX_GIT_INSIGHTS_SCRIPT reports earliest commit, authors and hotspots", async () => {
  const { execFileSync } = await import("node:child_process");
  const { SANDBOX_GIT_INSIGHTS_SCRIPT } = await import("@agent-platform/tools");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-platform-git-insights-"));
  try {
    const runGit = (args: string[], env?: NodeJS.ProcessEnv) =>
      execFileSync("git", args, {
        cwd: dir,
        encoding: "utf8",
        env: { ...process.env, ...env },
      });
    runGit(["init"]);
    runGit(["config", "user.name", "Alice"]);
    runGit(["config", "user.email", "alice@example.com"]);
    fs.writeFileSync(path.join(dir, "README.md"), "# Init\n");
    runGit(["add", "."]);
    runGit(["commit", "-m", "chore: initial commit"], {
      GIT_AUTHOR_DATE: "2025-03-01T10:00:00Z",
      GIT_COMMITTER_DATE: "2025-03-01T10:00:00Z",
    });
    fs.writeFileSync(path.join(dir, "README.md"), "# Updated\n");
    runGit(["add", "."]);
    runGit(["commit", "-m", "docs: update readme"], {
      GIT_AUTHOR_DATE: "2025-06-15T10:00:00Z",
      GIT_COMMITTER_DATE: "2025-06-15T10:00:00Z",
    });

    const stdout = execFileSync(
      process.execPath,
      [
        "-e",
        SANDBOX_GIT_INSIGHTS_SCRIPT,
        "--",
        JSON.stringify({ action: "overview", unshallow: false }),
      ],
      { cwd: dir, encoding: "utf8" },
    );
    const report = JSON.parse(stdout) as {
      totalCommits: number;
      firstCommit: { sha: string; date: string; subject: string; email?: string };
      topAuthors: { author: string; email?: string }[];
      maintenanceSpanDays: number;
    };
    assert.equal(report.totalCommits, 2);
    assert.ok(report.firstCommit.sha.length <= 12);
    assert.equal(report.firstCommit.email, undefined);
    assert.equal(report.topAuthors[0]?.email, undefined);

    // Opt-in includeEmail restores author emails when explicitly requested.
    const withEmailStdout = execFileSync(
      process.execPath,
      [
        "-e",
        SANDBOX_GIT_INSIGHTS_SCRIPT,
        "--",
        JSON.stringify({ action: "overview", unshallow: false, includeEmail: true }),
      ],
      { cwd: dir, encoding: "utf8" },
    );
    const withEmail = JSON.parse(withEmailStdout) as {
      firstCommit: { email?: string };
      topAuthors: { email?: string }[];
    };
    assert.equal(withEmail.firstCommit.email, "alice@example.com");
    assert.equal(withEmail.topAuthors[0]?.email, "alice@example.com");
    assert.ok(report.firstCommit.date.startsWith("2025-03-01"));
    assert.equal(report.firstCommit.subject, "chore: initial commit");
    assert.ok(report.maintenanceSpanDays >= 100);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("DockerSandboxClient importFile and exportFile bridge connector media cleanly", async () => {
  let writtenBytes = Buffer.alloc(0);
  const fakeRunner: DockerRunner = async (args, _timeout, _signal, input) => {
    if (args[0] === "inspect") return { exitCode: 0, stdout: "true\n", stderr: "" };
    if (args[0] === "exec" && args.includes("cat")) {
      return {
        exitCode: 0,
        stdout: writtenBytes.toString("utf8"),
        stderr: "",
        stdoutBuffer: writtenBytes,
      };
    }
    if (args[0] === "exec" && input) {
      writtenBytes = Buffer.from(input);
      return {
        exitCode: 0,
        stdout: JSON.stringify({ path: "/workspace/uploads/demo.txt", bytes: input.length }),
        stderr: "",
      };
    }
    return { exitCode: 0, stdout: "", stderr: "" };
  };
  let uploadedBody = Buffer.alloc(0);
  let uploadedName = "";
  const fakeFetch = (async (url: string | URL, init?: RequestInit) => {
    const u = String(url);
    assert.equal((init?.headers as Record<string, string>)?.Authorization, "Bearer test-token");
    if (init?.method === "POST" && u.endsWith("/media")) {
      uploadedBody = Buffer.from(init.body as Uint8Array);
      uploadedName = decodeURIComponent(
        (init.headers as Record<string, string>)["X-File-Name"] ?? "",
      );
      return new Response(
        JSON.stringify({
          mediaId: "abcdef0123456789abcdef01",
          url: "http://127.0.0.1:3102/media/abcdef0123456789abcdef01",
          fileName: uploadedName,
          mimeType: "text/plain; charset=utf-8",
          size: uploadedBody.length,
          kind: "file",
        }),
        { status: 201 },
      );
    }
    if (u.endsWith("/media/0123456789abcdef01234567")) {
      return new Response("hello from qq attachment", {
        status: 200,
        headers: { "content-type": "text/plain; charset=utf-8" },
      });
    }
    return new Response("not found", { status: 404 });
  }) as typeof fetch;

  const client = new DockerSandboxClient(fakeRunner);
  const opts = {
    image: "agent-platform-sandbox:alpine",
    containerName: "agent-platform-sandbox",
    volumeName: "agent-platform-sandbox-workspace",
    cpus: "1",
    memoryMb: 1024,
    timeoutSeconds: 30,
    media: {
      baseUrl: "http://127.0.0.1:3102",
      token: "test-token",
      publicBasePath: "/api/v1/media/",
    },
  };

  const imported = await client.importFile(
    { mediaId: "/api/v1/media/0123456789abcdef01234567", targetPath: "uploads/demo.txt" },
    opts,
    undefined,
    fakeFetch,
  );
  assert.equal(imported.imported, true);
  assert.equal(writtenBytes.toString("utf8"), "hello from qq attachment");

  const exported = await client.exportFile(
    { path: "uploads/demo.txt", fileName: "fixed.txt", kind: "file" },
    opts,
    undefined,
    fakeFetch,
  );
  assert.equal(exported.exported, true);
  assert.equal(exported.mediaId, "abcdef0123456789abcdef01");
  assert.equal(exported.downloadUrl, "/api/v1/media/abcdef0123456789abcdef01");
  assert.equal(uploadedName, "fixed.txt");
  assert.equal(uploadedBody.toString("utf8"), "hello from qq attachment");
});

test("DockerSandboxClient gitPrepare and gitPushAndPr reject main branch, pass token via stdin only, and open PR", async () => {
  const secretToken = "ghp_super_secret_fixture_token_123456";
  const dockerArgvs: string[][] = [];
  let createdPrInput: Record<string, unknown> | null = null;
  const fakeRunner: DockerRunner = async (args, _timeout, _signal, input) => {
    dockerArgvs.push(args);
    if (args[0] === "inspect") return { exitCode: 0, stdout: "true\n", stderr: "" };
    const payload = input ? (JSON.parse(input.toString("utf8")) as Record<string, unknown>) : {};
    if ("cloneUrl" in payload) {
      return {
        exitCode: 0,
        stdout: JSON.stringify({
          prepared: true,
          cloned: true,
          baseBranch: "main",
          branch: payload.branch,
          headSha: "abc1234567890",
          remoteUrl: "https://github.com/PVPGOOD/agent-platform.git",
        }),
        stderr: "",
      };
    }
    return {
      exitCode: 0,
      stdout: JSON.stringify({
        branch: "feat/sandbox-pr",
        baseBranch: "main",
        commitSha: "def9876543210",
        aheadCommits: 1,
        committed: true,
        remoteUrl: "https://github.com/PVPGOOD/agent-platform.git",
      }),
      stderr: "",
    };
  };

  const client = new DockerSandboxClient(fakeRunner);
  const opts: SandboxOptions = {
    image: "agent-platform-sandbox:alpine",
    containerName: "agent-platform-sandbox",
    volumeName: "agent-platform-sandbox-workspace",
    cpus: "1",
    memoryMb: 1024,
    timeoutSeconds: 30,
    git: {
      token: secretToken,
      createPullRequest: async (input) => {
        createdPrInput = input;
        return {
          number: 42,
          title: input.title,
          htmlUrl: `https://github.com/${input.owner}/${input.repo}/pull/42`,
          draft: Boolean(input.draft),
          state: "open",
        };
      },
    },
  };

  // Reject main/master branch names at schema validation layer.
  await assert.rejects(
    client.gitPrepare(
      { cwd: "agent-platform", repo: "PVPGOOD/agent-platform", branch: "main" },
      opts,
    ),
    /main/,
  );

  const prepared = await client.gitPrepare(
    { cwd: "agent-platform", repo: "PVPGOOD/agent-platform", branch: "feat/sandbox-pr" },
    opts,
  );
  assert.equal(prepared.prepared, true);
  assert.equal(prepared.repo, "PVPGOOD/agent-platform");
  assert.equal(prepared.branch, "feat/sandbox-pr");

  const pr = await client.gitPushAndPr(
    {
      cwd: "agent-platform",
      title: "feat: sandbox PR support",
      body: "Automated PR from sandbox",
      commitMessage: "feat: add sandbox PR",
      draft: false,
    },
    opts,
  );
  assert.equal(pr.pushed, true);
  assert.equal(pr.pullRequest.number, 42);
  assert.equal(pr.pullRequest.htmlUrl, "https://github.com/PVPGOOD/agent-platform/pull/42");
  assert.deepEqual(createdPrInput, {
    owner: "PVPGOOD",
    repo: "agent-platform",
    title: "feat: sandbox PR support",
    body: "Automated PR from sandbox",
    head: "feat/sandbox-pr",
    base: "main",
    draft: false,
  });

  // Token must NEVER appear in any docker CLI argv.
  assert.ok(!JSON.stringify(dockerArgvs).includes(secretToken));

  // Verify SandboxMcpConfiguration exposes sandbox_git_pr strictly as admin write tool.
  const store = new PlatformStore(":memory:");
  try {
    const cfg = new SandboxMcpConfiguration(store, client);
    cfg.patchBuiltin({ revision: 1, enabled: true });
    const tools = cfg.tools();
    const prTool = tools.find((t) => t.contract.name === "sandbox_git_pr");
    assert.ok(prTool);
    assert.equal(prTool.contract.requiredRole, "admin");
    assert.equal(prTool.contract.risk, "write");
    assert.equal(prTool.contract.sideEffects, true);

    const hostExecTool = tools.find((t) => t.contract.name === "sandbox_host_exec");
    assert.ok(hostExecTool);
    assert.equal(hostExecTool.contract.requiredRole, "owner");
    assert.equal(hostExecTool.contract.risk, "write");
    assert.equal(hostExecTool.contract.sideEffects, true);

    const dockerExecTool = tools.find((t) => t.contract.name === "sandbox_exec");
    assert.ok(dockerExecTool);
    assert.equal(dockerExecTool.contract.requiredRole, "owner");
    assert.equal(dockerExecTool.contract.risk, "write");
    assert.equal(dockerExecTool.contract.sideEffects, true);
  } finally {
    store.close();
  }
});

test("Host workspace mode runs git insights (recent_commits + diff), read/write/patch, and splits host_exec vs docker_exec", async () => {
  const { execFileSync } = await import("node:child_process");
  const workspaceRoot = fs.mkdtempSync(path.join(os.tmpdir(), "agent-platform-host-ws-"));
  const repoDir = path.join(workspaceRoot, "demo-repo");
  fs.mkdirSync(repoDir, { recursive: true });

  try {
    const runGit = (args: string[], env?: NodeJS.ProcessEnv) =>
      execFileSync("git", args, {
        cwd: repoDir,
        encoding: "utf8",
        windowsHide: true,
        env: { ...process.env, ...env },
      });
    runGit(["init"]);
    runGit(["config", "user.name", "Alice"]);
    runGit(["config", "user.email", "alice@example.com"]);
    fs.writeFileSync(path.join(repoDir, "README.md"), "\uFEFF# Demo\n\nInitial line\n", "utf8");
    runGit(["add", "."]);
    runGit(["commit", "-m", "chore: initial commit"], {
      GIT_AUTHOR_DATE: "2026-04-01T14:30:00+08:00",
      GIT_COMMITTER_DATE: "2026-04-01T14:30:00+08:00",
    });
    fs.writeFileSync(
      path.join(repoDir, "README.md"),
      "# Demo\n\nInitial line\nAdded host workspace note\n",
      "utf8",
    );
    runGit(["add", "."]);
    runGit(["commit", "-m", "feat: add host workspace note"], {
      GIT_AUTHOR_DATE: "2026-04-02T21:15:00+08:00",
      GIT_COMMITTER_DATE: "2026-04-02T21:15:00+08:00",
    });

    const neverDocker: DockerRunner = async () => {
      throw new Error("Docker must NOT be invoked in host mode");
    };
    const client = new DockerSandboxClient(neverDocker);
    const opts: SandboxOptions = {
      mode: "host",
      workspaceDir: workspaceRoot,
      image: "agent-platform-sandbox:alpine",
      containerName: "agent-platform-sandbox",
      volumeName: "agent-platform-sandbox-workspace",
      cpus: "1",
      memoryMb: 1024,
      timeoutSeconds: 30,
    };

    const rootList = await client.browse("list", "", 0, opts);
    assert.deepEqual(rootList.entries, [{ name: "demo-repo", directory: true }]);
    fs.writeFileSync(path.join(workspaceRoot, ".env"), "secret");
    fs.writeFileSync(path.join(workspaceRoot, "large.txt"), "x".repeat(70000));
    fs.writeFileSync(path.join(workspaceRoot, "blob"), Buffer.from([0, 1]));
    const preview = await client.browse("preview", "large.txt", 0, opts);
    assert.equal(preview.truncated, true);
    assert.equal(String(preview.text).length, 65536);
    assert.equal((await client.browse("preview", "blob", 0, opts)).binary, true);
    await assert.rejects(client.browse("preview", ".env", 0, opts));
    await assert.rejects(client.browse("list", "..", 0, opts));
    const pathInRepo = "demo-repo/测试 文件.md";
    const upload = (text: string) =>
      client.browse("upload", pathInRepo, 0, opts, undefined, Buffer.from(text));
    assert.equal((await upload("original")).bytes, 8);
    await assert.rejects(upload("collision"));
    assert.equal((await client.browse("preview", pathInRepo, 0, opts)).text, "original");
    const removed = await client.browse("delete", pathInRepo, 0, opts);
    assert.ok(!fs.existsSync(path.join(workspaceRoot, pathInRepo)));
    assert.equal(
      fs.readFileSync(path.join(workspaceRoot, String(removed.trash)), "utf8"),
      "original",
    );
    await assert.rejects(client.browse("preview", String(removed.trash), 0, opts));
    await assert.rejects(client.browse("delete", "", 0, opts));
    await assert.rejects(client.browse("delete", ".env", 0, opts));
    const link = path.join(workspaceRoot, "linked");
    fs.symlinkSync(repoDir, link, process.platform === "win32" ? "junction" : "dir");
    await assert.rejects(client.browse("list", "linked", 0, opts));
    fs.unlinkSync(link);
    const health = await client.checkHealth(opts);
    assert.equal(health.mode, "host");
    assert.equal(health.ready, true);
    assert.ok(health.gitVersion?.toLowerCase().includes("git"));

    const status = await client.status(opts);
    assert.equal(status.mode, "host");
    assert.equal("workspaceDir" in status ? status.workspaceDir : undefined, "/workspace");
    assert.ok(!String(status.summary ?? "").includes(workspaceRoot));
    assert.equal(status.cachedRepos?.length, 1);
    assert.equal(status.cachedRepos?.[0]?.dir, "demo-repo");

    // Container exec must strictly refuse in host mode instead of silently falling back to host.
    await assert.rejects(
      client.exec({ command: "echo hi", cwd: "demo-repo" }, opts),
      /sandbox_exec 仅用于 Alpine Docker 容器/,
    );

    // Host exec works cleanly inside the configured workspace.
    const hostRun = await client.hostExec(
      { command: "git rev-list --count HEAD", cwd: "demo-repo" },
      opts,
    );
    assert.equal(hostRun.exitCode, 0);
    assert.equal(hostRun.runtime, "host");
    assert.equal(hostRun.stdout.trim(), "2");

    const profile = (await client.gitInsights(
      { cwd: "demo-repo", action: "profile", limit: 5, unshallow: false },
      opts,
    )) as {
      monthly: unknown[];
      totalCommits: number;
      uniqueAuthors: number;
      firstCommit: { subject: string };
    };
    assert.deepEqual(profile.monthly, [{ month: "2026-04", ordinary: 2, merges: 0 }]);
    assert.equal(profile.totalCommits, 2);
    assert.equal(profile.uniqueAuthors, 1);
    assert.equal(profile.firstCommit.subject, "chore: initial commit");
    assert.doesNotMatch(JSON.stringify(profile), /alice@example/);
    runGit(["tag", "v1", "HEAD~1"]);
    runGit(["tag", "v2", "HEAD"]);
    // Structured recent_commits and diff work without any shell exec.
    const recent = (await client.gitInsights(
      { cwd: "demo-repo", action: "recent_commits", limit: 5, unshallow: false },
      opts,
    )) as {
      count: number;
      tagEvidence: { tag: string; containsSample: string[] }[];
      commits: Array<{ sha: string; authorDate: string; subject: string; insertions: number }>;
      hourDistribution: Record<string, number>;
    };
    assert.equal(recent.count, 2);
    const limited = (await client.gitInsights(
      { cwd: "demo-repo", action: "recent_commits", limit: 1, unshallow: false },
      opts,
    )) as { count: number; totalCommits: number; truncated: boolean };
    assert.equal(limited.count, 1);
    assert.equal(limited.totalCommits, 2);
    assert.equal(limited.truncated, true);
    assert.deepEqual(recent.tagEvidence.find((t) => t.tag === "v1")?.containsSample, [
      recent.commits[1]!.sha,
    ]);
    assert.deepEqual(
      recent.tagEvidence.find((t) => t.tag === "v2")?.containsSample,
      recent.commits.map((c) => c.sha),
    );
    assert.equal(recent.commits[0]?.subject, "feat: add host workspace note");
    assert.ok(recent.commits[0]?.authorDate.startsWith("2026-04-02T21:15:00"));
    assert.equal(recent.hourDistribution["21"], 1);

    const diff = (await client.gitInsights(
      { cwd: "demo-repo", action: "diff", ref: "HEAD~1..HEAD", limit: 20, unshallow: false },
      opts,
    )) as { commits: Array<{ subject: string }>; patch: string; stat: string };
    assert.equal(diff.commits.length, 1);
    assert.match(diff.patch, /\+Added host workspace note/);
    assert.match(diff.stat, /README\.md/);

    // Read/patch/write work cleanly in host workspace.
    const read = await client.readFile(
      { path: "demo-repo/README.md", startLine: 1, endLine: 4 },
      opts,
    );
    assert.match(read.content, /Added host workspace note/);

    const june = {
      GIT_AUTHOR_DATE: "2026-06-02T10:00:00Z",
      GIT_COMMITTER_DATE: "2026-06-02T10:00:00Z",
    };
    const base = runGit(["branch", "--show-current"]).trim();
    runGit(["checkout", "-qb", "side"]);
    runGit(["commit", "--allow-empty", "-m", "test: second Alice"], {
      ...june,
      GIT_AUTHOR_EMAIL: "other@example.org",
    });
    runGit(["checkout", "-q", base]);
    runGit(["merge", "--no-ff", "side", "-m", "merge side"], june);
    const timeline = (await client.gitInsights(
      { cwd: "demo-repo", action: "profile", limit: 1, unshallow: false },
      opts,
    )) as typeof profile;
    assert.equal(timeline.uniqueAuthors, 2);
    assert.deepEqual(timeline.monthly, [
      { month: "2026-04", ordinary: 2, merges: 0 },
      { month: "2026-05", ordinary: 0, merges: 0 },
      { month: "2026-06", ordinary: 1, merges: 1 },
    ]);
    const patched = await client.patchFile(
      {
        path: "demo-repo/README.md",
        edits: [
          { target: "Added host workspace note", replacement: "Updated host workspace note" },
        ],
      },
      opts,
    );
    assert.equal(patched.patched, true);
    const readAfter = await client.readFile({ path: "demo-repo/README.md" }, opts);
    assert.match(readAfter.content, /Updated host workspace note/);
  } finally {
    fs.rmSync(workspaceRoot, { recursive: true, force: true });
  }
});

test("Skills support Markdown variants and conversation files stay out of model input", async () => {
  const guides = [
    "workspace-shell-http",
    "patch-verification",
    "workspace-inventory",
    "workspace-verification",
    "repository-assessment",
  ];
  assert.deepEqual(
    readSkills(guides, { agentId: "worker.fast" }).missing,
    guides.filter((g) => g !== "repository-assessment"),
  );
  assert.deepEqual(readSkills(guides, { agentId: "worker.heavy" }).missing, []);
  assert.equal(readSkills(guides, { agentId: "chat.main" }).skills.length, 0);
  // 1. readSkills handles <skill>/SKILL.md, <skill>.md, and backslash reference paths
  const skillRes = readSkills(
    [
      "emotional-support/SKILL.md",
      "asking-questions.md",
      "github-workspace-research\\references\\git-history-and-diff.md",
    ],
    {},
  );
  assert.equal(skillRes.missing.length, 0);
  assert.ok(skillRes.skills.some((s) => s.name === "emotional-support"));
  assert.ok(skillRes.skills.some((s) => s.name === "asking-questions"));
  assert.ok(
    skillRes.references.some(
      (r) => r.skill === "github-workspace-research" && r.reference === "git-history-and-diff.md",
    ),
  );

  // Recent files pass only a sandbox path. A missing resolver never falls back to local text.
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-platform-md-media-"));
  try {
    const mdWithCode = "# 笔记\n\n```ts\nconst x = 1;\n```\n";
    const mdUtf8Path = path.join(tmpDir, "notes.bin"); // simulates connector losing .md extension + octet-stream
    fs.writeFileSync(mdUtf8Path, mdWithCode, "utf8");

    const mdUtf16Path = path.join(tmpDir, "utf16.md");
    fs.writeFileSync(
      mdUtf16Path,
      Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from("# UTF16 标题\n正文内容", "utf16le")]),
    );

    const makeMsg = (
      id: string,
      sentAt: string,
      segments: ArchivedMessage["message"]["segments"],
    ): ArchivedMessage => ({
      id,
      connectorId: "mock",
      conversationKey: "mock:group:g1",
      self: false,
      receivedAt: sentAt,
      message: {
        messageId: id,
        conversation: { platform: "mock", conversationId: "g1", kind: "group", name: "测试群" },
        sender: { platform: "mock", userId: "u1", nickname: "Alice" },
        segments,
        sentAt,
      },
    });

    const sentFileMsg = makeMsg("m1", "2026-12-16T10:00:00Z", [
      {
        type: "media",
        kind: "file",
        fileName: "notes.bin",
        mimeType: "application/octet-stream",
        localPath: mdUtf8Path,
      },
    ]);
    const followUpMsg = makeMsg("m2", "2026-12-16T10:00:30Z", [
      { type: "text", text: "帮我读一下这个 md 里的代码" },
    ]);

    const loadedRecent = await loadConversationMedia(
      followUpMsg,
      [],
      [sentFileMsg, followUpMsg],
      new AbortController().signal,
      async () => ({ path: "uploads/test/notes.bin" }),
    );
    assert.equal(loadedRecent.textBlocks.length, 1);
    assert.ok(loadedRecent.textBlocks[0]!.includes("uploads/test/notes.bin"));
    assert.ok(!JSON.stringify(loadedRecent).includes("const x = 1"));
    assert.deepEqual(loadedRecent.attachments, []);
    const utf16Msg = makeMsg("m3", "2026-12-16T10:01:00Z", [
      {
        type: "media",
        kind: "file",
        fileName: "utf16.md",
        mimeType: "text/markdown; charset=utf-8",
        localPath: mdUtf16Path,
      },
    ]);
    const loadedUtf16 = await loadConversationMedia(
      utf16Msg,
      [],
      [utf16Msg],
      new AbortController().signal,
    );
    assert.equal(loadedUtf16.textBlocks.length, 1);
    assert.match(loadedUtf16.textBlocks[0]!, /未能加载/);
    assert.ok(!JSON.stringify(loadedUtf16).includes("UTF16 标题"));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("SANDBOX_TOPOLOGY_SCRIPT emits asciiTopology/coreModules and SANDBOX_CALLGRAPH_SCRIPT traces ASCII call chains", async () => {
  const { execFileSync } = await import("node:child_process");
  const { SANDBOX_CALLGRAPH_SCRIPT, SANDBOX_TOPOLOGY_SCRIPT } =
    await import("@agent-platform/tools");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-platform-callgraph-"));
  try {
    fs.mkdirSync(path.join(dir, "packages/core/src"), { recursive: true });
    fs.mkdirSync(path.join(dir, "packages/app/src"), { recursive: true });
    fs.writeFileSync(
      path.join(dir, "packages/core/package.json"),
      JSON.stringify({ name: "@demo/core" }),
    );
    fs.writeFileSync(
      path.join(dir, "packages/app/package.json"),
      JSON.stringify({ name: "@demo/app", dependencies: { "@demo/core": "workspace:*" } }),
    );
    fs.writeFileSync(
      path.join(dir, "packages/core/src/engine.ts"),
      `export function runCore() { return computeScore(); }\nfunction computeScore() { return 42; }\n`,
    );
    fs.writeFileSync(
      path.join(dir, "packages/app/src/main.ts"),
      `import { runCore } from "../../core/src/engine.js";\nexport function bootstrap() { return runCore(); }\n`,
    );

    const topoOut = JSON.parse(
      execFileSync(process.execPath, ["-e", SANDBOX_TOPOLOGY_SCRIPT, "--", "4", "100", "true"], {
        cwd: dir,
        encoding: "utf8",
      }),
    ) as { asciiTopology?: string; coreModules?: { name: string; dependedBy: number }[] };
    assert.match(topoOut.asciiTopology ?? "", /\[@demo\/app\] ──▶ @demo\/core/);
    assert.equal(topoOut.coreModules?.[0]?.name, "@demo/core");
    assert.equal(topoOut.coreModules?.[0]?.dependedBy, 1);

    const moduleGraph = JSON.parse(
      execFileSync(
        process.execPath,
        ["-e", SANDBOX_CALLGRAPH_SCRIPT, "--", JSON.stringify({ direction: "downstream" })],
        { cwd: dir, encoding: "utf8" },
      ),
    ) as { asciiDownstream?: string; coreFiles?: { file: string; importedBy: number }[] };
    assert.match(moduleGraph.asciiDownstream ?? "", /packages\/app\/src\/main\.ts/);
    assert.match(moduleGraph.asciiDownstream ?? "", /packages\/core\/src\/engine\.ts/);
    assert.equal(moduleGraph.coreFiles?.[0]?.file, "packages/core/src/engine.ts");

    const symGraph = JSON.parse(
      execFileSync(
        process.execPath,
        [
          "-e",
          SANDBOX_CALLGRAPH_SCRIPT,
          "--",
          JSON.stringify({ symbol: "runCore", direction: "both" }),
        ],
        { cwd: dir, encoding: "utf8" },
      ),
    ) as { found: boolean; asciiDownstream?: string; asciiUpstream?: string };
    assert.equal(symGraph.found, true);
    assert.match(symGraph.asciiDownstream ?? "", /computeScore/);
    assert.match(symGraph.asciiUpstream ?? "", /bootstrap/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("sandbox model calls canonicalize virtual read paths without accepting traversal or extending writes", () => {
  const parse = (name: string, args: unknown) =>
    sandboxToolSpecs.find((spec) => spec.name === name)!.parse(args);
  assert.deepEqual(parse("sandbox_read_file", { cwd: "demo", path: "src/a.ts", startLine: 2 }), {
    path: "demo/src/a.ts",
    startLine: 2,
  });
  assert.deepEqual(parse("sandbox_read_file", { path: "/workspace/demo/src/a.ts" }), {
    path: "demo/src/a.ts",
  });
  assert.deepEqual(
    parse("sandbox_code_inspect", { cwd: "/workspace/demo" }),
    parse("sandbox_code_inspect", { cwd: "demo" }),
  );
  for (const cwd of ["/tmp/demo", "/workspace/../demo", "/workspace//etc", "../demo", "bad\\path"])
    assert.throws(() => parse("sandbox_read_file", { cwd, path: "file.ts" }));
  assert.throws(() => parse("sandbox_read_file", { cwd: "demo", path: "../secret" }));
  assert.throws(() => parse("sandbox_read_file", { cwd: "demo", path: "/etc/file" }));
  assert.throws(() => parse("sandbox_write_file", { path: "/workspace/demo/file", content: "x" }));
  assert.throws(() =>
    parse("sandbox_git_prepare", { cwd: "/workspace/demo", branch: "feat/test" }),
  );
});

test("workspace input validates paths and scopes terminal messages", () => {
  const base = { mode: "docker", revision: 2 };
  for (const path of ["", "..", "../file", "/etc", "a//b", "a\\b", "X:root"]) {
    assert.equal(
      workspaceRequestSchema.safeParse({ ...base, path, action: "delete" }).success,
      false,
    );
  }
  assert.throws(() =>
    workspaceRequestSchema.parse({ ...base, path: "file", action: "upload", data: "not valid" }),
  );
  assert.throws(() =>
    workspaceRequestSchema.parse({
      ...base,
      path: "",
      action: "input",
      id: "other",
      cols: 80,
      rows: 30,
      data: "ls",
    }),
  );
});
test("explorer shares pending reads and invalidates cached results after writes", async () => {
  let reads = 0;
  const api = {
    workspace: async () => ({
      action: "preview",
      text: String(++reads),
      bytes: 1,
      truncated: false,
      binary: false,
    }),
  } as unknown as ApiClient;
  const cache = new ExplorerCache(api, "docker", 2);
  const [a, b] = await Promise.all([cache.preview("demo"), cache.preview("demo")]);
  assert.equal(a, b);
  assert.equal(await cache.preview("demo"), a);
  assert.equal(reads, 1);
  cache.clear();
  assert.equal(cache.peekPreview("demo"), undefined);
  assert.equal((await cache.preview("demo")).text, "2");
  const stale = cache.preview("other");
  cache.clear();
  await stale;
  assert.equal(cache.peekPreview("other"), undefined);
});

test("structured writes invalidate cached sandbox reads even without shell access", () => {
  for (const name of [
    "sandbox_patch_file",
    "sandbox_write_file",
    "sandbox_import_file",
    "sandbox_read_file",
  ]) {
    const contract = {
      name,
      description: name,
      category: "sandbox",
      scope: "conversation",
      requiredRole: "member",
      risk: "read",
      sideEffects: false,
      idempotent: false,
      timeoutMs: 1000,
    } as const;
    const changes = name !== "sandbox_read_file";
    assert.equal(readCacheKey(name, { path: "a.js" }, contract) === null, changes);
    assert.equal(invalidatesWorkspaceCache(name, {}, contract), changes);
  }
});
