import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { CallToolResultSchema } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { SANDBOX_CODE_INSPECT_SCRIPT } from "./sandbox-code-inspect.js";
import { SANDBOX_GIT_INSIGHTS_SCRIPT } from "./sandbox-git-insights.js";
import { SANDBOX_TOPOLOGY_SCRIPT } from "./sandbox-topology.js";

const execFileAsync = promisify(execFile);

export const sandboxExecName = "sandbox_exec";
export const sandboxExecDescription =
  "在隔离的 1c1g Alpine Linux 容器（/workspace 持久化卷，预装 git、rg、tree、jq、curl、node、bash 及 TypeScript / Tree-sitter 解析器）中执行命令。当用户询问某个 GitHub 仓库的代码实现、架构、类大小、最近 diff 或维护历史时：1) 先用 sandbox_status 确认 /workspace 中是否已存在该仓库；2) 若已存在，直接 git -C /workspace/<dir> pull --ff-only 拉最新并在容器内本地分析，无需再重复调用 GitHub 远程代码接口；3) 若不存在，优先用 git clone --filter=blob:none <repoUrl>（保留完整 .git 历史且省流量）拉到 /workspace，再组合 sandbox_repo_topology、sandbox_code_inspect、sandbox_git_insights 与 rg 深入分析，不要先调 web_search。";

const relativeCwd = z
  .string()
  .trim()
  .max(200)
  .refine(
    (value) =>
      !value.startsWith("/") &&
      !value.includes("\\") &&
      !value.split("/").some((segment) => segment === ".."),
    "cwd 必须是 /workspace 下的相对路径且不能包含 ..",
  );

export const sandboxExecInput = z.strictObject({
  command: z
    .string()
    .trim()
    .min(1)
    .max(4000)
    .describe("要在 Alpine 沙箱容器 /workspace 中执行的 bash 命令"),
  cwd: relativeCwd
    .optional()
    .describe("可选：/workspace 下的相对子目录，例如 'moshiro'，默认 /workspace"),
  timeoutSeconds: z
    .number()
    .int()
    .min(5)
    .max(120)
    .optional()
    .describe("单条命令超时秒数，默认使用配置值（通常 30 秒，最高 120 秒）"),
});

export const sandboxExecSchema = (() => {
  const { $schema: _, ...rest } = z.toJSONSchema(sandboxExecInput, { io: "input" });
  return rest;
})();

export const sandboxStatusName = "sandbox_status";
export const sandboxStatusDescription =
  "查看 Alpine 沙箱容器的运行状态与 /workspace 中已缓存的 git 仓库清单（含目录名、remoteUrl、分支与最新 commit）。新对话中遇到任何仓库问题前优先调用它：若目标仓库已在 /workspace 中，直接 git pull 拉最新并用容器工具分析即可，无需重复 clone 或走远程 GitHub API。";
export const sandboxStatusInput = z.strictObject({});
export const sandboxStatusSchema = (() => {
  const { $schema: _, ...rest } = z.toJSONSchema(sandboxStatusInput, { io: "input" });
  return rest;
})();

export const sandboxRepoTopologyName = "sandbox_repo_topology";
export const sandboxRepoTopologyDescription =
  "对 Alpine 沙箱 /workspace 中已拉取的项目目录一键生成结构化拓扑报告：包含去噪目录节点树、.NET/Node/Go/Rust/Python 模块清单与内部依赖边、Mermaid 依赖拓扑图、语言统计、核心文档与入口文件清单。适合在 git clone 后第一时间建立项目全局认知。";
export const sandboxRepoTopologyInput = z.strictObject({
  cwd: relativeCwd.describe("必填：/workspace 下的相对项目目录，例如 'moshiro'"),
  maxDepth: z.number().int().min(1).max(8).default(4).describe("目录树最大展开深度（1–8），默认 4"),
  maxEntries: z
    .number()
    .int()
    .min(20)
    .max(500)
    .default(160)
    .describe("目录树最大展示节点数（20–500），默认 160"),
  includeMermaid: z
    .boolean()
    .default(true)
    .describe("是否生成 Mermaid flowchart LR 模块依赖拓扑图，默认 true"),
});
export const sandboxRepoTopologySchema = (() => {
  const { $schema: _, ...rest } = z.toJSONSchema(sandboxRepoTopologyInput, { io: "input" });
  return rest;
})();

export const sandboxCodeInspectName = "sandbox_code_inspect";
export const sandboxCodeInspectDescription =
  "基于上游 TypeScript 编译器与 Tree-sitter WASM（首版支持 TypeScript/JavaScript 与 C#，可按语言扩展）对沙箱 /workspace 里的项目做 AST 符号与结构分析：支持 largest_symbols（类/接口/record/函数按行数体积排行，如查找哪个类体积最大）、outline（文件符号大纲）、find_symbol（查找定义位置与行数）、references（全仓引用频次与热点文件）。";
export const sandboxCodeInspectInput = z.strictObject({
  cwd: relativeCwd.describe("必填：/workspace 下的相对项目目录，例如 'moshiro'"),
  action: z
    .enum(["largest_symbols", "outline", "find_symbol", "references"])
    .default("largest_symbols")
    .describe(
      "分析动作：largest_symbols（最大类/函数排行）、outline（文件符号大纲）、find_symbol（按符号名查定义）、references（查引用频次与位置）",
    ),
  path: relativeCwd.optional().describe("可选：限定在仓库内某个子目录或单个文件，默认扫描整个仓库"),
  query: z
    .string()
    .trim()
    .max(120)
    .optional()
    .describe("find_symbol / references 必填：要查询的类名、接口名或方法名"),
  kind: z
    .enum(["all", "class", "function"])
    .default("all")
    .describe(
      "符号类型过滤：all（全部）、class（类/接口/record/struct/enum/type）、function（函数/方法/构造器）",
    ),
  language: z
    .enum(["auto", "typescript", "csharp"])
    .default("auto")
    .describe("语言过滤：auto（自动扫描 TS/JS 与 C#）、typescript、csharp"),
  limit: z.number().int().min(1).max(100).default(20).describe("最多返回条数，默认 20"),
});
export const sandboxCodeInspectSchema = (() => {
  const { $schema: _, ...rest } = z.toJSONSchema(sandboxCodeInspectInput, { io: "input" });
  return rest;
})();

export const sandboxGitInsightsName = "sandbox_git_insights";
export const sandboxGitInsightsDescription =
  "分析沙箱 /workspace 中 git 仓库的完整 .git 历史（检测到浅克隆时自动 unshallow）：支持 overview（最早维护时间/首条 commit、最新提交、维护跨度、提交总数与主要作者）、authors（贡献者排行与占比）、activity（按月提交频率曲线）、hotspots（改动最频繁文件 Top N）、file_history（单文件/目录创建与演进历史）。";
export const sandboxGitInsightsInput = z.strictObject({
  cwd: relativeCwd.describe("必填：/workspace 下的相对 git 仓库目录，例如 'moshiro'"),
  action: z
    .enum(["overview", "authors", "activity", "hotspots", "file_history"])
    .default("overview")
    .describe(
      "分析动作：overview（最早维护时间与总览）、authors（贡献者排行）、activity（按月活跃度）、hotspots（热点文件）、file_history（单文件演进历史）",
    ),
  path: relativeCwd.optional().describe("可选（file_history 必填）：限定仓库内某个文件或子目录"),
  since: z
    .string()
    .trim()
    .max(40)
    .optional()
    .describe("可选起始时间，如 '2026-01-01' 或 '90 days ago'"),
  until: z.string().trim().max(40).optional().describe("可选截止时间，如 '2026-12-31'"),
  limit: z.number().int().min(1).max(100).default(20).describe("最多返回条数，默认 20"),
  unshallow: z
    .boolean()
    .default(true)
    .describe("检测到浅克隆时是否自动 git fetch --unshallow 获取完整历史，默认 true"),
});
export const sandboxGitInsightsSchema = (() => {
  const { $schema: _, ...rest } = z.toJSONSchema(sandboxGitInsightsInput, { io: "input" });
  return rest;
})();

export const sandboxToolNames = [
  sandboxExecName,
  sandboxStatusName,
  sandboxRepoTopologyName,
  sandboxCodeInspectName,
  sandboxGitInsightsName,
] as const;
export type SandboxToolName = (typeof sandboxToolNames)[number];

export interface SandboxOptions {
  image: string;
  containerName: string;
  volumeName: string;
  cpus: string;
  memoryMb: number;
  proxyUrl?: string;
  timeoutSeconds: number;
}

export interface DockerRunResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export type DockerRunner = (
  args: string[],
  timeoutMs: number,
  signal?: AbortSignal,
) => Promise<DockerRunResult>;

async function defaultDockerRunner(
  args: string[],
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<DockerRunResult> {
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
  dockerReady: boolean;
  imagePresent: boolean;
  containerRunning: boolean;
  summary: string;
}

export class DockerSandboxClient {
  constructor(private readonly runDocker: DockerRunner = defaultDockerRunner) {}

  async checkHealth(options: SandboxOptions, signal?: AbortSignal): Promise<SandboxHealth> {
    const info = await this.runDocker(
      ["version", "--format", "{{.Server.Version}}"],
      8_000,
      signal,
    );
    if (info.exitCode !== 0) {
      return {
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
      throw new Error(
        `创建沙箱容器失败（请确认镜像 ${options.image} 已构建）：${created.stderr.trim()}`,
      );
    }
  }

  async exec(
    rawInput: z.infer<typeof sandboxExecInput>,
    options: SandboxOptions,
    signal?: AbortSignal,
  ) {
    const input = sandboxExecInput.parse(rawInput);
    await this.ensureRunning(options, signal);

    const workdir = input.cwd ? `/workspace/${input.cwd.replace(/^\/+|\/+$/g, "")}` : "/workspace";
    const timeoutMs =
      Math.min(120, Math.max(5, input.timeoutSeconds ?? options.timeoutSeconds)) * 1000;
    const res = await this.runDocker(
      ["exec", "-w", workdir, options.containerName, "/bin/bash", "-lc", input.command],
      timeoutMs,
      signal,
    );
    const out = truncateOutput(res.stdout);
    const err = truncateOutput(res.stderr);
    return {
      exitCode: res.exitCode,
      workdir,
      stdout: out.value,
      stderr: err.value,
      truncated: out.truncated || err.truncated,
    };
  }

  async status(options: SandboxOptions, signal?: AbortSignal) {
    const health = await this.checkHealth(options, signal);
    if (!health.dockerReady || !health.imagePresent) {
      return { ...health, workspaceEntries: [] as string[] };
    }
    if (!health.containerRunning) {
      await this.ensureRunning(options, signal);
    }
    const inspectCmd = [
      "for d in /workspace/*; do",
      '  [ -d "$d" ] || continue;',
      '  name=$(basename "$d");',
      '  if [ -d "$d/.git" ]; then',
      '    url=$(git -C "$d" config --get remote.origin.url 2>/dev/null || echo "");',
      '    br=$(git -C "$d" rev-parse --abbrev-ref HEAD 2>/dev/null || echo "");',
      '    head=$(git -C "$d" log -1 --format="%h %cs %s" 2>/dev/null || echo "");',
      '    printf "REPO\t%s\t%s\t%s\t%s\n" "$name" "$url" "$br" "$head";',
      "  else",
      '    printf "DIR\t%s\n" "$name";',
      "  fi;",
      "done",
    ].join(" ");
    const ls = await this.runDocker(
      ["exec", "-w", "/workspace", options.containerName, "/bin/bash", "-lc", inspectCmd],
      10_000,
      signal,
    );
    const cachedRepos: Array<{
      dir: string;
      remoteUrl?: string;
      branch?: string;
      latestCommit?: string;
    }> = [];
    const workspaceEntries: string[] = [];
    for (const rawLine of ls.stdout.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line) continue;
      const parts = line.split("\t");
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
      } else if (parts[0] === "DIR" && parts[1]) {
        workspaceEntries.push(parts[1]);
      } else {
        workspaceEntries.push(line);
      }
    }
    return {
      dockerReady: true,
      imagePresent: true,
      containerRunning: true,
      summary: health.summary,
      cachedRepos,
      workspaceEntries: workspaceEntries.slice(0, 60),
    };
  }

  async repoTopology(
    rawInput: z.infer<typeof sandboxRepoTopologyInput>,
    options: SandboxOptions,
    signal?: AbortSignal,
  ) {
    const input = sandboxRepoTopologyInput.parse(rawInput);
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

  async codeInspect(
    rawInput: z.infer<typeof sandboxCodeInspectInput>,
    options: SandboxOptions,
    signal?: AbortSignal,
  ) {
    const input = sandboxCodeInspectInput.parse(rawInput);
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
    await this.ensureRunning(options, signal);

    const cleanCwd = input.cwd.replace(/^\/+|\/+$/g, "");
    const workdir = `/workspace/${cleanCwd}`;
    const payload = JSON.stringify({
      action: input.action,
      ...(input.path ? { path: input.path } : {}),
      ...(input.since ? { since: input.since } : {}),
      ...(input.until ? { until: input.until } : {}),
      limit: input.limit,
      unshallow: input.unshallow,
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
}

export async function callSandboxMcp(
  client: DockerSandboxClient,
  options: SandboxOptions,
  name: SandboxToolName,
  rawArgs: unknown,
  signal?: AbortSignal,
): Promise<unknown> {
  const server = new McpServer({ name: "builtin-sandbox", version: "1.0.0" });
  server.registerTool(
    sandboxExecName,
    { description: sandboxExecDescription, inputSchema: sandboxExecInput },
    async (args) => ({
      content: [{ type: "text", text: JSON.stringify(await client.exec(args, options, signal)) }],
    }),
  );
  server.registerTool(
    sandboxStatusName,
    { description: sandboxStatusDescription, inputSchema: sandboxStatusInput },
    async () => ({
      content: [{ type: "text", text: JSON.stringify(await client.status(options, signal)) }],
    }),
  );
  server.registerTool(
    sandboxRepoTopologyName,
    { description: sandboxRepoTopologyDescription, inputSchema: sandboxRepoTopologyInput },
    async (args) => ({
      content: [
        { type: "text", text: JSON.stringify(await client.repoTopology(args, options, signal)) },
      ],
    }),
  );
  server.registerTool(
    sandboxCodeInspectName,
    { description: sandboxCodeInspectDescription, inputSchema: sandboxCodeInspectInput },
    async (args) => ({
      content: [
        { type: "text", text: JSON.stringify(await client.codeInspect(args, options, signal)) },
      ],
    }),
  );
  server.registerTool(
    sandboxGitInsightsName,
    { description: sandboxGitInsightsDescription, inputSchema: sandboxGitInsightsInput },
    async (args) => ({
      content: [
        { type: "text", text: JSON.stringify(await client.gitInsights(args, options, signal)) },
      ],
    }),
  );

  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const mcpClient = new Client({ name: "agent-platform-sandbox-client", version: "1.0.0" });
  await server.connect(serverTransport);
  await mcpClient.connect(clientTransport);
  try {
    const result = await mcpClient.callTool(
      { name, arguments: (rawArgs ?? {}) as Record<string, unknown> },
      CallToolResultSchema,
      signal ? { signal } : undefined,
    );
    const text = (result.content as { type: string; text?: string }[])
      .filter((item) => item.type === "text" && typeof item.text === "string")
      .map((item) => item.text!)
      .join("\n");
    if (result.isError) throw new Error(text || "沙箱 MCP 调用失败");
    return JSON.parse(text);
  } finally {
    await Promise.allSettled([mcpClient.close(), server.close()]);
  }
}
