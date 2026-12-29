import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { sharedWorkspaceRepoLock } from "../concurrency.js";
import { SANDBOX_CALLGRAPH_SCRIPT } from "./callgraph.js";
import { SANDBOX_CODE_INSPECT_SCRIPT } from "./code-inspect.js";
import {
  buildHostEnv,
  detectHostShell,
  resolveHostWorkspaceRoot,
  resolveSafeHostPath,
  runHostProcess,
  truncateHostOutput,
  type HostWorkspaceOptions,
} from "./host-env.js";
import { SANDBOX_TOPOLOGY_SCRIPT } from "./topology.js";

export {
  buildHostEnv,
  resolveHostWorkspaceRoot,
  resolveSafeHostPath,
  runHostProcess,
  type HostRunResult,
  type HostWorkspaceOptions,
} from "./host-env.js";
export {
  grepInHostWorkspace,
  patchFileInHostWorkspace,
  readBytesInHostWorkspace,
  readFileInHostWorkspace,
  readFilesInHostWorkspace,
  writeBytesInHostWorkspace,
} from "./host-file-ops.js";
export {
  gitInsightsInHostWorkspace,
  gitPrepareInHostWorkspace,
  gitPushInHostWorkspace,
} from "./host-git-ops.js";

export async function checkHostWorkspaceHealth(
  options: HostWorkspaceOptions,
  signal?: AbortSignal,
) {
  let root: string;
  try {
    root = resolveHostWorkspaceRoot(options.workspaceDir);
  } catch (err) {
    return {
      mode: "host" as const,
      ready: false,
      dockerReady: false,
      imagePresent: false,
      containerRunning: false,
      workspaceDir: options.workspaceDir,
      summary: `宿主机工作目录不可用：${err instanceof Error ? err.message : String(err)}`,
    };
  }
  const gitVer = await runHostProcess("git", ["--version"], {
    cwd: root,
    timeoutMs: 8_000,
    env: buildHostEnv(options.proxyUrl),
    signal,
  });
  if (gitVer.exitCode !== 0) {
    return {
      mode: "host" as const,
      ready: false,
      dockerReady: false,
      imagePresent: false,
      containerRunning: false,
      workspaceDir: root,
      summary: "宿主机未检测到 git 命令，请先安装并配置 PATH 中的 git",
    };
  }
  const gitVersion = gitVer.stdout.trim();
  return {
    mode: "host" as const,
    ready: true,
    dockerReady: false,
    imagePresent: false,
    containerRunning: false,
    workspaceDir: root,
    gitVersion,
    summary: `宿主机工作区就绪（${gitVersion} · ${root}）`,
  };
}

export async function execInHostWorkspace(
  input: { command: string; cwd?: string | undefined; timeoutSeconds?: number | undefined },
  options: HostWorkspaceOptions,
  signal?: AbortSignal,
) {
  const workdir = resolveSafeHostPath(options.workspaceDir, input.cwd);
  if (!fs.existsSync(workdir) || !fs.statSync(workdir).isDirectory()) {
    throw new Error(`工作目录不存在：${input.cwd ?? "."}`);
  }
  const shell = detectHostShell();
  const timeoutMs =
    Math.min(120, Math.max(5, input.timeoutSeconds ?? options.timeoutSeconds)) * 1000;
  const res = await runHostProcess(shell.cmd, shell.args(input.command), {
    cwd: workdir,
    timeoutMs,
    env: buildHostEnv(options.proxyUrl),
    signal,
  });
  const out = truncateHostOutput(res.stdout);
  const err = truncateHostOutput(res.stderr);
  return {
    exitCode: res.exitCode,
    runtime: "host" as const,
    workdir: input.cwd ? input.cwd.replace(/^\/+|\/+$/g, "") : ".",
    stdout: out.value,
    stderr: err.value,
    truncated: out.truncated || err.truncated,
  };
}

async function availableCommands(
  root: string,
  options: HostWorkspaceOptions,
  signal?: AbortSignal,
) {
  const shell = detectHostShell();
  const command =
    shell.cmd === "powershell.exe"
      ? "Get-Command bash,curl,wget,patch,jq,rg,git,node,python3,unzip,tar,gzip,bsdtar,7z,7zz,unrar -CommandType Application -ErrorAction SilentlyContinue | ForEach-Object { $_.Name -replace '\\.exe$', '' }"
      : 'for tool in bash curl wget patch jq rg git node python3 unzip tar gzip bsdtar 7z 7zz unrar; do command -v "$tool" >/dev/null && echo "$tool"; done';
  const result = await runHostProcess(shell.cmd, shell.args(command), {
    cwd: root,
    env: buildHostEnv(options.proxyUrl),
    timeoutMs: 5000,
    signal,
  });
  return result.stdout.trim().split(/\r?\n/).filter(Boolean);
}

export async function statusInHostWorkspace(options: HostWorkspaceOptions, signal?: AbortSignal) {
  const health = await checkHostWorkspaceHealth(options, signal);
  if (!health.ready || !health.workspaceDir) {
    return {
      ...health,
      workspaceDir: "/workspace",
      cachedRepos: [],
      workspaceEntries: [] as string[],
    };
  }
  const root = health.workspaceDir;
  const env = buildHostEnv(options.proxyUrl);
  const cachedRepos: Array<{
    dir: string;
    remoteUrl?: string;
    branch?: string;
    latestCommit?: string;
  }> = [];
  const workspaceEntries: string[] = [];
  const entries = fs
    .readdirSync(root, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .sort((a, b) => a.name.localeCompare(b.name));

  for (const entry of entries.slice(0, 60)) {
    const full = path.join(root, entry.name);
    if (fs.existsSync(path.join(full, ".git"))) {
      const [urlRes, brRes, headRes] = await Promise.all([
        runHostProcess("git", ["config", "--get", "remote.origin.url"], {
          cwd: full,
          timeoutMs: 5_000,
          env,
          signal,
        }),
        runHostProcess("git", ["rev-parse", "--abbrev-ref", "HEAD"], {
          cwd: full,
          timeoutMs: 5_000,
          env,
          signal,
        }),
        runHostProcess("git", ["log", "-1", "--format=%h %cs %s"], {
          cwd: full,
          timeoutMs: 5_000,
          env,
          signal,
        }),
      ]);
      const remoteUrl = urlRes.exitCode === 0 ? urlRes.stdout.trim() : "";
      const branch = brRes.exitCode === 0 ? brRes.stdout.trim() : "";
      const latestCommit = headRes.exitCode === 0 ? headRes.stdout.trim() : "";
      cachedRepos.push({
        dir: entry.name,
        ...(remoteUrl ? { remoteUrl } : {}),
        ...(branch ? { branch } : {}),
        ...(latestCommit ? { latestCommit } : {}),
      });
      workspaceEntries.push(
        `${entry.name} (${remoteUrl || "git"} · ${branch || "HEAD"} · ${latestCommit || ""})`.trim(),
      );
    } else {
      workspaceEntries.push(entry.name);
    }
  }
  return {
    ...health,
    // Expose only the virtual workspace root to models so they never copy host absolute paths into cwd/path.
    workspaceDir: "/workspace",
    summary: `宿主机工作区就绪（${health.gitVersion} · 虚拟根 /workspace；工具 cwd/path 请使用相对目录名）`,
    cachedRepos,
    commands: await availableCommands(root, options, signal),
    workspaceEntries,
  };
}

export async function repoTopologyInHostWorkspace(
  input: { cwd: string; maxDepth: number; maxEntries: number; includeMermaid: boolean },
  options: HostWorkspaceOptions,
  signal?: AbortSignal,
) {
  const workdir = resolveSafeHostPath(options.workspaceDir, input.cwd);
  return sharedWorkspaceRepoLock.withReadLock(
    workdir,
    async () => {
      if (!fs.existsSync(workdir)) {
        throw new Error(`生成项目拓扑失败：工作目录 ${input.cwd} 不存在`);
      }
      const res = await runHostProcess(
        process.execPath,
        [
          "-e",
          SANDBOX_TOPOLOGY_SCRIPT,
          "--",
          String(input.maxDepth),
          String(input.maxEntries),
          String(input.includeMermaid),
        ],
        {
          cwd: workdir,
          timeoutMs: Math.min(60, Math.max(10, options.timeoutSeconds)) * 1000,
          env: buildHostEnv(options.proxyUrl),
          signal,
        },
      );
      if (res.exitCode !== 0) {
        throw new Error(
          `生成项目拓扑失败（${input.cwd}）：${res.stderr.trim() || res.stdout.trim()}`,
        );
      }
      return JSON.parse(res.stdout) as unknown;
    },
    signal,
  );
}

export async function callGraphInHostWorkspace(
  input: {
    cwd: string;
    entry?: string | undefined;
    symbol?: string | undefined;
    direction?: "downstream" | "upstream" | "both" | undefined;
    maxDepth?: number | undefined;
    maxNodes?: number | undefined;
  },
  options: HostWorkspaceOptions,
  signal?: AbortSignal,
) {
  const workdir = resolveSafeHostPath(options.workspaceDir, input.cwd);
  return sharedWorkspaceRepoLock.withReadLock(
    workdir,
    async () => {
      if (!fs.existsSync(workdir)) {
        throw new Error(`生成调用链失败：工作目录 ${input.cwd} 不存在`);
      }
      const res = await runHostProcess(
        process.execPath,
        ["-e", SANDBOX_CALLGRAPH_SCRIPT, "--", JSON.stringify(input)],
        {
          cwd: workdir,
          timeoutMs: Math.min(60, Math.max(10, options.timeoutSeconds)) * 1000,
          env: buildHostEnv(options.proxyUrl),
          signal,
        },
      );
      if (res.exitCode !== 0) {
        throw new Error(
          `生成调用链失败（${input.cwd}）：${res.stderr.trim() || res.stdout.trim()}`,
        );
      }
      return JSON.parse(res.stdout) as unknown;
    },
    signal,
  );
}

export async function codeInspectInHostWorkspace(
  input: {
    cwd: string;
    action: string;
    path?: string | undefined;
    query?: string | undefined;
    kind: string;
    language: string;
    limit: number;
  },
  options: HostWorkspaceOptions,
  signal?: AbortSignal,
) {
  const workdir = resolveSafeHostPath(options.workspaceDir, input.cwd);
  return sharedWorkspaceRepoLock.withReadLock(
    workdir,
    async () => {
      if (!fs.existsSync(workdir)) {
        throw new Error(`代码符号分析失败：工作目录 ${input.cwd} 不存在`);
      }
      const payload = JSON.stringify({
        action: input.action,
        ...(input.path ? { path: input.path } : {}),
        ...(input.query ? { query: input.query } : {}),
        kind: input.kind,
        language: input.language,
        limit: input.limit,
      });
      const hostNodePaths: string[] = [];
      try {
        const req = createRequire(import.meta.url);
        const tsPkg = req.resolve("typescript/package.json");
        hostNodePaths.push(path.dirname(path.dirname(tsPkg)));
      } catch {
        // Host environment without typescript devDependency uses built-in fallback parser.
      }
      const cwdNodeModules = path.join(process.cwd(), "node_modules");
      if (fs.existsSync(cwdNodeModules) && !hostNodePaths.includes(cwdNodeModules)) {
        hostNodePaths.push(cwdNodeModules);
      }
      const env = buildHostEnv(options.proxyUrl);
      if (hostNodePaths.length) {
        env.NODE_PATH = env.NODE_PATH
          ? `${hostNodePaths.join(path.delimiter)}${path.delimiter}${env.NODE_PATH}`
          : hostNodePaths.join(path.delimiter);
      }
      const res = await runHostProcess(
        process.execPath,
        ["-e", SANDBOX_CODE_INSPECT_SCRIPT, "--", payload],
        {
          cwd: workdir,
          timeoutMs: Math.min(60, Math.max(15, options.timeoutSeconds)) * 1000,
          env,
          signal,
        },
      );
      if (res.exitCode !== 0) {
        throw new Error(
          `代码符号分析失败（${input.cwd}）：${res.stderr.trim() || res.stdout.trim()}`,
        );
      }
      return JSON.parse(res.stdout) as unknown;
    },
    signal,
  );
}
