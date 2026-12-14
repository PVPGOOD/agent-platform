import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { CallToolResultSchema } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";

const execFileAsync = promisify(execFile);

export const sandboxExecName = "sandbox_exec";
export const sandboxExecDescription =
  "在隔离的 1c1g Alpine Linux 容器（/workspace 持久化卷，预装 git、rg、tree、jq、curl、node、bash）中执行命令。当用户给出 GitHub 仓库或需要深入分析代码架构、全仓搜索、查看 git log / diff 时，优先直接用 git clone --depth=50（已存在则 git pull）拉到本地 /workspace 并在容器内一次性用命令分析，不要先调 web_search。";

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
  "查看 Alpine 沙箱容器的运行状态与 /workspace 中已缓存的仓库/目录清单（避免重复 git clone）。";
export const sandboxStatusInput = z.strictObject({});
export const sandboxStatusSchema = (() => {
  const { $schema: _, ...rest } = z.toJSONSchema(sandboxStatusInput, { io: "input" });
  return rest;
})();

export const sandboxToolNames = [sandboxExecName, sandboxStatusName] as const;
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
    const ls = await this.runDocker(
      ["exec", "-w", "/workspace", options.containerName, "/bin/bash", "-lc", "ls -la /workspace"],
      10_000,
      signal,
    );
    const workspaceEntries = ls.stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)
      .slice(0, 60);
    return {
      dockerReady: true,
      imagePresent: true,
      containerRunning: true,
      summary: health.summary,
      workspaceEntries,
    };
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
