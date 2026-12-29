import { execFile, execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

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

export function truncateHostOutput(text: string): { value: string; truncated: boolean } {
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
      cachedWindowsGitRoot = path.dirname(path.dirname(first));
      return cachedWindowsGitRoot;
    }
  } catch {
    // ignore
  }
  cachedWindowsGitRoot = null;
  return null;
}

export function detectHostShell(): { cmd: string; args: (command: string) => string[] } {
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

export function detectPatchBinary(): string | null {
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
