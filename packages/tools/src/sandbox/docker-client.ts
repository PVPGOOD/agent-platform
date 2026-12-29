import { execFile, spawn } from "node:child_process";
import { basename } from "node:path";
import { promisify } from "node:util";
import type { z } from "zod";
import {
  runHostProcess,
  resolveHostWorkspaceRoot,
  callGraphInHostWorkspace,
  checkHostWorkspaceHealth,
  codeInspectInHostWorkspace,
  execInHostWorkspace,
  gitInsightsInHostWorkspace,
  gitPrepareInHostWorkspace,
  gitPushInHostWorkspace,
  grepInHostWorkspace,
  patchFileInHostWorkspace,
  readBytesInHostWorkspace,
  readFileInHostWorkspace,
  readFilesInHostWorkspace,
  repoTopologyInHostWorkspace,
  statusInHostWorkspace,
  writeBytesInHostWorkspace,
  type HostWorkspaceOptions,
} from "./host-workspace.js";
import { archiveScript } from "./archive.js";
import { browseScript } from "./browse.js";
import { SANDBOX_CALLGRAPH_SCRIPT } from "./callgraph.js";
import { renderDiagramPngBuffer } from "./render-diagram.js";
import { SANDBOX_CODE_INSPECT_SCRIPT } from "./code-inspect.js";
import { SANDBOX_GIT_INSIGHTS_SCRIPT } from "./git-insights.js";
import { SANDBOX_TOPOLOGY_SCRIPT } from "./topology.js";
import {
  sandboxCallGraphInput,
  sandboxRenderDiagramInput,
  sandboxCodeInspectInput,
  sandboxExtractArchiveInput,
  sandboxExecInput,
  sandboxExportFileInput,
  sandboxGitInsightsInput,
  sandboxGitPrInput,
  sandboxGitPrepareInput,
  sandboxGrepInput,
  sandboxHostExecInput,
  sandboxImportFileInput,
  sandboxPatchFileInput,
  sandboxReadFileInput,
  sandboxReadFilesInput,
  sandboxRepoTopologyInput,
  sandboxWriteFileInput,
} from "./schemas.js";

const execFileAsync = promisify(execFile);

export interface SandboxMediaBridge {
  baseUrl: string;
  token: string;
  publicBasePath?: string;
  uploadMedia?: (input: {
    bytes: Buffer;
    fileName: string;
    mimeType: string;
    kind: "file" | "image" | "audio" | "video";
  }) => Promise<{
    mediaId: string;
    url?: string;
    fileName?: string;
    mimeType?: string;
    size?: number;
    kind?: string;
  }>;
  sendMedia?: (
    conversationKey: string,
    media: {
      mediaId: string;
      url?: string;
      fileName: string;
      mimeType: string;
      size: number;
      kind: "file" | "image" | "audio" | "video";
    },
  ) => Promise<{ sent: boolean; messageId?: string; error?: string }>;
}

export interface SandboxGitBridge {
  token?: string | undefined;
  createPullRequest?: (
    input: {
      owner: string;
      repo: string;
      title: string;
      body: string;
      head: string;
      base: string;
      draft?: boolean | undefined;
    },
    signal?: AbortSignal,
  ) => Promise<{
    number: number;
    title: string;
    htmlUrl: string;
    draft: boolean;
    state: string;
  }>;
}

export type SandboxRuntimeMode = "host" | "docker";

export interface SandboxOptions {
  mode?: SandboxRuntimeMode | undefined;
  workspaceDir?: string | undefined;
  image: string;
  containerName: string;
  volumeName: string;
  cpus: string;
  memoryMb: number;
  proxyUrl?: string;
  timeoutSeconds: number;
  media?: SandboxMediaBridge;
  git?: SandboxGitBridge;
}

export interface DockerRunResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  stdoutBuffer?: Buffer;
}

export type DockerRunner = (
  args: string[],
  timeoutMs: number,
  signal?: AbortSignal,
  input?: Buffer,
) => Promise<DockerRunResult>;

const maxMediaBytes = 100 * 1024 * 1024;

async function defaultDockerRunner(
  args: string[],
  timeoutMs: number,
  signal?: AbortSignal,
  input?: Buffer,
): Promise<DockerRunResult> {
  if (input !== undefined || args.includes("cat")) {
    return new Promise<DockerRunResult>((resolve) => {
      const child = spawn("docker", args, {
        windowsHide: true,
        ...(signal ? { signal } : {}),
      });
      const outChunks: Buffer[] = [];
      const errChunks: Buffer[] = [];
      let totalOut = 0;
      const maxOut = maxMediaBytes + 1;
      let killedByTimeout = false;
      const timer = setTimeout(() => {
        killedByTimeout = true;
        child.kill("SIGKILL");
      }, timeoutMs);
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
            stderr: `${errText}\nCommand timed out after ${Math.round(timeoutMs / 1000)}s`.trim(),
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
      if (input !== undefined) {
        child.stdin.on("error", (err) => {
          clearTimeout(timer);
          child.kill();
          resolve({ exitCode: 1, stdout: "", stderr: err.message });
        });
        child.stdin.end(input);
      } else {
        child.stdin.end();
      }
    });
  }
  try {
    const { stdout, stderr } = await execFileAsync("docker", args, {
      timeout: timeoutMs,
      maxBuffer: 2 * 1024 * 1024,
      windowsHide: true,
      ...(signal ? { signal } : {}),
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
          `${err.stderr ?? ""}\nCommand timed out after ${Math.round(timeoutMs / 1000)}s`.trim(),
      };
    }
    const exitCode = typeof err.code === "number" ? err.code : 1;
    return {
      exitCode,
      stdout: err.stdout ?? "",
      stderr: err.stderr ?? err.message ?? "docker command failed",
    };
  }
}

const MAX_OUTPUT_CHARS = 16_000;

function truncateOutput(text: string): { value: string; truncated: boolean } {
  if (text.length <= MAX_OUTPUT_CHARS) return { value: text, truncated: false };
  return {
    value: `${text.slice(0, MAX_OUTPUT_CHARS)}\n...(truncated, total ${text.length} chars)`,
    truncated: true,
  };
}

export interface SandboxHealth {
  mode: SandboxRuntimeMode;
  ready: boolean;
  dockerReady: boolean;
  imagePresent: boolean;
  containerRunning: boolean;
  workspaceDir?: string | undefined;
  gitVersion?: string | undefined;
  summary: string;
}

export class DockerSandboxClient {
  constructor(private readonly runDocker: DockerRunner = defaultDockerRunner) {}

  private isHostMode(options: SandboxOptions): boolean {
    return options.mode === "host";
  }

  private hostOptions(options: SandboxOptions): HostWorkspaceOptions {
    const workspaceDir = options.workspaceDir?.trim();
    if (!workspaceDir) {
      throw new Error("宿主机工作目录未配置，请在「工具与 MCP → 工作区与沙箱」填写宿主机工作目录");
    }
    return {
      workspaceDir,
      proxyUrl: options.proxyUrl,
      timeoutSeconds: options.timeoutSeconds,
      gitToken: options.git?.token,
    };
  }

  async checkHealth(options: SandboxOptions, signal?: AbortSignal): Promise<SandboxHealth> {
    if (this.isHostMode(options)) {
      return checkHostWorkspaceHealth(this.hostOptions(options), signal);
    }
    const info = await this.runDocker(
      ["version", "--format", "{{.Server.Version}}"],
      8_000,
      signal,
    );
    if (info.exitCode !== 0) {
      return {
        mode: "docker",
        ready: false,
        dockerReady: false,
        imagePresent: false,
        containerRunning: false,
        summary: "Docker 未就绪，请先启动 Docker Desktop / Docker Engine",
      };
    }

    const img = await this.runDocker(["image", "inspect", options.image], 8_000, signal);
    const imagePresent = img.exitCode === 0;
    if (!imagePresent) {
      return {
        mode: "docker",
        ready: false,
        dockerReady: true,
        imagePresent: false,
        containerRunning: false,
        summary: `镜像 ${options.image} 未构建（运行 docker build -f docker/agent-sandbox.Dockerfile -t ${options.image} .）`,
      };
    }

    const inspect = await this.runDocker(
      ["inspect", "-f", "{{.State.Running}}", options.containerName],
      8_000,
      signal,
    );
    const running = inspect.exitCode === 0 && inspect.stdout.trim() === "true";
    return {
      mode: "docker",
      ready: true,
      dockerReady: true,
      imagePresent: true,
      containerRunning: running,
      summary: running
        ? `沙箱运行中（${options.image} · ${options.cpus}C / ${options.memoryMb}MB）`
        : `镜像已就绪（${options.image} · ${options.cpus}C / ${options.memoryMb}MB，首次调用自动启动）`,
    };
  }

  async ensureRunning(options: SandboxOptions, signal?: AbortSignal): Promise<void> {
    const inspect = await this.runDocker(
      ["inspect", "-f", "{{.State.Running}}", options.containerName],
      10_000,
      signal,
    );
    if (inspect.exitCode === 0) {
      if (inspect.stdout.trim() === "true") return;
      const started = await this.runDocker(["start", options.containerName], 15_000, signal);
      if (started.exitCode !== 0) {
        throw new Error(`启动沙箱容器失败：${started.stderr.trim()}`);
      }
      return;
    }

    const cpus = /^\d+(?:\.\d+)?$/.test(options.cpus.trim()) ? options.cpus.trim() : "1";
    const mem = `${Math.min(4096, Math.max(256, Math.round(options.memoryMb)))}m`;
    const runArgs = [
      "run",
      "-d",
      "--name",
      options.containerName,
      `--cpus=${cpus}`,
      `--memory=${mem}`,
      `--memory-swap=${mem}`,
      "--pids-limit=128",
      "--cap-drop=ALL",
      "--security-opt=no-new-privileges",
      "--user=1000:1000",
      "--add-host=host.docker.internal:host-gateway",
      "-v",
      `${options.volumeName}:/workspace`,
      "-w",
      "/workspace",
    ];
    if (options.proxyUrl?.trim()) {
      const proxy = options.proxyUrl.trim();
      runArgs.push(
        "-e",
        `HTTP_PROXY=${proxy}`,
        "-e",
        `HTTPS_PROXY=${proxy}`,
        "-e",
        `http_proxy=${proxy}`,
        "-e",
        `https_proxy=${proxy}`,
        "-e",
        "NO_PROXY=localhost,127.0.0.1",
      );
    }
    runArgs.push(options.image, "sleep", "infinity");

    const created = await this.runDocker(runArgs, 20_000, signal);
    if (created.exitCode !== 0) {
      // Two concurrent first reads can both see a missing container.
      if (/already in use/i.test(created.stderr)) {
        const existing = await this.runDocker(
          ["inspect", "-f", "{{.State.Running}}", options.containerName],
          10000,
          signal,
        );
        if (existing.exitCode === 0 && existing.stdout.trim() === "true") return;
      }
      throw new Error(
        `创建沙箱容器失败（请确认镜像 ${options.image} 已构建）：${created.stderr.trim()}`,
      );
    }
  }

  async extractArchive(
    rawInput: z.input<typeof sandboxExtractArchiveInput>,
    options: SandboxOptions,
    signal?: AbortSignal,
  ) {
    const { path } = sandboxExtractArchiveInput.parse(rawInput);
    signal?.throwIfAborted();
    const args = ["-e", archiveScript, "--", path];
    let result: DockerRunResult;
    if (this.isHostMode(options)) {
      result = await runHostProcess(process.execPath, args, {
        cwd: resolveHostWorkspaceRoot(this.hostOptions(options).workspaceDir),
        env:
          process.platform === "win32"
            ? { SystemRoot: process.env.SystemRoot }
            : { LANG: "C.UTF-8" },
        timeoutMs: 40000,
        signal,
      });
    } else {
      await this.ensureRunning(options, signal);
      // Use the configured image even if an older, interactive sandbox still owns the volume.
      result = await this.runDocker(
        [
          "run",
          "--rm",
          "--network=none",
          "--cap-drop=ALL",
          "--security-opt=no-new-privileges",
          "--user=1000:1000",
          "--pids-limit=32",
          "--cpus=" + options.cpus,
          "--memory=" + Math.min(1024, Math.max(256, options.memoryMb)) + "m",
          "-v",
          options.volumeName + ":/workspace",
          "-w",
          "/workspace",
          options.image,
          "node",
          ...args,
        ],
        40000,
        signal,
      );
    }
    signal?.throwIfAborted();
    if (result.exitCode !== 0)
      throw new Error(
        "解压失败：" + (result.stderr.trim().slice(0, 240) || "请检查文件与解压工具"),
      );
    return JSON.parse(result.stdout) as {
      directory: string;
      files: number;
      entries: string[];
      bytes: number;
      truncated: boolean;
      untrusted: true;
    };
  }

  async browse(
    action: "list" | "preview" | "upload" | "delete",
    path: string,
    offset: number,
    options: SandboxOptions,
    signal?: AbortSignal,
    input: Buffer = Buffer.alloc(0),
  ) {
    const args = ["-e", browseScript, "--", action, path, String(offset)];
    const host = this.isHostMode(options);
    if (!host) await this.ensureRunning(options, signal);
    const result = host
      ? await runHostProcess(process.execPath, args, {
          cwd: resolveHostWorkspaceRoot(this.hostOptions(options).workspaceDir),
          timeoutMs: 10000,
          signal,
          env: {},
          input,
        })
      : await this.runDocker(
          ["exec", "-i", "-w", "/workspace", options.containerName, "node", ...args],
          10000,
          signal,
          input,
        );
    if (result.exitCode !== 0) throw new Error("无法读取工作区路径");
    return JSON.parse(result.stdout) as Record<string, unknown>;
  }

  async exec(
    rawInput: z.infer<typeof sandboxExecInput>,
    options: SandboxOptions,
    signal?: AbortSignal,
  ) {
    const input = sandboxExecInput.parse(rawInput);
    if (this.isHostMode(options)) {
      throw new Error(
        "当前工作区运行在宿主机模式，容器沙箱未启用；sandbox_exec 仅用于 Alpine Docker 容器内执行，不会降级到宿主机。如需在宿主机工作目录执行命令请由 owner 调用 sandbox_host_exec；仓库拉取、近期 diff 与提交时间分析请使用 sandbox_git_prepare / sandbox_git_insights / sandbox_read_file。",
      );
    }
    await this.ensureRunning(options, signal);

    const workdir = input.cwd ? `/workspace/${input.cwd.replace(/^\/+|\/+$/g, "")}` : "/workspace";
    const timeoutMs =
      Math.min(120, Math.max(5, input.timeoutSeconds ?? options.timeoutSeconds)) * 1000;
    const res = await this.runDocker(
      [
        "exec",
        "-w",
        workdir,
        options.containerName,
        "timeout",
        "-k",
        "1",
        String(timeoutMs / 1000),
        "/bin/bash",
        "-lc",
        input.command,
      ],
      timeoutMs + 2000,
      signal,
    );
    const out = truncateOutput(res.stdout);
    const err = truncateOutput(res.stderr);
    return {
      exitCode: res.exitCode,
      runtime: "docker" as const,
      workdir,
      stdout: out.value,
      stderr: err.value,
      truncated: out.truncated || err.truncated,
    };
  }

  async hostExec(
    rawInput: z.infer<typeof sandboxHostExecInput>,
    options: SandboxOptions,
    signal?: AbortSignal,
  ) {
    const input = sandboxHostExecInput.parse(rawInput);
    return execInHostWorkspace(input, this.hostOptions(options), signal);
  }

  async status(options: SandboxOptions, signal?: AbortSignal) {
    if (this.isHostMode(options)) {
      return statusInHostWorkspace(this.hostOptions(options), signal);
    }
    const health = await this.checkHealth(options, signal);
    if (!health.dockerReady || !health.imagePresent) {
      return { ...health, workspaceEntries: [] as string[] };
    }
    if (!health.containerRunning) {
      await this.ensureRunning(options, signal);
    }
    const inspectCmd = [
      'for tool in bash curl wget patch jq rg git node python3 unzip tar gzip bsdtar 7z 7zz unrar; do command -v "$tool" >/dev/null && printf "TOOL\\t%s\\n" "$tool"; done;',
      "for d in /workspace/* /workspace/.[!.]* /workspace/..?*; do",
      '  [ -e "$d" ] || [ -L "$d" ] || continue;',
      '  name=$(basename "$d");',
      '  if [ -d "$d/.git" ]; then',
      '    url=$(git -C "$d" config --get remote.origin.url 2>/dev/null || echo "");',
      '    br=$(git -C "$d" rev-parse --abbrev-ref HEAD 2>/dev/null || echo "");',
      '    head=$(git -C "$d" log -1 --format="%h %cs %s" 2>/dev/null || echo "");',
      '    printf "REPO\t%s\t%s\t%s\t%s\n" "$name" "$url" "$br" "$head";',
      "  else",
      '    printf "ENTRY\t%s\n" "$name";',
      "  fi;",
      "done",
    ].join(" ");
    const ls = await this.runDocker(
      ["exec", "-w", "/workspace", options.containerName, "/bin/bash", "-lc", inspectCmd],
      10_000,
      signal,
    );
    if (ls.exitCode !== 0) {
      return {
        ...health,
        ready: false,
        containerRunning: true,
        summary: "容器已启动，但无法读取 /workspace 清单",
        workspaceEntries: [] as string[],
      };
    }
    const cachedRepos: Array<{
      dir: string;
      remoteUrl?: string;
      branch?: string;
      latestCommit?: string;
    }> = [];
    const commands: string[] = [];
    const workspaceEntries: string[] = [];
    for (const rawLine of ls.stdout.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line) continue;
      const parts = line.split("\t");
      if (parts[0] === "TOOL" && parts[1]) {
        commands.push(parts[1]);
        continue;
      }
      if (parts[0] === "REPO" && parts[1]) {
        cachedRepos.push({
          dir: parts[1],
          ...(parts[2] ? { remoteUrl: parts[2] } : {}),
          ...(parts[3] ? { branch: parts[3] } : {}),
          ...(parts[4] ? { latestCommit: parts[4] } : {}),
        });
        workspaceEntries.push(
          `${parts[1]} (${parts[2] || "git"} · ${parts[3] || "HEAD"} · ${parts[4] || ""})`.trim(),
        );
      } else if (parts[0] === "ENTRY" && parts[1]) {
        workspaceEntries.push(parts[1]);
      } else {
        workspaceEntries.push(line);
      }
    }
    return {
      mode: "docker" as const,
      ready: true,
      dockerReady: true,
      imagePresent: true,
      containerRunning: true,
      summary: health.summary,
      cachedRepos,
      commands,
      workspaceEntries: workspaceEntries.slice(0, 60),
    };
  }

  async repoTopology(
    rawInput: z.infer<typeof sandboxRepoTopologyInput>,
    options: SandboxOptions,
    signal?: AbortSignal,
  ) {
    const input = sandboxRepoTopologyInput.parse(rawInput);
    if (this.isHostMode(options)) {
      return repoTopologyInHostWorkspace(input, this.hostOptions(options), signal);
    }
    await this.ensureRunning(options, signal);

    const cleanCwd = input.cwd.replace(/^\/+|\/+$/g, "");
    const workdir = `/workspace/${cleanCwd}`;
    const res = await this.runDocker(
      [
        "exec",
        "-w",
        workdir,
        options.containerName,
        "node",
        "-e",
        SANDBOX_TOPOLOGY_SCRIPT,
        "--",
        String(input.maxDepth),
        String(input.maxEntries),
        String(input.includeMermaid),
      ],
      Math.min(60, Math.max(10, options.timeoutSeconds)) * 1000,
      signal,
    );
    if (res.exitCode !== 0) {
      throw new Error(
        `生成项目拓扑失败（请确认 /workspace/${cleanCwd} 已存在）：${res.stderr.trim() || res.stdout.trim()}`,
      );
    }
    return JSON.parse(res.stdout) as unknown;
  }

  async callGraph(
    rawInput: z.infer<typeof sandboxCallGraphInput>,
    options: SandboxOptions,
    signal?: AbortSignal,
  ) {
    const input = sandboxCallGraphInput.parse(rawInput);
    if (this.isHostMode(options)) {
      return callGraphInHostWorkspace(input, this.hostOptions(options), signal);
    }
    await this.ensureRunning(options, signal);

    const cleanCwd = input.cwd.replace(/^\/+|\/+$/g, "");
    const workdir = `/workspace/${cleanCwd}`;
    const res = await this.runDocker(
      [
        "exec",
        "-w",
        workdir,
        options.containerName,
        "node",
        "-e",
        SANDBOX_CALLGRAPH_SCRIPT,
        "--",
        JSON.stringify(input),
      ],
      Math.min(60, Math.max(10, options.timeoutSeconds)) * 1000,
      signal,
    );
    if (res.exitCode !== 0) {
      throw new Error(
        `生成调用链失败（请确认 /workspace/${cleanCwd} 已存在）：${res.stderr.trim() || res.stdout.trim()}`,
      );
    }
    return JSON.parse(res.stdout) as unknown;
  }

  async renderDiagram(
    rawInput: z.infer<typeof sandboxRenderDiagramInput>,
    options: SandboxOptions,
    signal?: AbortSignal,
  ) {
    const input = sandboxRenderDiagramInput.parse(rawInput);
    const outPath = input.outputPath.replace(/^\/+|\/+$/g, "");
    const { buffer, meta } = await renderDiagramPngBuffer({
      title: input.title,
      ...(input.subtitle ? { subtitle: input.subtitle } : {}),
      direction: input.direction,
      theme: input.theme,
      layout: input.layout,
      ...(input.groups ? { groups: input.groups } : {}),
      nodes: input.nodes,
      edges: input.edges,
    });
    if (this.isHostMode(options)) {
      await writeBytesInHostWorkspace(outPath, buffer, this.hostOptions(options));
    } else {
      await this.ensureRunning(options, signal);
      await this.writeBytes(outPath, buffer, options, signal);
    }
    return {
      path: outPath,
      ...meta,
    };
  }

  async codeInspect(
    rawInput: z.infer<typeof sandboxCodeInspectInput>,
    options: SandboxOptions,
    signal?: AbortSignal,
  ) {
    const input = sandboxCodeInspectInput.parse(rawInput);
    if (this.isHostMode(options)) {
      return codeInspectInHostWorkspace(input, this.hostOptions(options), signal);
    }
    await this.ensureRunning(options, signal);

    const cleanCwd = input.cwd.replace(/^\/+|\/+$/g, "");
    const workdir = `/workspace/${cleanCwd}`;
    const payload = JSON.stringify({
      action: input.action,
      ...(input.path ? { path: input.path } : {}),
      ...(input.query ? { query: input.query } : {}),
      kind: input.kind,
      language: input.language,
      limit: input.limit,
    });
    const res = await this.runDocker(
      [
        "exec",
        "-w",
        workdir,
        options.containerName,
        "node",
        "-e",
        SANDBOX_CODE_INSPECT_SCRIPT,
        "--",
        payload,
      ],
      Math.min(60, Math.max(15, options.timeoutSeconds)) * 1000,
      signal,
    );
    if (res.exitCode !== 0) {
      throw new Error(
        `代码符号分析失败（请确认 /workspace/${cleanCwd} 已存在且镜像已更新）：${res.stderr.trim() || res.stdout.trim()}`,
      );
    }
    return JSON.parse(res.stdout) as unknown;
  }

  async gitInsights(
    rawInput: z.infer<typeof sandboxGitInsightsInput>,
    options: SandboxOptions,
    signal?: AbortSignal,
  ) {
    const input = sandboxGitInsightsInput.parse(rawInput);
    if (this.isHostMode(options)) {
      return gitInsightsInHostWorkspace(input, this.hostOptions(options), signal);
    }
    await this.ensureRunning(options, signal);

    const cleanCwd = input.cwd.replace(/^\/+|\/+$/g, "");
    const workdir = `/workspace/${cleanCwd}`;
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
    const res = await this.runDocker(
      [
        "exec",
        "-w",
        workdir,
        options.containerName,
        "node",
        "-e",
        SANDBOX_GIT_INSIGHTS_SCRIPT,
        "--",
        payload,
      ],
      Math.min(90, Math.max(20, options.timeoutSeconds)) * 1000,
      signal,
    );
    if (res.exitCode !== 0) {
      throw new Error(
        `Git 历史分析失败（请确认 /workspace/${cleanCwd} 是有效的 git 仓库）：${res.stderr.trim() || res.stdout.trim()}`,
      );
    }
    return JSON.parse(res.stdout) as unknown;
  }

  async readFile(
    rawInput: z.infer<typeof sandboxReadFileInput>,
    options: SandboxOptions,
    signal?: AbortSignal,
  ) {
    const input = sandboxReadFileInput.parse(rawInput);
    if (this.isHostMode(options)) {
      return readFileInHostWorkspace(input, this.hostOptions(options));
    }
    await this.ensureRunning(options, signal);
    const cleanPath = input.path.replace(/^\/+|\/+$/g, "");
    const target = `/workspace/${cleanPath}`;
    const script = [
      'const fs=require("node:fs");',
      "const [target, sRaw, eRaw] = process.argv.slice(1);",
      'const raw = fs.readFileSync(target, "utf8");',
      "const lines = raw.split(/\\r?\\n/);",
      "const start = Math.max(1, Number(sRaw) || 1);",
      "const end = Math.min(lines.length, Number(eRaw) || lines.length);",
      "const sliced = lines.slice(start - 1, end).map((line, i) => `${start + i}: ${line}`).join('\\n');",
      "console.log(JSON.stringify({ path: target, totalLines: lines.length, startLine: start, endLine: end, content: sliced }));",
    ].join(" ");
    const res = await this.runDocker(
      [
        "exec",
        "-w",
        "/workspace",
        options.containerName,
        "node",
        "-e",
        script,
        "--",
        target,
        String(input.startLine ?? ""),
        String(input.endLine ?? ""),
      ],
      15_000,
      signal,
    );
    if (res.exitCode !== 0) {
      throw new Error(
        `读取沙箱文件失败（${cleanPath}）：${res.stderr.trim() || res.stdout.trim()}`,
      );
    }
    const parsed = JSON.parse(res.stdout) as {
      path: string;
      totalLines: number;
      startLine: number;
      endLine: number;
      content: string;
    };
    const out = truncateOutput(parsed.content);
    return {
      path: cleanPath,
      totalLines: parsed.totalLines,
      startLine: parsed.startLine,
      endLine: parsed.endLine,
      content: out.value,
      truncated: out.truncated,
    };
  }

  async writeBytes(
    cleanPath: string,
    bytes: Buffer,
    options: SandboxOptions,
    signal?: AbortSignal,
  ): Promise<{ path: string; bytes: number }> {
    if (this.isHostMode(options)) {
      return writeBytesInHostWorkspace(cleanPath, bytes, this.hostOptions(options));
    }
    await this.ensureRunning(options, signal);
    const target = `/workspace/${cleanPath}`;
    const script = [
      'const fs=require("node:fs"), path=require("node:path");',
      "const target = process.argv[1];",
      "fs.mkdirSync(path.dirname(target), { recursive: true });",
      "const chunks = [];",
      'process.stdin.on("data", (c) => chunks.push(c));',
      'process.stdin.on("end", () => { const buf = Buffer.concat(chunks); fs.writeFileSync(target, buf); console.log(JSON.stringify({ path: target, bytes: buf.length })); });',
    ].join(" ");
    const res = await this.runDocker(
      ["exec", "-i", "-w", "/workspace", options.containerName, "node", "-e", script, "--", target],
      90_000,
      signal,
      bytes,
    );
    if (res.exitCode !== 0) {
      throw new Error(
        `写入沙箱文件失败（${cleanPath}）：${res.stderr.trim() || res.stdout.trim()}`,
      );
    }
    return { path: cleanPath, bytes: bytes.length };
  }

  async writeFile(
    rawInput: z.infer<typeof sandboxWriteFileInput>,
    options: SandboxOptions,
    signal?: AbortSignal,
  ) {
    const input = sandboxWriteFileInput.parse(rawInput);
    const cleanPath = input.path.replace(/^\/+|\/+$/g, "");
    const written = await this.writeBytes(
      cleanPath,
      Buffer.from(input.content, "utf8"),
      options,
      signal,
    );
    return { written: true, ...written };
  }

  async patchFile(
    rawInput: z.infer<typeof sandboxPatchFileInput>,
    options: SandboxOptions,
    signal?: AbortSignal,
  ) {
    const input = sandboxPatchFileInput.parse(rawInput);
    if (this.isHostMode(options)) {
      return patchFileInHostWorkspace(input, this.hostOptions(options), signal);
    }
    await this.ensureRunning(options, signal);
    const cleanPath = input.path.replace(/^\/+|\/+$/g, "");
    const target = `/workspace/${cleanPath}`;

    if (input.unifiedDiff) {
      const args = [
        "exec",
        "-i",
        "-w",
        "/workspace",
        options.containerName,
        "patch",
        "-p0",
        "--forward",
        "--batch",
      ];
      const bytes = Buffer.from(input.unifiedDiff, "utf8");
      const check = await this.runDocker([...args, "--dry-run", target], 20000, signal, bytes);
      if (check.exitCode !== 0)
        throw new Error(
          "补丁预检失败，请核对文件内容及镜像中的 patch 命令：" +
            (check.stderr || check.stdout).trim(),
        );
      const res = await this.runDocker([...args, target], 20000, signal, bytes);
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

    const script = [
      'const fs=require("node:fs");',
      "const target = process.argv[1];",
      "const chunks = [];",
      'process.stdin.on("data", (c) => chunks.push(c));',
      'process.stdin.on("end", () => {',
      '  const edits = JSON.parse(Buffer.concat(chunks).toString("utf8"));',
      '  let text = fs.readFileSync(target, "utf8");',
      "  for (let i = 0; i < edits.length; i++) {",
      "    if (!text.includes(edits[i].target)) {",
      "      console.error(`Edit #${i + 1} target not found`);",
      "      process.exit(2);",
      "    }",
      "  }",
      "  let replacements = 0;",
      "  for (const edit of edits) {",
      "    const parts = text.split(edit.target);",
      "    replacements += parts.length - 1;",
      "    text = parts.join(edit.replacement);",
      "  }",
      '  fs.writeFileSync(target, text, "utf8");',
      "  console.log(JSON.stringify({ patched: true, appliedEdits: edits.length, replacements, bytes: Buffer.byteLength(text, 'utf8') }));",
      "});",
    ].join(" ");
    const res = await this.runDocker(
      ["exec", "-i", "-w", "/workspace", options.containerName, "node", "-e", script, "--", target],
      20_000,
      signal,
      Buffer.from(JSON.stringify(input.edits), "utf8"),
    );
    if (res.exitCode !== 0) {
      throw new Error(
        `修补沙箱文件失败（${cleanPath}）：${res.stderr.trim() || res.stdout.trim()}`,
      );
    }
    const parsed = JSON.parse(res.stdout) as {
      patched: true;
      appliedEdits: number;
      replacements: number;
      bytes: number;
    };
    return { ...parsed, path: cleanPath, mode: "edits" as const };
  }

  async importFile(
    rawInput: z.infer<typeof sandboxImportFileInput>,
    options: SandboxOptions,
    signal?: AbortSignal,
    request: typeof fetch = fetch,
  ) {
    const input = sandboxImportFileInput.parse(rawInput);
    if (!options.media) {
      throw new Error("当前未配置连接器媒体上传下载通道");
    }
    const match = /([a-f0-9]{16,40})\/?$/i.exec(input.mediaId);
    if (!match?.[1]) {
      throw new Error("无效的 mediaId（需为 16–40 位十六进制 ID 或 /media/<id> 链接）");
    }
    const mediaId = match[1].toLowerCase();
    const url = `${options.media.baseUrl.replace(/\/+$/, "")}/media/${mediaId}`;
    const response = await request(url, {
      headers: { Authorization: `Bearer ${options.media.token}` },
      ...(signal ? { signal } : {}),
    });
    if (!response.ok) {
      throw new Error(`从连接器下载文件失败（HTTP ${response.status}）`);
    }
    const bytes = Buffer.from(await response.arrayBuffer());
    if (bytes.length > maxMediaBytes) {
      throw new Error("文件超过 100MB 导入上限");
    }
    const cleanPath = input.targetPath.replace(/^\/+|\/+$/g, "");
    const written = await this.writeBytes(cleanPath, bytes, options, signal);
    return {
      imported: true,
      mediaId,
      path: written.path,
      size: written.bytes,
      mimeType: response.headers.get("content-type") ?? "application/octet-stream",
    };
  }

  async exportFile(
    rawInput: z.input<typeof sandboxExportFileInput>,
    options: SandboxOptions,
    signal?: AbortSignal,
    request: typeof fetch = fetch,
    conversationKey?: string,
  ) {
    const input = sandboxExportFileInput.parse(rawInput);
    if (!options.media) {
      throw new Error("当前未配置连接器媒体上传下载通道");
    }
    const cleanPath = input.path.replace(/^\/+|\/+$/g, "");
    let bytes: Buffer;
    if (this.isHostMode(options)) {
      bytes = readBytesInHostWorkspace(cleanPath, this.hostOptions(options));
    } else {
      await this.ensureRunning(options, signal);
      const target = `/workspace/${cleanPath}`;
      const res = await this.runDocker(
        ["exec", "-w", "/workspace", options.containerName, "cat", target],
        20_000,
        signal,
      );
      if (res.exitCode !== 0) {
        throw new Error(
          `读取待上传文件失败（${cleanPath}）：${res.stderr.trim() || res.stdout.trim()}`,
        );
      }
      bytes = res.stdoutBuffer ?? Buffer.from(res.stdout, "utf8");
    }
    if (bytes.length > maxMediaBytes) {
      throw new Error("文件超过 100MB 上传上限");
    }
    const fileName = input.fileName ?? (basename(cleanPath) || "output.bin");
    const mimeType = input.mimeType ?? guessMimeFromFileName(fileName);
    let uploaded: {
      mediaId: string;
      url?: string;
      fileName?: string;
      mimeType?: string;
      size?: number;
      kind?: string;
    };
    if (options.media.uploadMedia) {
      uploaded = await options.media.uploadMedia({
        bytes,
        fileName,
        mimeType,
        kind: input.kind,
      });
    } else {
      const uploadUrl = `${options.media.baseUrl.replace(/\/+$/, "")}/media`;
      const response = await request(uploadUrl, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${options.media.token}`,
          "Content-Type": mimeType,
          "X-File-Name": encodeURIComponent(fileName),
          "X-Media-Kind": input.kind,
        },
        body: new Uint8Array(bytes),
        ...(signal ? { signal } : {}),
      });
      if (!response.ok) {
        throw new Error(`上传文件到连接器失败（HTTP ${response.status}）`);
      }
      uploaded = (await response.json()) as typeof uploaded;
    }
    const publicBase = (options.media.publicBasePath ?? "/api/v1/media/").replace(/\/+$/, "");
    const resolvedFileName = uploaded.fileName ?? fileName;
    const resolvedMimeType = uploaded.mimeType ?? mimeType;
    const resolvedSize = uploaded.size ?? bytes.length;
    const resolvedKind = (uploaded.kind ?? input.kind) as "file" | "image" | "audio" | "video";
    let sentToChat = false;
    let messageId: string | undefined;
    let sendError: string | undefined;
    if (input.sendToChat && options.media.sendMedia && conversationKey) {
      try {
        const res = await options.media.sendMedia(conversationKey, {
          mediaId: uploaded.mediaId,
          ...(uploaded.url ? { url: uploaded.url } : {}),
          fileName: resolvedFileName,
          mimeType: resolvedMimeType,
          size: resolvedSize,
          kind: resolvedKind,
        });
        sentToChat = res.sent;
        messageId = res.messageId;
        sendError = res.error;
      } catch (err) {
        sendError = err instanceof Error ? err.message : "发送媒体到聊天失败";
      }
    }
    return {
      exported: true,
      sentToChat,
      ...(messageId ? { messageId } : {}),
      ...(sendError ? { sendError } : {}),
      path: cleanPath,
      mediaId: uploaded.mediaId,
      fileName: resolvedFileName,
      mimeType: resolvedMimeType,
      size: resolvedSize,
      kind: resolvedKind,
      connectorUrl: uploaded.url,
      downloadUrl: `${publicBase}/${uploaded.mediaId}`,
    };
  }

  async gitPrepare(
    rawInput: z.infer<typeof sandboxGitPrepareInput>,
    options: SandboxOptions,
    signal?: AbortSignal,
  ) {
    const input = sandboxGitPrepareInput.parse(rawInput);
    const cleanCwd = input.cwd.replace(/^\/+|\/+$/g, "");
    const parsedRepo = input.repo ? parseGitHubRepoSpec(input.repo) : null;
    if (input.repo && !parsedRepo) {
      throw new Error(
        "repo 必须是合法的 GitHub 仓库（owner/repo 或 https://github.com/owner/repo）",
      );
    }
    if (this.isHostMode(options)) {
      const parsed = await gitPrepareInHostWorkspace(
        {
          cwd: cleanCwd,
          cloneUrl: parsedRepo
            ? `https://github.com/${parsedRepo.owner}/${parsedRepo.repo}.git`
            : null,
          baseBranch: input.baseBranch ?? null,
          branch: input.branch ?? null,
        },
        this.hostOptions(options),
        signal,
      );
      const remoteRepo = parseGitHubRepoSpec(parsed.remoteUrl);
      return {
        prepared: true,
        runtime: "host" as const,
        cloned: parsed.cloned,
        synced: parsed.synced,
        upToDate: parsed.upToDate,
        newCommits: parsed.newCommits,
        cwd: cleanCwd,
        ...(remoteRepo ? { repo: `${remoteRepo.owner}/${remoteRepo.repo}` } : {}),
        baseBranch: parsed.baseBranch,
        branch: parsed.branch,
        headSha: parsed.headSha,
      };
    }
    await this.ensureRunning(options, signal);
    const targetDir = `/workspace/${cleanCwd}`;
    const token = options.git?.token?.trim() || "";
    const authB64 = token ? Buffer.from(`x-access-token:${token}`, "utf8").toString("base64") : "";
    const script = [
      'const fs = require("node:fs");',
      'const path = require("node:path");',
      'const { execFileSync } = require("node:child_process");',
      'const payload = JSON.parse(fs.readFileSync(0, "utf8"));',
      "const runGit = (args, cwd, withAuth = false) => {",
      "  const full = withAuth && payload.authB64",
      '    ? ["-c", `http.https://github.com/.extraheader=AUTHORIZATION: basic ${payload.authB64}`, ...args]',
      "    : args;",
      '  return execFileSync("git", full, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();',
      "};",
      'const exists = fs.existsSync(path.join(payload.targetDir, ".git"));',
      "let beforeSha = null;",
      "if (!exists) {",
      '  if (!payload.cloneUrl) throw new Error("目标目录尚未初始化 Git 仓库，请提供 repo 参数（owner/repo）");',
      "  fs.mkdirSync(path.dirname(payload.targetDir), { recursive: true });",
      '  runGit(["clone", payload.cloneUrl, payload.targetDir], "/workspace", true);',
      "} else {",
      '  const dirty = runGit(["status", "--porcelain"], payload.targetDir);',
      '  if (dirty) throw new Error("沙箱工作区存在未提交改动，请先提交、清理或另选目录");',
      "  if (payload.cloneUrl) {",
      '    const existingRemote = runGit(["remote", "get-url", "origin"], payload.targetDir).replace(/\\.git$/i, "").toLowerCase();',
      '    const expectedRemote = payload.cloneUrl.replace(/\\.git$/i, "").toLowerCase();',
      "    if (existingRemote && existingRemote !== expectedRemote) {",
      "      throw new Error(`目录 ${payload.targetDir} 已绑定其他仓库（${existingRemote}），请更换 cwd 目录名`);",
      "    }",
      "  }",
      '  try { beforeSha = runGit(["rev-parse", "HEAD"], payload.targetDir); } catch {}',
      '  const isShallow = fs.existsSync(path.join(payload.targetDir, ".git", "shallow"));',
      '  runGit(isShallow ? ["fetch", "origin", "--prune", "--unshallow"] : ["fetch", "origin", "--prune"], payload.targetDir, true);',
      "}",
      "let base = payload.baseBranch;",
      "if (!base) {",
      "  try {",
      '    const ref = runGit(["symbolic-ref", "--short", "refs/remotes/origin/HEAD"], payload.targetDir);',
      '    base = ref.replace(/^origin\\//, "");',
      "  } catch {",
      '    base = "main";',
      "  }",
      "}",
      "let startPoint = `origin/${base}`;",
      "try {",
      '  runGit(["rev-parse", "--verify", startPoint], payload.targetDir);',
      "} catch {",
      "  startPoint = base;",
      "}",
      "const targetBranch = payload.branch || base;",
      'runGit(["checkout", "-B", targetBranch, startPoint], payload.targetDir);',
      'const headSha = runGit(["rev-parse", "HEAD"], payload.targetDir);',
      'const remoteUrl = runGit(["remote", "get-url", "origin"], payload.targetDir);',
      "const upToDate = Boolean(exists && beforeSha && beforeSha === headSha);",
      "let newCommits = 0;",
      "if (exists && beforeSha && beforeSha !== headSha) {",
      '  try { newCommits = Number(runGit(["rev-list", "--count", `${beforeSha}..${headSha}`], payload.targetDir)) || 0; } catch {}',
      "}",
      "console.log(JSON.stringify({ prepared: true, cloned: !exists, synced: exists, upToDate, newCommits, baseBranch: base, branch: targetBranch, headSha, remoteUrl }));",
    ].join("\n");
    const res = await this.runDocker(
      ["exec", "-i", "-w", "/workspace", options.containerName, "node", "-e", script],
      Math.max(60_000, options.timeoutSeconds * 1000),
      signal,
      Buffer.from(
        JSON.stringify({
          targetDir,
          cloneUrl: parsedRepo
            ? `https://github.com/${parsedRepo.owner}/${parsedRepo.repo}.git`
            : null,
          baseBranch: input.baseBranch ?? null,
          branch: input.branch ?? null,
          authB64,
        }),
        "utf8",
      ),
    );
    if (res.exitCode !== 0) {
      const detail = scrubSecrets(res.stderr.trim() || res.stdout.trim(), token, authB64);
      throw new Error(`准备沙箱 Git 分支失败：${detail}`);
    }
    const parsed = JSON.parse(res.stdout) as {
      prepared: true;
      cloned: boolean;
      synced: boolean;
      upToDate: boolean;
      newCommits: number;
      baseBranch: string;
      branch: string;
      headSha: string;
      remoteUrl: string;
    };
    const remoteRepo = parseGitHubRepoSpec(parsed.remoteUrl);
    return {
      prepared: true,
      cloned: parsed.cloned,
      synced: parsed.synced,
      upToDate: parsed.upToDate,
      newCommits: parsed.newCommits,
      cwd: cleanCwd,
      ...(remoteRepo ? { repo: `${remoteRepo.owner}/${remoteRepo.repo}` } : {}),
      baseBranch: parsed.baseBranch,
      branch: parsed.branch,
      headSha: parsed.headSha,
    };
  }

  async gitPushAndPr(
    rawInput: z.infer<typeof sandboxGitPrInput>,
    options: SandboxOptions,
    signal?: AbortSignal,
  ) {
    const input = sandboxGitPrInput.parse(rawInput);
    const token = options.git?.token?.trim() || "";
    if (!token || !options.git?.createPullRequest) {
      throw new Error(
        "推送分支并创建 PR 需要服务端已配置 GitHub Token（请在「工具与 MCP → GitHub」配置具有 Contents 与 Pull requests 写权限的 Token）",
      );
    }
    const cleanCwd = input.cwd.replace(/^\/+|\/+$/g, "");
    let pushed: {
      branch: string;
      baseBranch: string;
      commitSha: string;
      aheadCommits: number;
      committed: boolean;
      remoteUrl: string;
    };
    if (this.isHostMode(options)) {
      pushed = await gitPushInHostWorkspace(
        {
          cwd: cleanCwd,
          baseBranch: input.baseBranch ?? null,
          commitMessage: input.commitMessage ?? null,
        },
        this.hostOptions(options),
        signal,
      );
    } else {
      await this.ensureRunning(options, signal);
      const targetDir = `/workspace/${cleanCwd}`;
      const authB64 = Buffer.from(`x-access-token:${token}`, "utf8").toString("base64");
      const script = [
        'const fs = require("node:fs");',
        'const path = require("node:path");',
        'const { execFileSync } = require("node:child_process");',
        'const payload = JSON.parse(fs.readFileSync(0, "utf8"));',
        "const runGit = (args, withAuth = false) => {",
        "  const full = withAuth",
        '    ? ["-c", `http.https://github.com/.extraheader=AUTHORIZATION: basic ${payload.authB64}`, ...args]',
        "    : args;",
        '  return execFileSync("git", full, { cwd: payload.targetDir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();',
        "};",
        'if (!fs.existsSync(path.join(payload.targetDir, ".git"))) throw new Error("目标目录不是 Git 仓库");',
        'const branch = runGit(["rev-parse", "--abbrev-ref", "HEAD"]);',
        'if (!branch || branch === "HEAD" || ["main", "master"].includes(branch.toLowerCase())) {',
        '  throw new Error(`禁止直接推送 ${branch || "HEAD"}，请先切出特性分支（如 feat/... 或 fix/...）`);',
        "}",
        'let dirty = runGit(["status", "--porcelain"]);',
        "let committed = false;",
        "if (dirty) {",
        '  if (!payload.commitMessage) throw new Error("工作区存在未提交改动，请先 commit 或传入 commitMessage 参数");',
        '  runGit(["add", "-A"]);',
        '  runGit(["-c", "user.name=Agent Platform", "-c", "user.email=agent-platform@local", "commit", "-m", payload.commitMessage]);',
        "  committed = true;",
        "}",
        "let base = payload.baseBranch;",
        "if (!base) {",
        "  try {",
        '    const ref = runGit(["symbolic-ref", "--short", "refs/remotes/origin/HEAD"]);',
        '    base = ref.replace(/^origin\\//, "");',
        "  } catch {",
        '    base = "main";',
        "  }",
        "}",
        "if (branch.toLowerCase() === base.toLowerCase()) throw new Error(`禁止直接向基准分支 ${base} 推送或开 PR`);",
        'const ahead = Number(runGit(["rev-list", "--count", `origin/${base}..HEAD`]));',
        "if (!Number.isFinite(ahead) || ahead <= 0) throw new Error(`当前分支 ${branch} 相对 origin/${base} 没有新的提交，无法创建 PR`);",
        'const remoteUrl = runGit(["remote", "get-url", "origin"]);',
        'runGit(["push", "-u", "origin", `HEAD:refs/heads/${branch}`], true);',
        'const commitSha = runGit(["rev-parse", "HEAD"]);',
        "console.log(JSON.stringify({ branch, baseBranch: base, commitSha, aheadCommits: ahead, committed, remoteUrl }));",
      ].join("\n");
      const res = await this.runDocker(
        ["exec", "-i", "-w", "/workspace", options.containerName, "node", "-e", script],
        Math.max(60_000, options.timeoutSeconds * 1000),
        signal,
        Buffer.from(
          JSON.stringify({
            targetDir,
            baseBranch: input.baseBranch ?? null,
            commitMessage: input.commitMessage ?? null,
            authB64,
          }),
          "utf8",
        ),
      );
      if (res.exitCode !== 0) {
        const detail = scrubSecrets(res.stderr.trim() || res.stdout.trim(), token, authB64);
        throw new Error(`推送沙箱分支失败：${detail}`);
      }
      pushed = JSON.parse(res.stdout) as typeof pushed;
    }
    const remoteRepo = parseGitHubRepoSpec(pushed.remoteUrl);
    if (!remoteRepo) {
      throw new Error("origin 远端不是 GitHub 仓库地址，无法自动创建 GitHub PR");
    }
    const pullRequest = await options.git.createPullRequest(
      {
        owner: remoteRepo.owner,
        repo: remoteRepo.repo,
        title: input.title,
        body: input.body,
        head: pushed.branch,
        base: pushed.baseBranch,
        draft: input.draft,
      },
      signal,
    );
    return {
      pushed: true,
      cwd: cleanCwd,
      repo: `${remoteRepo.owner}/${remoteRepo.repo}`,
      branch: pushed.branch,
      baseBranch: pushed.baseBranch,
      commitSha: pushed.commitSha,
      aheadCommits: pushed.aheadCommits,
      committed: pushed.committed,
      pullRequest,
    };
  }

  async grep(
    rawInput: z.infer<typeof sandboxGrepInput>,
    options: SandboxOptions,
    signal?: AbortSignal,
  ) {
    const input = sandboxGrepInput.parse(rawInput);
    if (this.isHostMode(options)) {
      return grepInHostWorkspace(input, this.hostOptions(options), signal);
    }
    await this.ensureRunning(options, signal);
    const cleanCwd = input.cwd.replace(/^\/+|\/+$/g, "");
    const workdir = `/workspace/${cleanCwd}`;
    const maxMatches = Math.min(100, Math.max(1, input.maxMatches ?? 30));
    const contextLines = Math.min(3, Math.max(0, input.contextLines ?? 0));
    const gitArgs = [
      "exec",
      "-w",
      workdir,
      options.containerName,
      "git",
      "grep",
      "-n",
      "-I",
      "--no-color",
      input.regex ? "-E" : "-F",
      ...(input.ignoreCase ? ["-i"] : []),
      ...(contextLines > 0 ? ["-C", String(contextLines)] : []),
      "-e",
      input.pattern,
      "--",
      ...(input.glob ? [input.glob] : ["."]),
    ];
    const res = await this.runDocker(gitArgs, 15_000, signal);
    if (res.exitCode !== 0 && res.exitCode !== 1) {
      throw new Error(`工作区检索失败（请确认 /workspace/${cleanCwd} 存在）：${res.stderr.trim()}`);
    }
    const workspacePrefix = cleanCwd && cleanCwd !== "." ? `${cleanCwd}/` : "";
    const matches: Array<{ file: string; line: number; text: string }> = [];
    let truncated = false;
    const lineRe = /^([^:\0]+):(\d+):(.*)$/;
    for (const rawLine of res.stdout.split(/\r?\n/)) {
      const m = lineRe.exec(rawLine);
      if (!m) continue;
      if (matches.length >= maxMatches) {
        truncated = true;
        break;
      }
      const relFile = m[1]!.replace(/^\.\//, "");
      const file =
        workspacePrefix && !relFile.startsWith(workspacePrefix)
          ? `${workspacePrefix}${relFile}`
          : relFile;
      matches.push({ file, line: Number(m[2]), text: m[3]!.slice(0, 240) });
    }
    return {
      cwd: cleanCwd,
      pattern: input.pattern,
      totalMatches: matches.length,
      truncated,
      matches,
    };
  }

  async readFiles(
    rawInput: z.infer<typeof sandboxReadFilesInput>,
    options: SandboxOptions,
    signal?: AbortSignal,
  ) {
    const input = sandboxReadFilesInput.parse(rawInput);
    if (this.isHostMode(options)) {
      return readFilesInHostWorkspace(input, this.hostOptions(options));
    }
    const cleanCwd = input.cwd?.replace(/^\/+|\/+$/g, "");
    const files = await Promise.all(
      input.files.slice(0, 10).map(async (item) => {
        const cleanRel = item.path.replace(/^\/+|\/+$/g, "");
        const joinedPath =
          cleanCwd && !cleanRel.startsWith(`${cleanCwd}/`) ? `${cleanCwd}/${cleanRel}` : cleanRel;
        try {
          return await this.readFile(
            {
              path: joinedPath,
              startLine: item.startLine,
              endLine: item.endLine ?? (item.startLine ? item.startLine + 199 : 200),
            },
            options,
            signal,
          );
        } catch (error) {
          return {
            path: joinedPath,
            error: error instanceof Error ? error.message : String(error),
          };
        }
      }),
    );
    return {
      ...(cleanCwd ? { cwd: cleanCwd } : {}),
      count: files.length,
      files,
    };
  }
}

function parseGitHubRepoSpec(raw: string): { owner: string; repo: string } | null {
  const cleaned = raw
    .trim()
    .replace(/\.git$/i, "")
    .replace(/\/+$/, "");
  const short = /^([a-zA-Z0-9_.-]+)\/([a-zA-Z0-9_.-]+)$/.exec(cleaned);
  if (short) return { owner: short[1]!, repo: short[2]! };
  const https =
    /^https?:\/\/(?:[^@/\s]+@)?github\.com\/([a-zA-Z0-9_.-]+)\/([a-zA-Z0-9_.-]+)$/i.exec(cleaned);
  if (https) return { owner: https[1]!, repo: https[2]! };
  const ssh = /^git@github\.com:([a-zA-Z0-9_.-]+)\/([a-zA-Z0-9_.-]+)$/i.exec(cleaned);
  if (ssh) return { owner: ssh[1]!, repo: ssh[2]! };
  return null;
}

function scrubSecrets(text: string, ...secrets: string[]): string {
  let out = text;
  for (const secret of secrets) {
    if (secret) out = out.split(secret).join("[REDACTED]");
  }
  return out;
}

function guessMimeFromFileName(fileName: string): string {
  const lower = fileName.toLowerCase();
  if (lower.endsWith(".json")) return "application/json";
  if (lower.endsWith(".md")) return "text/markdown; charset=utf-8";
  if (
    lower.endsWith(".txt") ||
    lower.endsWith(".log") ||
    lower.endsWith(".diff") ||
    lower.endsWith(".patch")
  )
    return "text/plain; charset=utf-8";
  if (lower.endsWith(".csv")) return "text/csv; charset=utf-8";
  if (lower.endsWith(".html") || lower.endsWith(".htm")) return "text/html; charset=utf-8";
  if (lower.endsWith(".pdf")) return "application/pdf";
  if (lower.endsWith(".png")) return "image/png";
  if (lower.endsWith(".jpg") || lower.endsWith(".jpeg")) return "image/jpeg";
  if (lower.endsWith(".webp")) return "image/webp";
  if (lower.endsWith(".zip")) return "application/zip";
  return "application/octet-stream";
}
