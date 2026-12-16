import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  callSandboxMcp,
  DockerSandboxClient,
  sandboxExecInput,
  type DockerRunner,
  type SandboxOptions,
} from "@agent-platform/tools";
import { PlatformStore } from "@agent-platform/store";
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
    return { exitCode: 1, stdout: "", stderr: "" };
  };
  const registry = new BuiltinMcpRegistry().register(
    new SandboxMcpConfiguration(store, new DockerSandboxClient(fakeRunner)),
  );

  try {
    const initial = registry.list().find((item) => item.id === "sandbox")!;
    assert.equal(initial.enabled, false);
    assert.equal(initial.tools.length, 12);
    assert.equal(registry.tools().length, 0);

    const enabled = registry.patch("sandbox", {
      revision: initial.revision,
      enabled: true,
      values: { memoryMb: 1024, proxyUrl: "http://host.docker.internal:7897" },
    });
    assert.equal(enabled.enabled, true);
    assert.equal(registry.tools().length, 12);

    const checked = await registry.check("sandbox");
    assert.equal(checked.status, "ok");
    assert.ok(checked.statusSummary?.includes("agent-platform-sandbox:alpine"));
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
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
      firstCommit: { date: string; subject: string };
      maintenanceSpanDays: number;
    };
    assert.equal(report.totalCommits, 2);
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
  } finally {
    store.close();
  }
});
