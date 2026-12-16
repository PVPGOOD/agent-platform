import { execFile, spawn } from "node:child_process";
import { basename } from "node:path";
import { promisify } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { CallToolResultSchema } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import {
  checkHostWorkspaceHealth,
  codeInspectInHostWorkspace,
  execInHostWorkspace,
  gitInsightsInHostWorkspace,
  gitPrepareInHostWorkspace,
  gitPushInHostWorkspace,
  patchFileInHostWorkspace,
  readBytesInHostWorkspace,
  readFileInHostWorkspace,
  repoTopologyInHostWorkspace,
  statusInHostWorkspace,
  writeBytesInHostWorkspace,
  type HostWorkspaceOptions,
} from "./host-workspace.js";
import { SANDBOX_CODE_INSPECT_SCRIPT } from "./sandbox-code-inspect.js";
import { SANDBOX_GIT_INSIGHTS_SCRIPT } from "./sandbox-git-insights.js";
import { SANDBOX_TOPOLOGY_SCRIPT } from "./sandbox-topology.js";

const execFileAsync = promisify(execFile);

export const sandboxExecName = "sandbox_exec";
export const sandboxExecDescription =
  "【容器 exec · 仅 owner】在隔离的 Alpine Docker 容器沙箱（/workspace）中运行 Bash/Shell 命令、构建与测试脚本。绝不降级到宿主机执行；若工作区运行在宿主机模式，请使用结构化 Git/文件工具或由 owner 调用 sandbox_host_exec。";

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

export const sandboxHostExecName = "sandbox_host_exec";
export const sandboxHostExecDescription =
  "【宿主 exec · 仅 owner】在宿主机受控工作目录（workspaceDir）中直接运行本机命令（如 git、node、pnpm build/test、rg 或验证脚本），无需 Docker 容器。仅 owner 可见可用；普通成员或只读仓库分析（拉仓、diff、提交时间、拓扑、AST、读文件）请直接使用结构化工具。";
export const sandboxHostExecInput = z.strictObject({
  command: z.string().trim().min(1).max(4000).describe("要在宿主机工作目录中执行的命令"),
  cwd: relativeCwd
    .optional()
    .describe("可选：工作目录下的相对子目录，例如 'agent-platform'，默认工作区根目录"),
  timeoutSeconds: z
    .number()
    .int()
    .min(5)
    .max(120)
    .optional()
    .describe("单条命令超时秒数，默认使用配置值（通常 30 秒，最高 120 秒）"),
});
export const sandboxHostExecSchema = (() => {
  const { $schema: _, ...rest } = z.toJSONSchema(sandboxHostExecInput, { io: "input" });
  return rest;
})();

export const sandboxStatusName = "sandbox_status";
export const sandboxStatusDescription =
  "查看工作区/沙箱运行模式与已缓存的 git 仓库清单（目录名、remoteUrl、分支和最新 commit）。当用户问到 GitHub 仓库的提交历史、近期 diff、代码结构或文件修改时，先调用它确认是否已在本地工作区缓存；未缓存时用 sandbox_git_prepare 拉取或同步到本地工作目录分析。";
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

const safeGitRef = z
  .string()
  .trim()
  .min(1)
  .max(160)
  .refine(
    (value) =>
      !value.startsWith("-") &&
      /^[a-zA-Z0-9._/^~:@-]+(?:\.{2,3}[a-zA-Z0-9._/^~:@-]+)?$/.test(value),
    "ref 必须是合法的 Git 提交标识或范围（如 HEAD、HEAD~3..HEAD 或 commit SHA）",
  );

export const sandboxGitInsightsName = "sandbox_git_insights";
export const sandboxGitInsightsDescription =
  "直接基于工作区本地 .git 分析完整历史与代码 Diff（检测到浅克隆时自动 unshallow，无需 Docker 也不消耗 GitHub API）：支持 overview（最早维护时间与总览）、recent_commits（近期 commit 精确时间戳含时区、改动文件统计与时段分布）、diff（指定提交或范围的真实代码改动与提交时间）、authors（贡献者排行）、activity（按月提交频率）、hotspots（高频改动文件）、file_history（单文件演进历史）。";
export const sandboxGitInsightsInput = z.strictObject({
  cwd: relativeCwd.describe("必填：工作区下的相对 git 仓库目录，例如 'agent-platform'"),
  action: z
    .enum(["overview", "recent_commits", "diff", "authors", "activity", "hotspots", "file_history"])
    .default("overview")
    .describe(
      "分析动作：overview（最早维护时间与总览）、recent_commits（近期提交精确时间与改动统计）、diff（近期或指定 ref 的真实代码 diff）、authors（贡献者排行）、activity（按月活跃度）、hotspots（热点文件）、file_history（单文件演进历史）",
    ),
  ref: safeGitRef
    .optional()
    .describe(
      "可选（diff 常用）：指定提交或范围，如 'HEAD'、'HEAD~3..HEAD' 或具体 SHA，默认最近 3 笔提交范围",
    ),
  path: relativeCwd
    .optional()
    .describe("可选（file_history 必填；diff 可用于聚焦单文件或目录）：限定仓库内某个文件或子目录"),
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

export const sandboxReadFileName = "sandbox_read_file";
export const sandboxReadFileDescription =
  "读取 Alpine 沙箱 /workspace 内的指定文本文件（支持按行号范围读取，带行号输出）。适合查看待修改文件或检查补丁结果。";
export const sandboxReadFileInput = z.strictObject({
  path: relativeCwd.min(1).describe("必填：/workspace 下的相对文件路径，例如 'uploads/app.ts'"),
  startLine: z.number().int().min(1).optional().describe("可选：起始行号（从 1 开始）"),
  endLine: z.number().int().min(1).optional().describe("可选：结束行号（含）"),
});
export const sandboxReadFileSchema = (() => {
  const { $schema: _, ...rest } = z.toJSONSchema(sandboxReadFileInput, { io: "input" });
  return rest;
})();

export const sandboxWriteFileName = "sandbox_write_file";
export const sandboxWriteFileDescription =
  "在 Alpine 沙箱 /workspace 内创建或覆盖写入文件（自动创建父目录，严格限制在 /workspace 内）。适合生成新脚本、配置文件或完整输出文件。";
export const sandboxWriteFileInput = z.strictObject({
  path: relativeCwd.min(1).describe("必填：/workspace 下的相对文件路径，例如 'outputs/fixed.py'"),
  content: z.string().max(500_000).describe("要写入的完整文本内容"),
});
export const sandboxWriteFileSchema = (() => {
  const { $schema: _, ...rest } = z.toJSONSchema(sandboxWriteFileInput, { io: "input" });
  return rest;
})();

export const sandboxPatchFileName = "sandbox_patch_file";
export const sandboxPatchFileDescription =
  "对 Alpine 沙箱 /workspace 内的现有文件执行精确补丁修改：支持 exact search/replace（edits 数组，原子校验全部目标存在后再写入）或标准 unifiedDiff 补丁。修改完成后可配合 sandbox_exec 运行测试或 sandbox_export_file 上传回连接器。";
export const sandboxPatchFileInput = z
  .strictObject({
    path: relativeCwd.min(1).describe("必填：/workspace 下的相对文件路径"),
    edits: z
      .array(
        z.strictObject({
          target: z.string().min(1).describe("要替换的原文本（精确匹配）"),
          replacement: z.string().describe("替换后的新文本"),
        }),
      )
      .min(1)
      .max(50)
      .optional()
      .describe("精确查找替换列表（与 unifiedDiff 二选一）"),
    unifiedDiff: z
      .string()
      .min(1)
      .max(200_000)
      .optional()
      .describe("可选：标准 unified diff 补丁内容（与 edits 二选一）"),
  })
  .refine((v) => Boolean(v.edits?.length) !== Boolean(v.unifiedDiff), {
    message: "edits 与 unifiedDiff 必须且只能提供其中一个",
  });
export const sandboxPatchFileSchema = (() => {
  const { $schema: _, ...rest } = z.toJSONSchema(sandboxPatchFileInput, { io: "input" });
  return rest;
})();

export const sandboxImportFileName = "sandbox_import_file";
export const sandboxImportFileDescription =
  "从连接器（如 ShiroBot QQ 连接器）下载用户发送的附件/文件到 Alpine 沙箱 /workspace 中，便于模型直接在容器内查看、分析、打补丁或运行脚本。";
export const sandboxImportFileInput = z.strictObject({
  mediaId: z
    .string()
    .trim()
    .min(16)
    .max(512)
    .describe("必填：连接器媒体 ID（16–40 位十六进制）或附件下载链接（如 /api/v1/media/<id>）"),
  targetPath: relativeCwd
    .min(1)
    .describe("必填：保存到 /workspace 下的相对路径，例如 'uploads/input.txt'"),
});
export const sandboxImportFileSchema = (() => {
  const { $schema: _, ...rest } = z.toJSONSchema(sandboxImportFileInput, { io: "input" });
  return rest;
})();

export const sandboxExportFileName = "sandbox_export_file";
export const sandboxExportFileDescription =
  "将 Alpine 沙箱 /workspace 中修改或生成的文件上传到连接器（如 ShiroBot QQ 连接器），默认直接发送到当前聊天群/会话（sendToChat=true），并返回 mediaId 与下载链接。提示：QQ 发图片（kind='image'）仅支持 PNG/JPG/GIF/WEBP（SVG 可先在容器内转成 PNG 再用 kind='image'，或直接用 kind='file' 作为文件发送）。";
export const sandboxExportFileInput = z.strictObject({
  path: relativeCwd.min(1).describe("必填：/workspace 下要上传的相对文件路径"),
  fileName: z
    .string()
    .trim()
    .min(1)
    .max(160)
    .optional()
    .describe("可选：导出文件名，默认取原文件名"),
  mimeType: z.string().trim().min(3).max(120).optional().describe("可选：MIME 类型，默认自动推断"),
  kind: z
    .enum(["file", "image", "audio", "video"])
    .default("file")
    .describe("媒体类型：file（默认）/ image / audio / video"),
  sendToChat: z
    .boolean()
    .default(true)
    .describe("是否将上传的文件/图片直接发送到当前聊天群/会话，默认 true"),
});
export const sandboxExportFileSchema = (() => {
  const { $schema: _, ...rest } = z.toJSONSchema(sandboxExportFileInput, { io: "input" });
  return rest;
})();

const safeBranchName = z
  .string()
  .trim()
  .min(1)
  .max(120)
  .refine(
    (value) =>
      /^[a-zA-Z0-9._/-]+$/.test(value) &&
      !value.startsWith("/") &&
      !value.endsWith("/") &&
      !value.startsWith("-") &&
      !value.includes("..") &&
      !value.includes("//") &&
      !["main", "master", "head"].includes(value.toLowerCase()),
    "分支名只能包含字母、数字、._/-，且禁止使用 main、master 或 HEAD",
  );

export const sandboxGitPrepareName = "sandbox_git_prepare";
export const sandboxGitPrepareDescription =
  "在工作区目录（宿主机工作目录或容器 /workspace）中克隆或同步 Git 仓库：若目录尚不存在则从指定 GitHub 仓库（owner/repo 或 HTTPS URL）克隆；若已存在则 fetch 最新远端（无需调 GitHub API）。省略 branch 时进入只读同步模式，直接 fast-forward 到最新基准主干并汇报是否已是最新；传入 branch 时从基准分支切出特性分支（禁止 main/master）用于改代码开 PR。";
export const sandboxGitPrepareInput = z.strictObject({
  cwd: relativeCwd.min(1).describe("必填：/workspace 下的相对项目目录，例如 'agent-platform'"),
  repo: z
    .string()
    .trim()
    .min(3)
    .max(200)
    .optional()
    .describe(
      "可选：GitHub 仓库标识（owner/repo 或 https://github.com/owner/repo）；目录尚未克隆时必填",
    ),
  baseBranch: z
    .string()
    .trim()
    .min(1)
    .max(100)
    .optional()
    .describe("可选：基准分支名（留空则自动探测 origin 默认分支，如 main）"),
  branch: safeBranchName
    .optional()
    .describe(
      "可选：要创建或切换的特性分支名（如 feat/context-compact，禁止 main/master）。仅改代码开 PR 时填写；留空则只同步基准分支到最新用于只读分析",
    ),
});
export const sandboxGitPrepareSchema = (() => {
  const { $schema: _, ...rest } = z.toJSONSchema(sandboxGitPrepareInput, { io: "input" });
  return rest;
})();

export const sandboxGitPrName = "sandbox_git_pr";
export const sandboxGitPrDescription =
  "在 Alpine 沙箱 /workspace/<cwd> 中将当前特性分支的改动提交（若传入 commitMessage）、安全推送到 GitHub 远端并创建 Pull Request。仅 admin/owner 可用，强制拒绝 main/master 与强推，服务端加密 GitHub Token 仅瞬态注入不落盘不进日志。";
export const sandboxGitPrInput = z.strictObject({
  cwd: relativeCwd.min(1).describe("必填：/workspace 下的相对 Git 仓库目录"),
  title: z.string().trim().min(1).max(200).describe("必填：PR 标题"),
  body: z.string().trim().min(1).max(20_000).describe("必填：PR 说明（变更要点与验证结果）"),
  baseBranch: z
    .string()
    .trim()
    .min(1)
    .max(100)
    .optional()
    .describe("可选：目标基准分支名，留空自动使用 origin 默认分支"),
  commitMessage: z
    .string()
    .trim()
    .min(1)
    .max(500)
    .optional()
    .describe("可选：若工作区有未提交改动，自动 git add -A 并使用此提交信息 commit"),
  draft: z.boolean().default(false).describe("是否创建为 Draft PR，默认 false"),
});
export const sandboxGitPrSchema = (() => {
  const { $schema: _, ...rest } = z.toJSONSchema(sandboxGitPrInput, { io: "input" });
  return rest;
})();

export const sandboxToolNames = [
  sandboxExecName,
  sandboxHostExecName,
  sandboxStatusName,
  sandboxReadFileName,
  sandboxWriteFileName,
  sandboxPatchFileName,
  sandboxImportFileName,
  sandboxExportFileName,
  sandboxRepoTopologyName,
  sandboxCodeInspectName,
  sandboxGitInsightsName,
  sandboxGitPrepareName,
  sandboxGitPrName,
] as const;
export type SandboxToolName = (typeof sandboxToolNames)[number];

export interface SandboxMediaBridge {
  baseUrl: string;
  token: string;
  publicBasePath?: string;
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
      const maxOut = 22 * 1024 * 1024;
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
      ["exec", "-w", workdir, options.containerName, "/bin/bash", "-lc", input.command],
      timeoutMs,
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
      20_000,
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
      const res = await this.runDocker(
        [
          "exec",
          "-i",
          "-w",
          "/workspace",
          options.containerName,
          "patch",
          "-p0",
          "--forward",
          target,
        ],
        20_000,
        signal,
        Buffer.from(input.unifiedDiff, "utf8"),
      );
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
    if (bytes.length > 20 * 1024 * 1024) {
      throw new Error("文件超过 20MB 导入上限");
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
    if (bytes.length > 20 * 1024 * 1024) {
      throw new Error("文件超过 20MB 上传上限");
    }
    const fileName = input.fileName ?? (basename(cleanPath) || "output.bin");
    const mimeType = input.mimeType ?? guessMimeFromFileName(fileName);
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
    const uploaded = (await response.json()) as {
      mediaId: string;
      url?: string;
      fileName?: string;
      mimeType?: string;
      size?: number;
      kind?: string;
    };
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

export async function callSandboxMcp(
  client: DockerSandboxClient,
  options: SandboxOptions,
  name: SandboxToolName,
  rawArgs: unknown,
  signal?: AbortSignal,
  conversationKey?: string,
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
    sandboxHostExecName,
    { description: sandboxHostExecDescription, inputSchema: sandboxHostExecInput },
    async (args) => ({
      content: [
        { type: "text", text: JSON.stringify(await client.hostExec(args, options, signal)) },
      ],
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
    sandboxReadFileName,
    { description: sandboxReadFileDescription, inputSchema: sandboxReadFileInput },
    async (args) => ({
      content: [
        { type: "text", text: JSON.stringify(await client.readFile(args, options, signal)) },
      ],
    }),
  );
  server.registerTool(
    sandboxWriteFileName,
    { description: sandboxWriteFileDescription, inputSchema: sandboxWriteFileInput },
    async (args) => ({
      content: [
        { type: "text", text: JSON.stringify(await client.writeFile(args, options, signal)) },
      ],
    }),
  );
  server.registerTool(
    sandboxPatchFileName,
    { description: sandboxPatchFileDescription, inputSchema: sandboxPatchFileInput },
    async (args) => ({
      content: [
        { type: "text", text: JSON.stringify(await client.patchFile(args, options, signal)) },
      ],
    }),
  );
  server.registerTool(
    sandboxImportFileName,
    { description: sandboxImportFileDescription, inputSchema: sandboxImportFileInput },
    async (args) => ({
      content: [
        { type: "text", text: JSON.stringify(await client.importFile(args, options, signal)) },
      ],
    }),
  );
  server.registerTool(
    sandboxExportFileName,
    { description: sandboxExportFileDescription, inputSchema: sandboxExportFileInput },
    async (args) => ({
      content: [
        {
          type: "text",
          text: JSON.stringify(
            await client.exportFile(args, options, signal, fetch, conversationKey),
          ),
        },
      ],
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
  server.registerTool(
    sandboxGitPrepareName,
    { description: sandboxGitPrepareDescription, inputSchema: sandboxGitPrepareInput },
    async (args) => ({
      content: [
        { type: "text", text: JSON.stringify(await client.gitPrepare(args, options, signal)) },
      ],
    }),
  );
  server.registerTool(
    sandboxGitPrName,
    { description: sandboxGitPrDescription, inputSchema: sandboxGitPrInput },
    async (args) => ({
      content: [
        { type: "text", text: JSON.stringify(await client.gitPushAndPr(args, options, signal)) },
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
