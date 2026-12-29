import { execFile, execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { SANDBOX_CALLGRAPH_SCRIPT } from "./callgraph.js";
import { SANDBOX_CODE_INSPECT_SCRIPT } from "./code-inspect.js";
import { SANDBOX_GIT_INSIGHTS_SCRIPT } from "./git-insights.js";
import { SANDBOX_TOPOLOGY_SCRIPT } from "./topology.js";

const execFileAsync = promisify(execFile);
const MAX_OUTPUT_CHARS = 16_000;

export interface HostRunResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  stdoutBuffer?: Buffer;
}

export interface HostWorkspaceOptions {
  workspaceDir: string;
  proxyUrl?: string | undefined;
  timeoutSeconds: number;
  gitToken?: string | undefined;
}

function truncateOutput(text: string): { value: string; truncated: boolean } {
  if (text.length <= MAX_OUTPUT_CHARS) return { value: text, truncated: false };
  return {
    value: `${text.slice(0, MAX_OUTPUT_CHARS)}\n...(truncated, total ${text.length} chars)`,
    truncated: true,
  };
}

function isSubPath(root: string, target: string): boolean {
  const rel = path.relative(root, target);
  if (rel === "") return true;
  if (rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) return false;
  return true;
}

export function resolveHostWorkspaceRoot(workspaceDir: string): string {
  const trimmed = workspaceDir.trim();
  if (!trimmed) {
    throw new Error("宿主机工作目录未配置（workspaceDir 不能为空）");
  }
  const resolved = path.resolve(trimmed);
  fs.mkdirSync(resolved, { recursive: true });
  return fs.realpathSync(resolved);
}

export function resolveSafeHostPath(rootDir: string, relativePath?: string): string {
  const realRoot = resolveHostWorkspaceRoot(rootDir);
  if (!relativePath) return realRoot;
  const clean = relativePath.trim().replace(/^\/+|\/+$/g, "");
  if (!clean) return realRoot;
  if (
    clean.includes("\\") ||
    clean.includes(":") ||
    clean.split("/").some((seg) => seg === ".." || seg === "")
  ) {
    throw new Error(`非法的工作区相对路径：${relativePath}`);
  }
  const candidate = path.resolve(realRoot, clean);
  if (!isSubPath(realRoot, candidate)) {
    throw new Error(`路径越界：${relativePath}`);
  }
  // Walk up to the nearest existing ancestor and verify realpath to block symlink escapes.
  let ancestor = candidate;
  while (!fs.existsSync(ancestor)) {
    const parent = path.dirname(ancestor);
    if (parent === ancestor) break;
    ancestor = parent;
  }
  if (fs.existsSync(ancestor)) {
    const realAncestor = fs.realpathSync(ancestor);
    if (!isSubPath(realRoot, realAncestor)) {
      throw new Error(`符号链接越界：${relativePath}`);
    }
  }
  return candidate;
}

function resolveNodePathEnv(): string {
  const candidates = [
    fileURLToPath(new URL("../../../node_modules", import.meta.url)),
    fileURLToPath(new URL("../node_modules", import.meta.url)),
  ].filter((dir) => fs.existsSync(dir));
  const existing = process.env.NODE_PATH ? [process.env.NODE_PATH] : [];
  return [...new Set([...candidates, ...existing])].join(path.delimiter);
}

export function buildHostEnv(proxyUrl?: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  const nodePath = resolveNodePathEnv();
  if (nodePath) env.NODE_PATH = nodePath;
  const rawProxy = proxyUrl?.trim();
  if (rawProxy) {
    // Translate Docker-style host.docker.internal proxy URLs to 127.0.0.1 when running on the host.
    const proxy = rawProxy.replace(/host\.docker\.internal/gi, "127.0.0.1");
    env.HTTP_PROXY = proxy;
    env.HTTPS_PROXY = proxy;
    env.http_proxy = proxy;
    env.https_proxy = proxy;
    if (!env.NO_PROXY && !env.no_proxy) {
      env.NO_PROXY = "localhost,127.0.0.1";
    }
  }
  return env;
}

let cachedWindowsGitRoot: string | null | undefined;

function detectWindowsGitRoot(): string | null {
  if (process.platform !== "win32") return null;
  if (cachedWindowsGitRoot !== undefined) return cachedWindowsGitRoot;
  try {
    const out = execFileSync("where", ["git"], {
      encoding: "utf8",
      windowsHide: true,
      timeout: 3_000,
    });
    const first = out
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find(Boolean);
    if (first) {
      // Typically <GitRoot>\cmd\git.exe or <GitRoot>\bin\git.exe
      cachedWindowsGitRoot = path.dirname(path.dirname(first));
      return cachedWindowsGitRoot;
    }
  } catch {
    // ignore
  }
  cachedWindowsGitRoot = null;
  return null;
}

function detectHostShell(): { cmd: string; args: (command: string) => string[] } {
  if (process.platform !== "win32") {
    if (fs.existsSync("/bin/bash")) {
      return { cmd: "/bin/bash", args: (command) => ["-lc", command] };
    }
    return { cmd: "/bin/sh", args: (command) => ["-c", command] };
  }
  const gitRoot = detectWindowsGitRoot();
  if (gitRoot) {
    const gitBash = path.join(gitRoot, "bin", "bash.exe");
    if (fs.existsSync(gitBash)) {
      return { cmd: gitBash, args: (command) => ["-lc", command] };
    }
  }
  return {
    cmd: "powershell.exe",
    args: (command) => ["-NoProfile", "-NonInteractive", "-Command", command],
  };
}

function detectPatchBinary(): string | null {
  if (process.platform === "win32") {
    const gitRoot = detectWindowsGitRoot();
    if (gitRoot) {
      const gitPatch = path.join(gitRoot, "usr", "bin", "patch.exe");
      if (fs.existsSync(gitPatch)) return gitPatch;
    }
    return null;
  }
  return "patch";
}

export async function runHostProcess(
  cmd: string,
  args: string[],
  opts: {
    cwd: string;
    timeoutMs: number;
    env?: NodeJS.ProcessEnv | undefined;
    signal?: AbortSignal | undefined;
    input?: Buffer | undefined;
  },
): Promise<HostRunResult> {
  if (opts.input !== undefined) {
    return new Promise<HostRunResult>((resolve) => {
      const child = spawn(cmd, args, {
        cwd: opts.cwd,
        env: opts.env,
        windowsHide: true,
        ...(opts.signal ? { signal: opts.signal } : {}),
      });
      const outChunks: Buffer[] = [];
      const errChunks: Buffer[] = [];
      let totalOut = 0;
      const maxOut = 12 * 1024 * 1024;
      let killedByTimeout = false;
      const timer = setTimeout(() => {
        killedByTimeout = true;
        child.kill("SIGKILL");
      }, opts.timeoutMs);
      child.stdout.on("data", (chunk: Buffer) => {
        if (totalOut < maxOut) {
          outChunks.push(chunk);
          totalOut += chunk.length;
        }
      });
      child.stderr.on("data", (chunk: Buffer) => errChunks.push(chunk));
      child.on("error", (err) => {
        clearTimeout(timer);
        resolve({ exitCode: 1, stdout: "", stderr: err.message });
      });
      child.on("close", (code) => {
        clearTimeout(timer);
        const outBuf = Buffer.concat(outChunks);
        const errText = Buffer.concat(errChunks).toString("utf8");
        if (killedByTimeout) {
          resolve({
            exitCode: 124,
            stdout: outBuf.toString("utf8"),
            stderr:
              `${errText}\nCommand timed out after ${Math.round(opts.timeoutMs / 1000)}s`.trim(),
            stdoutBuffer: outBuf,
          });
          return;
        }
        resolve({
          exitCode: typeof code === "number" ? code : 1,
          stdout: outBuf.toString("utf8"),
          stderr: errText,
          stdoutBuffer: outBuf,
        });
      });
      // A rejected target may close before an upload finishes writing.
      child.stdin.on("error", () => {
        /* lack of a successful child result is handled above */
      });
      child.stdin.end(opts.input);
    });
  }
  try {
    const { stdout, stderr } = await execFileAsync(cmd, args, {
      cwd: opts.cwd,
      env: opts.env,
      timeout: opts.timeoutMs,
      maxBuffer: 12 * 1024 * 1024,
      windowsHide: true,
      ...(opts.signal ? { signal: opts.signal } : {}),
    });
    return { exitCode: 0, stdout, stderr };
  } catch (error) {
    const err = error as {
      code?: number | string;
      killed?: boolean;
      stdout?: string;
      stderr?: string;
      message?: string;
    };
    if (err.killed) {
      return {
        exitCode: 124,
        stdout: err.stdout ?? "",
        stderr:
          `${err.stderr ?? ""}\nCommand timed out after ${Math.round(opts.timeoutMs / 1000)}s`.trim(),
      };
    }
    const exitCode = typeof err.code === "number" ? err.code : 1;
    return {
      exitCode,
      stdout: err.stdout ?? "",
      stderr: err.stderr ?? err.message ?? `${cmd} command failed`,
    };
  }
}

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
  const out = truncateOutput(res.stdout);
  const err = truncateOutput(res.stderr);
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
    throw new Error(`生成项目拓扑失败（${input.cwd}）：${res.stderr.trim() || res.stdout.trim()}`);
  }
  return JSON.parse(res.stdout) as unknown;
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
    throw new Error(`生成调用链失败（${input.cwd}）：${res.stderr.trim() || res.stdout.trim()}`);
  }
  return JSON.parse(res.stdout) as unknown;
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
  const res = await runHostProcess(
    process.execPath,
    ["-e", SANDBOX_CODE_INSPECT_SCRIPT, "--", payload],
    {
      cwd: workdir,
      timeoutMs: Math.min(60, Math.max(15, options.timeoutSeconds)) * 1000,
      env: buildHostEnv(options.proxyUrl),
      signal,
    },
  );
  if (res.exitCode !== 0) {
    throw new Error(`代码符号分析失败（${input.cwd}）：${res.stderr.trim() || res.stdout.trim()}`);
  }
  return JSON.parse(res.stdout) as unknown;
}

export async function gitInsightsInHostWorkspace(
  input: {
    cwd: string;
    action: string;
    path?: string | undefined;
    ref?: string | undefined;
    since?: string | undefined;
    until?: string | undefined;
    limit: number;
    unshallow: boolean;
    includeEmail?: boolean | undefined;
  },
  options: HostWorkspaceOptions,
  signal?: AbortSignal,
) {
  const workdir = resolveSafeHostPath(options.workspaceDir, input.cwd);
  if (!fs.existsSync(workdir)) {
    throw new Error(`Git 历史分析失败：工作目录 ${input.cwd} 不存在`);
  }
  const payload = JSON.stringify({
    action: input.action,
    ...(input.path ? { path: input.path } : {}),
    ...(input.ref ? { ref: input.ref } : {}),
    ...(input.since ? { since: input.since } : {}),
    ...(input.until ? { until: input.until } : {}),
    limit: input.limit,
    unshallow: input.unshallow,
    ...(input.includeEmail ? { includeEmail: true } : {}),
  });
  const res = await runHostProcess(
    process.execPath,
    ["-e", SANDBOX_GIT_INSIGHTS_SCRIPT, "--", payload],
    {
      cwd: workdir,
      timeoutMs: Math.min(90, Math.max(20, options.timeoutSeconds)) * 1000,
      env: buildHostEnv(options.proxyUrl),
      signal,
    },
  );
  if (res.exitCode !== 0) {
    throw new Error(
      `Git 历史分析失败（请确认 ${input.cwd} 是有效的 git 仓库）：${res.stderr.trim() || res.stdout.trim()}`,
    );
  }
  return JSON.parse(res.stdout) as unknown;
}

function decodeHostTextFile(buf: Buffer): string {
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) {
    return buf.subarray(2).toString("utf16le");
  }
  if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) {
    const swapped = Buffer.allocUnsafe(buf.length - 2);
    for (let i = 2; i + 1 < buf.length; i += 2) {
      swapped[i - 2] = buf[i + 1]!;
      swapped[i - 1] = buf[i]!;
    }
    return swapped.toString("utf16le");
  }
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(buf).replace(/^\uFEFF/, "");
  } catch {
    try {
      return new TextDecoder("gb18030").decode(buf).replace(/^\uFEFF/, "");
    } catch {
      return buf.toString("utf8").replace(/^\uFEFF/, "");
    }
  }
}

export function readFileInHostWorkspace(
  input: { path: string; startLine?: number | undefined; endLine?: number | undefined },
  options: HostWorkspaceOptions,
) {
  const cleanPath = input.path.replace(/^\/+|\/+$/g, "");
  const target = resolveSafeHostPath(options.workspaceDir, cleanPath);
  const raw = decodeHostTextFile(fs.readFileSync(target));
  const lines = raw.split(/\r?\n/);
  const start = Math.max(1, input.startLine ?? 1);
  const end = Math.min(lines.length, input.endLine ?? lines.length);
  const sliced = lines
    .slice(start - 1, end)
    .map((line, i) => `${start + i}: ${line}`)
    .join("\n");
  const out = truncateOutput(sliced);
  return {
    path: cleanPath,
    totalLines: lines.length,
    startLine: start,
    endLine: end,
    content: out.value,
    truncated: out.truncated,
  };
}

export function writeBytesInHostWorkspace(
  cleanPath: string,
  bytes: Buffer,
  options: HostWorkspaceOptions,
): { path: string; bytes: number } {
  const target = resolveSafeHostPath(options.workspaceDir, cleanPath);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  // Re-verify after parent creation in case of race/symlink.
  const verified = resolveSafeHostPath(options.workspaceDir, cleanPath);
  fs.writeFileSync(verified, bytes);
  return { path: cleanPath, bytes: bytes.length };
}

export function readBytesInHostWorkspace(cleanPath: string, options: HostWorkspaceOptions): Buffer {
  const target = resolveSafeHostPath(options.workspaceDir, cleanPath);
  return fs.readFileSync(target);
}

export async function patchFileInHostWorkspace(
  input: {
    path: string;
    edits?: Array<{ target: string; replacement: string }> | undefined;
    unifiedDiff?: string | undefined;
  },
  options: HostWorkspaceOptions,
  signal?: AbortSignal,
) {
  const cleanPath = input.path.replace(/^\/+|\/+$/g, "");
  const target = resolveSafeHostPath(options.workspaceDir, cleanPath);

  if (input.unifiedDiff) {
    const patchBin = detectPatchBinary();
    if (patchBin) {
      const args = ["-p0", "--forward", "--batch"];
      const optionsForPatch = {
        cwd: resolveHostWorkspaceRoot(options.workspaceDir),
        timeoutMs: 20_000,
        env: buildHostEnv(options.proxyUrl),
        signal,
        input: Buffer.from(input.unifiedDiff, "utf8"),
      };
      const check = await runHostProcess(patchBin, [...args, "--dry-run", target], optionsForPatch);
      if (check.exitCode !== 0)
        throw new Error("补丁预检失败：" + (check.stderr || check.stdout).trim());
      const res = await runHostProcess(patchBin, [...args, target], optionsForPatch);
      if (res.exitCode !== 0) {
        throw new Error(
          `应用 unifiedDiff 补丁失败（${cleanPath}）：${res.stderr.trim() || res.stdout.trim()}`,
        );
      }
      return {
        patched: true,
        path: cleanPath,
        mode: "unifiedDiff" as const,
        output: truncateOutput(res.stdout.trim()).value,
      };
    }
    const res = await runHostProcess("git", ["apply", "--whitespace=nowarn", "-"], {
      cwd: resolveHostWorkspaceRoot(options.workspaceDir),
      timeoutMs: 20_000,
      env: buildHostEnv(options.proxyUrl),
      signal,
      input: Buffer.from(input.unifiedDiff, "utf8"),
    });
    if (res.exitCode !== 0) {
      throw new Error(
        `应用 unifiedDiff 补丁失败（${cleanPath}）：${res.stderr.trim() || res.stdout.trim()}`,
      );
    }
    return {
      patched: true,
      path: cleanPath,
      mode: "unifiedDiff" as const,
      output: truncateOutput(res.stdout.trim()).value,
    };
  }

  const edits = input.edits ?? [];
  let text = fs.readFileSync(target, "utf8");
  for (let i = 0; i < edits.length; i++) {
    if (!text.includes(edits[i]!.target)) {
      throw new Error(`修补文件失败（${cleanPath}）：Edit #${i + 1} target not found`);
    }
  }
  let replacements = 0;
  for (const edit of edits) {
    const parts = text.split(edit.target);
    replacements += parts.length - 1;
    text = parts.join(edit.replacement);
  }
  fs.writeFileSync(target, text, "utf8");
  return {
    patched: true as const,
    appliedEdits: edits.length,
    replacements,
    bytes: Buffer.byteLength(text, "utf8"),
    path: cleanPath,
    mode: "edits" as const,
  };
}

function scrubSecrets(text: string, ...secrets: string[]): string {
  let out = text;
  for (const secret of secrets) {
    if (secret) out = out.split(secret).join("[REDACTED]");
  }
  return out;
}

export async function gitPrepareInHostWorkspace(
  input: {
    cwd: string;
    cloneUrl: string | null;
    baseBranch: string | null;
    branch: string | null;
  },
  options: HostWorkspaceOptions,
  signal?: AbortSignal,
) {
  const root = resolveHostWorkspaceRoot(options.workspaceDir);
  const cleanCwd = input.cwd.replace(/^\/+|\/+$/g, "");
  const targetDir = resolveSafeHostPath(root, cleanCwd);
  const env = buildHostEnv(options.proxyUrl);
  const token = options.gitToken?.trim() || "";
  const authB64 = token ? Buffer.from(`x-access-token:${token}`, "utf8").toString("base64") : "";
  const timeoutMs = Math.max(90_000, options.timeoutSeconds * 1000);

  const runGit = async (args: string[], cwd: string, withAuth = false) => {
    const full =
      withAuth && authB64
        ? ["-c", `http.https://github.com/.extraheader=AUTHORIZATION: basic ${authB64}`, ...args]
        : args;
    const res = await runHostProcess("git", full, { cwd, timeoutMs, env, signal });
    if (res.exitCode !== 0) {
      const detail = scrubSecrets(res.stderr.trim() || res.stdout.trim(), token, authB64);
      throw new Error(detail || `git ${args[0]} failed (exit ${res.exitCode})`);
    }
    return res.stdout.trim();
  };

  const exists = fs.existsSync(path.join(targetDir, ".git"));
  let beforeSha: string | null = null;
  if (!exists) {
    if (!input.cloneUrl) {
      throw new Error("目标目录尚未初始化 Git 仓库，请提供 repo 参数（owner/repo）");
    }
    if (fs.existsSync(targetDir) && fs.readdirSync(targetDir).length > 0) {
      throw new Error(`目录 ${cleanCwd} 已存在且不是空目录或 Git 仓库，请更换 cwd 目录名`);
    }
    fs.mkdirSync(path.dirname(targetDir), { recursive: true });
    await runGit(["clone", input.cloneUrl, targetDir], root, true);
  } else {
    const dirty = await runGit(["status", "--porcelain"], targetDir);
    if (dirty) {
      throw new Error("工作区存在未提交改动，请先提交、清理或另选目录");
    }
    if (input.cloneUrl) {
      const existingRemote = (await runGit(["remote", "get-url", "origin"], targetDir))
        .replace(/\.git$/i, "")
        .toLowerCase();
      const expectedRemote = input.cloneUrl.replace(/\.git$/i, "").toLowerCase();
      if (existingRemote && existingRemote !== expectedRemote) {
        throw new Error(`目录 ${cleanCwd} 已绑定其他仓库（${existingRemote}），请更换 cwd 目录名`);
      }
    }
    try {
      beforeSha = await runGit(["rev-parse", "HEAD"], targetDir);
    } catch {
      beforeSha = null;
    }
    const isShallow = fs.existsSync(path.join(targetDir, ".git", "shallow"));
    await runGit(
      isShallow ? ["fetch", "origin", "--prune", "--unshallow"] : ["fetch", "origin", "--prune"],
      targetDir,
      true,
    );
  }

  let base = input.baseBranch;
  if (!base) {
    try {
      const ref = await runGit(["symbolic-ref", "--short", "refs/remotes/origin/HEAD"], targetDir);
      base = ref.replace(/^origin\//, "");
    } catch {
      base = "main";
    }
  }
  let startPoint = `origin/${base}`;
  try {
    await runGit(["rev-parse", "--verify", startPoint], targetDir);
  } catch {
    startPoint = base;
  }
  const targetBranch = input.branch || base;
  await runGit(["checkout", "-B", targetBranch, startPoint], targetDir);
  const headSha = await runGit(["rev-parse", "HEAD"], targetDir);
  const remoteUrl = await runGit(["remote", "get-url", "origin"], targetDir);
  const upToDate = Boolean(exists && beforeSha && beforeSha === headSha);
  let newCommits = 0;
  if (exists && beforeSha && beforeSha !== headSha) {
    try {
      newCommits =
        Number(await runGit(["rev-list", "--count", `${beforeSha}..${headSha}`], targetDir)) || 0;
    } catch {
      newCommits = 0;
    }
  }
  return {
    prepared: true as const,
    cloned: !exists,
    synced: exists,
    upToDate,
    newCommits,
    baseBranch: base,
    branch: targetBranch,
    headSha,
    remoteUrl,
  };
}

export async function gitPushInHostWorkspace(
  input: {
    cwd: string;
    baseBranch: string | null;
    commitMessage: string | null;
  },
  options: HostWorkspaceOptions,
  signal?: AbortSignal,
) {
  const cleanCwd = input.cwd.replace(/^\/+|\/+$/g, "");
  const targetDir = resolveSafeHostPath(options.workspaceDir, cleanCwd);
  const env = buildHostEnv(options.proxyUrl);
  const token = options.gitToken?.trim() || "";
  const authB64 = token ? Buffer.from(`x-access-token:${token}`, "utf8").toString("base64") : "";
  const timeoutMs = Math.max(90_000, options.timeoutSeconds * 1000);

  const runGit = async (args: string[], withAuth = false) => {
    const full =
      withAuth && authB64
        ? ["-c", `http.https://github.com/.extraheader=AUTHORIZATION: basic ${authB64}`, ...args]
        : args;
    const res = await runHostProcess("git", full, { cwd: targetDir, timeoutMs, env, signal });
    if (res.exitCode !== 0) {
      const detail = scrubSecrets(res.stderr.trim() || res.stdout.trim(), token, authB64);
      throw new Error(detail || `git ${args[0]} failed (exit ${res.exitCode})`);
    }
    return res.stdout.trim();
  };

  if (!fs.existsSync(path.join(targetDir, ".git"))) {
    throw new Error("目标目录不是 Git 仓库");
  }
  const branch = await runGit(["rev-parse", "--abbrev-ref", "HEAD"]);
  if (!branch || branch === "HEAD" || ["main", "master"].includes(branch.toLowerCase())) {
    throw new Error(`禁止直接推送 ${branch || "HEAD"}，请先切出特性分支（如 feat/... 或 fix/...）`);
  }
  const dirty = await runGit(["status", "--porcelain"]);
  let committed = false;
  if (dirty) {
    if (!input.commitMessage) {
      throw new Error("工作区存在未提交改动，请先 commit 或传入 commitMessage 参数");
    }
    await runGit(["add", "-A"]);
    await runGit([
      "-c",
      "user.name=Agent Platform",
      "-c",
      "user.email=agent-platform@local",
      "commit",
      "-m",
      input.commitMessage,
    ]);
    committed = true;
  }
  let base = input.baseBranch;
  if (!base) {
    try {
      const ref = await runGit(["symbolic-ref", "--short", "refs/remotes/origin/HEAD"]);
      base = ref.replace(/^origin\//, "");
    } catch {
      base = "main";
    }
  }
  if (branch.toLowerCase() === base.toLowerCase()) {
    throw new Error(`禁止直接向基准分支 ${base} 推送或开 PR`);
  }
  const ahead = Number(await runGit(["rev-list", "--count", `origin/${base}..HEAD`]));
  if (!Number.isFinite(ahead) || ahead <= 0) {
    throw new Error(`当前分支 ${branch} 相对 origin/${base} 没有新的提交，无法创建 PR`);
  }
  const remoteUrl = await runGit(["remote", "get-url", "origin"]);
  await runGit(["push", "-u", "origin", `HEAD:refs/heads/${branch}`], true);
  const commitSha = await runGit(["rev-parse", "HEAD"]);
  return {
    branch,
    baseBranch: base,
    commitSha,
    aheadCommits: ahead,
    committed,
    remoteUrl,
  };
}
