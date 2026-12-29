import { z } from "zod";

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
    "必须是工作区（/workspace）下的相对路径且不能包含 ..",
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
    .describe("可选：/workspace 下的相对子目录，例如 'my-project'，默认 /workspace"),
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
    .describe("可选：工作目录下的相对子目录，例如 'my-project'，默认工作区根目录"),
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
  "查看工作区/沙箱运行模式、已检测到的命令 commands 与已缓存的 git 仓库清单（目录名、remoteUrl、分支和最新 commit）。当用户问到 GitHub 仓库的提交历史、近期 diff、代码结构或文件修改时，先调用它确认是否已在本地工作区缓存；未缓存时用 sandbox_git_prepare 拉取或同步到本地工作目录分析。";
export const sandboxStatusInput = z.strictObject({});
export const sandboxStatusSchema = (() => {
  const { $schema: _, ...rest } = z.toJSONSchema(sandboxStatusInput, { io: "input" });
  return rest;
})();

export const sandboxRepoTopologyName = "sandbox_repo_topology";
export const sandboxRepoTopologyDescription =
  "对 Alpine 沙箱 /workspace 内的现有项目目录一键生成结构化拓扑报告：包含去噪目录节点树、.NET/Node/Go/Rust/Python 模块清单与内部依赖边、工程卫生与 CI/CD/测试摘要（hygiene: License/Security/Contributing/CI workflows 触发器与测试/发版/安全扫描标记/测试目录与数量/依赖自动化/锁文件/二进制产物）、Mermaid 依赖拓扑图、语言统计、核心文档与入口文件清单。适合在 git clone 后第一时间建立项目全局与质量认知。";
export const sandboxRepoTopologyInput = z.strictObject({
  cwd: relativeCwd.describe("必填：/workspace 下的相对项目目录，例如 'my-project'"),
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

export const sandboxCallGraphName = "sandbox_call_graph";
export const sandboxCallGraphDescription =
  "快速生成本地工作区项目的静态 ASCII 调用链与模块导入依赖图（支持 TS/JS、C#、Python、Go、Rust）：可按入口文件（entry）追踪模块调用/依赖链并识别高扇入核心文件，或按函数/类/方法名（symbol）双向追踪上游调用者与下游被调链（带 file:line 锚点）。";
export const sandboxCallGraphInput = z.strictObject({
  cwd: relativeCwd.describe("必填：工作区下的相对项目目录，例如 'my-project'"),
  entry: relativeCwd
    .optional()
    .describe("可选：模块导入链的起点文件（留空则自动识别项目入口文件）"),
  symbol: z
    .string()
    .trim()
    .min(1)
    .max(120)
    .optional()
    .describe("可选：按函数/方法/类名追踪静态 ASCII 调用链（优先级高于 entry）"),
  direction: z
    .enum(["downstream", "upstream", "both"])
    .default("downstream")
    .describe("追踪方向：downstream（下游被调/依赖，默认）、upstream（上游调用者）、both（双向）"),
  maxDepth: z.number().int().min(1).max(5).default(3).describe("展开深度（1–5），默认 3"),
  maxNodes: z.number().int().min(8).max(60).default(28).describe("最多展示节点数（8–60），默认 28"),
});
export const sandboxCallGraphSchema = (() => {
  const { $schema: _, ...rest } = z.toJSONSchema(sandboxCallGraphInput, { io: "input" });
  return rest;
})();

export const sandboxRenderDiagramName = "sandbox_render_diagram";
export const sandboxRenderDiagramDescription =
  "使用 ELK.js（自动分层正交布线）+ Skia（@napi-rs/canvas）在工作区/沙箱中渲染高清 PNG 架构图与调用链图（免 Chromium，默认亮色主题对齐前端 tokens.css，原生支持中文、file:line 锚点、跨语言 signature、↓in ↑out 扇入/扇出收束标记与等宽代码块）。无 groups 时为左目录树+右调用链+源码卡片；传入 groups 时切换为分组全景架构视图，支持每组独立设置 direction（TB 递进调用 / LR 平行并列）。生成后可调 sandbox_export_file(kind='image', sendToChat=true) 发回当前会话/连接器。";
export const sandboxRenderDiagramInput = z.strictObject({
  outputPath: relativeCwd
    .min(1)
    .default("outputs/architecture.png")
    .describe("相对工作区的输出路径（建议 outputs/*.png），如 'outputs/architecture.png'"),
  title: z.string().trim().min(1).max(120).describe("图表主标题"),
  subtitle: z.string().trim().max(200).optional().describe("可选副标题或数据口径说明"),
  direction: z
    .enum(["LR", "TB"])
    .default("LR")
    .describe("布局方向：LR（从左到右，默认）或 TB（从上到下）"),
  theme: z
    .enum(["dark", "light"])
    .default("light")
    .describe("主题：light（亮色，默认，对齐 tokens.css paper 表面）或 dark（深灰）"),
  layout: z
    .enum(["auto", "tree", "architecture"])
    .default("auto")
    .describe(
      "布局模式：auto（有 groups 时走分层子系统架构，否则走左树+右调用链+源码）、tree（强制左目录树+右调用链+源码）、architecture（强制分层子系统架构图）",
    ),
  groups: z
    .array(
      z.strictObject({
        id: z.string().trim().min(1).max(80),
        label: z
          .string()
          .trim()
          .min(1)
          .max(80)
          .describe("子系统名称，如 FRONTEND / CONSOLE、AGENT RUNTIME"),
        sublabel: z
          .string()
          .trim()
          .max(120)
          .optional()
          .describe("可选目录范围，如 frontends/console/"),
        direction: z
          .enum(["LR", "TB"])
          .optional()
          .describe(
            "可选：组内布局方向。TB 表示递进调用（默认跟随全局），LR 表示平行/横向展开（如多个平级 Provider 或工具）",
          ),
        nodeIds: z.array(z.string().trim().min(1).max(80)).min(1).max(16),
      }),
    )
    .max(8)
    .optional()
    .describe(
      "可选：传入后切换为子系统分组全景架构视图（前后端、运行时、模型工具、持久化分区展示）",
    ),
  nodes: z
    .array(
      z.strictObject({
        id: z.string().trim().min(1).max(80),
        label: z.string().trim().min(1).max(80),
        kind: z
          .enum(["fn", "class", "method", "interface", "type", "const", "module", "file"])
          .optional()
          .describe(
            "可选（推荐填写）：符号/节点类型，如 fn、class、method、interface、type、const、module、file",
          ),
        signature: z
          .string()
          .trim()
          .max(160)
          .optional()
          .describe(
            "可选（推荐填写）：跨语言参数与返回类型签名，如 TS '(req: ModelRequest) => CompiledFrame'、C# 'Task<Result> ParseAsync(string url)'、Python '(x: str) -> None'",
          ),
        sublabel: z
          .string()
          .trim()
          .max(240)
          .optional()
          .describe("可选：节点职责说明/摘要短句（不要传 summary 字段，请用 sublabel）"),
        location: z
          .string()
          .trim()
          .max(120)
          .optional()
          .describe("可选：源码位置，如 packages/models/src/cache.ts:38"),
        code: z
          .string()
          .trim()
          .max(600)
          .optional()
          .describe("可选：1–5 行关键代码片段（等宽代码块展示）"),
        tag: z.string().trim().max(32).optional(),
        role: z.enum(["entry", "hub", "module", "shared", "default"]).optional(),
      }),
    )
    .min(1)
    .max(60)
    .describe("节点列表（建议 4–30 个以保持清晰可读）"),
  edges: z
    .array(
      z.strictObject({
        from: z.string().trim().min(1).max(80),
        to: z.string().trim().min(1).max(80),
        label: z.string().trim().max(40).optional(),
      }),
    )
    .max(120)
    .default([])
    .describe("有向边列表"),
});
export const sandboxRenderDiagramSchema = (() => {
  const { $schema: _, ...rest } = z.toJSONSchema(sandboxRenderDiagramInput, { io: "input" });
  return rest;
})();

export const sandboxCodeInspectName = "sandbox_code_inspect";
export const sandboxCodeInspectDescription =
  "基于上游 TypeScript 编译器与 Tree-sitter WASM（首版支持 TypeScript/JavaScript 与 C#，可按语言扩展）对沙箱 /workspace 里的项目做 AST 符号与结构分析：支持 largest_symbols（类/接口/record/函数按行数体积排行，如查找哪个类体积最大）、outline（文件符号大纲）、find_symbol（查找定义位置与行数）、references（全仓引用频次与热点文件）。";
export const sandboxCodeInspectInput = z.strictObject({
  cwd: relativeCwd.describe("必填：/workspace 下的相对项目目录，例如 'my-project'"),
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
  "直接基于工作区本地 .git 分析完整历史与代码 Diff（检测到浅克隆时自动 unshallow，无需 Docker 也不消耗 GitHub API）：项目评估首选 profile（阶段提交、逐月普通/合并提交、贡献身份、busFactor 贡献集中度、maintenance 近30/90/180天提交/活跃作者/最长间隔/合并比/recentTags、recentFocus 近期提交前缀/高频目录/Merge PR 主线），支持 overview（最早维护时间与总览）、recent_commits（近期 commit 精确时间戳含时区、改动文件统计与时段分布）、diff（指定提交或范围的真实代码改动与提交时间）、authors（贡献者排行）、activity（按月提交频率）、hotspots（高频改动文件）、file_history（单文件演进历史）。";
export const sandboxGitInsightsInput = z.strictObject({
  cwd: relativeCwd.describe("必填：工作区下的相对 git 仓库目录，例如 'my-project'"),
  action: z
    .enum([
      "profile",
      "overview",
      "recent_commits",
      "diff",
      "authors",
      "activity",
      "hotspots",
      "file_history",
    ])
    .default("overview")
    .describe(
      "分析动作：profile（项目演进与月表）、overview（最早维护时间与总览）、recent_commits（近期提交精确时间与改动统计）、diff（近期或指定 ref 的真实代码 diff）、authors（贡献者排行）、activity（按月活跃度）、hotspots（热点文件）、file_history（单文件演进历史）",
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
  includeEmail: z
    .boolean()
    .optional()
    .describe("可选：是否包含提交者邮箱字段，默认省略以节省上下文"),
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
  "从当前连接器下载用户发送的附件/文件到工作区目录中，便于直接查看、分析、打补丁或运行脚本。";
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
  "将工作区中修改或生成的文件上传到当前连接器，默认直接发送到当前会话（sendToChat=true），并返回 mediaId 与下载链接。提示：发图片（kind='image'）仅支持 PNG/JPG/GIF/WEBP（SVG 可先转 PNG 再用 kind='image'，或直接用 kind='file' 发送）。";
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
  cwd: relativeCwd.min(1).describe("必填：/workspace 下的相对项目目录，例如 'my-project'"),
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

export const sandboxExtractArchiveName = "sandbox_extract_archive";
export const sandboxExtractArchiveDescription =
  "将已有压缩包解压到工作区全新目录。支持 ZIP、TAR、tar.gz、tar.bz2、tar.xz、7z、RAR。只传相对 path；返回 directory 和文件清单。不支持密码、分卷、链接。";
export const sandboxExtractArchiveInput = z.strictObject({
  path: relativeCwd
    .min(1)
    .refine(
      (value) =>
        !value.includes(":") &&
        !value.includes("\0") &&
        /\.(?:zip|tar|tgz|tbz2?|txz|tar\.(?:gz|bz2|xz)|7z|rar)$/i.test(value),
      "需要工作区内的 ZIP、TAR、7z 或 RAR 路径",
    ),
});
const { $schema: _archiveSchema, ...sandboxExtractArchiveSchema } = z.toJSONSchema(
  sandboxExtractArchiveInput,
  { io: "input" },
);

export const sandboxGrepName = "sandbox_grep";
export const sandboxGrepDescription =
  "在本地工作区目录（或单个文件）中高速全文/正则检索代码与文本（git 仓库优先走 git grep，自动遵守 .gitignore，毫秒级返回可直接传给 sandbox_read_file / sandbox_read_files 的工作区相对路径 file:line 命中）。查常量、函数、权限校验、报错处理等分散在全仓的位置时，先用它一次定位，再批量精读，勿盲翻单文件。";
export const sandboxGrepInput = z.strictObject({
  cwd: relativeCwd.describe("必填：工作区下的相对目录或单个文件路径，例如 'my-project'"),
  pattern: z.string().trim().min(1).max(400).describe("要检索的关键词或正则表达式"),
  regex: z.boolean().default(false).describe("是否按正则表达式匹配，默认 false（字面量）"),
  ignoreCase: z.boolean().default(true).describe("是否忽略大小写，默认 true"),
  glob: z
    .string()
    .trim()
    .min(1)
    .max(120)
    .optional()
    .describe("可选：限定文件通配符，如 '*.ts'、'*.cs' 或 'packages/**'"),
  contextLines: z
    .number()
    .int()
    .min(0)
    .max(3)
    .default(0)
    .describe("每条命中前后附带上下文行数（0–3），默认 0"),
  maxMatches: z
    .number()
    .int()
    .min(1)
    .max(100)
    .default(30)
    .describe("最多返回命中条数（1–100），默认 30"),
});
export const sandboxGrepSchema = (() => {
  const { $schema: _, ...rest } = z.toJSONSchema(sandboxGrepInput, { io: "input" });
  return rest;
})();

export const sandboxReadFilesName = "sandbox_read_files";
export const sandboxReadFilesDescription =
  "单次批量读取本地工作区 1–10 个文件的指定行段（带行号），适合在 sandbox_grep / sandbox_repo_topology 定位后一次拉齐多个核心源码片段，大幅减少工具往返轮次；单个文件缺失不会中断整批读取。";
export const sandboxReadFilesInput = z.strictObject({
  cwd: relativeCwd
    .optional()
    .describe("可选：公共相对项目目录前缀，如 'my-project'；未传时 files[].path 需相对工作区根"),
  files: z
    .array(
      z.strictObject({
        path: relativeCwd.min(1).describe("文件路径（相对 cwd 或工作区根）"),
        startLine: z.number().int().min(1).optional().describe("起始行号（1 起），默认 1"),
        endLine: z.number().int().min(1).optional().describe("结束行号（含），建议单段 ≤200 行"),
      }),
    )
    .min(1)
    .max(10)
    .describe("要批量读取的 1–10 个文件切片"),
});
export const sandboxReadFilesSchema = (() => {
  const { $schema: _, ...rest } = z.toJSONSchema(sandboxReadFilesInput, { io: "input" });
  return rest;
})();

export const sandboxToolNames = [
  sandboxExtractArchiveName,
  sandboxExecName,
  sandboxHostExecName,
  sandboxStatusName,
  sandboxGrepName,
  sandboxReadFileName,
  sandboxReadFilesName,
  sandboxWriteFileName,
  sandboxPatchFileName,
  sandboxImportFileName,
  sandboxExportFileName,
  sandboxRepoTopologyName,
  sandboxCallGraphName,
  sandboxRenderDiagramName,
  sandboxCodeInspectName,
  sandboxGitInsightsName,
  sandboxGitPrepareName,
  sandboxGitPrName,
] as const;
export type SandboxToolName = (typeof sandboxToolNames)[number];

export interface SandboxToolSpec {
  readonly name: SandboxToolName;
  readonly description: string;
  readonly schema: Record<string, unknown>;
  readonly parse: (input: unknown) => unknown;
}

// Accept the virtual prefix printed by sandbox_status. Never translate host paths or
// resolve "..". The original strict schemas must still validate the normalized input.
function workspaceArgs(input: unknown, readFile = false): unknown {
  if (!input || typeof input !== "object" || Array.isArray(input)) return input;
  const args = input as Record<string, unknown>;
  if (args.branch !== undefined) return input;
  const { cwd, maxLines, maxChars, ...rest } = args;
  const directory = typeof cwd === "string" ? cwd.replace(/^\/workspace\/(?=.)/, "") : cwd;
  if (!readFile) {
    const normalized: Record<string, unknown> =
      cwd === undefined ? { ...args } : { ...rest, cwd: directory };
    if (typeof normalized.maxMatches === "number" && Number.isFinite(normalized.maxMatches)) {
      normalized.maxMatches = Math.min(100, Math.max(1, Math.round(normalized.maxMatches)));
    }
    if (typeof normalized.contextLines === "number" && Number.isFinite(normalized.contextLines)) {
      normalized.contextLines = Math.min(3, Math.max(0, Math.round(normalized.contextLines)));
    }
    if (Array.isArray(normalized.files)) {
      normalized.files = normalized.files.map((item) => {
        if (!item || typeof item !== "object" || Array.isArray(item)) return item;
        const entry = item as Record<string, unknown>;
        const { maxLines: itemMaxLines, maxChars: itemMaxChars, ...entryRest } = entry;
        const cleanPath =
          typeof entry.path === "string" ? entry.path.replace(/^\/workspace\//, "") : entry.path;
        const out: Record<string, unknown> = { ...entryRest, path: cleanPath };
        const effectiveMaxLines =
          typeof itemMaxLines === "number" && Number.isFinite(itemMaxLines) && itemMaxLines >= 1
            ? Math.floor(itemMaxLines)
            : typeof itemMaxChars === "number" && Number.isFinite(itemMaxChars) && itemMaxChars >= 1
              ? Math.max(20, Math.ceil(itemMaxChars / 80))
              : undefined;
        if (out.endLine === undefined && effectiveMaxLines !== undefined) {
          const start =
            typeof out.startLine === "number" &&
            Number.isFinite(out.startLine) &&
            out.startLine >= 1
              ? Math.floor(out.startLine)
              : 1;
          out.endLine = start + effectiveMaxLines - 1;
        }
        return out;
      });
    }
    return normalized;
  }
  if (typeof args.path !== "string") return input;
  const normalizedRead: Record<string, unknown> = { ...rest };
  const effectiveReadMaxLines =
    typeof maxLines === "number" && Number.isFinite(maxLines) && maxLines >= 1
      ? Math.floor(maxLines)
      : typeof maxChars === "number" && Number.isFinite(maxChars) && maxChars >= 1
        ? Math.max(20, Math.ceil(maxChars / 80))
        : undefined;
  if (normalizedRead.endLine === undefined && effectiveReadMaxLines !== undefined) {
    const start =
      typeof normalizedRead.startLine === "number" &&
      Number.isFinite(normalizedRead.startLine) &&
      normalizedRead.startLine >= 1
        ? Math.floor(normalizedRead.startLine)
        : 1;
    normalizedRead.endLine = start + effectiveReadMaxLines - 1;
  }
  if (cwd === undefined) {
    return { ...normalizedRead, path: args.path.replace(/^\/workspace\//, "") };
  }
  const base = relativeCwd.min(1).parse(directory);
  const file = relativeCwd.min(1).parse(args.path);
  return { ...normalizedRead, path: base + "/" + file };
}

export const sandboxToolSpecs: readonly SandboxToolSpec[] = [
  {
    name: sandboxExtractArchiveName,
    description: sandboxExtractArchiveDescription,
    schema: sandboxExtractArchiveSchema,
    parse: (input) => sandboxExtractArchiveInput.parse(input),
  },
  {
    name: sandboxExecName,
    description: sandboxExecDescription,
    schema: sandboxExecSchema,
    parse: (input) => sandboxExecInput.parse(input),
  },
  {
    name: sandboxHostExecName,
    description: sandboxHostExecDescription,
    schema: sandboxHostExecSchema,
    parse: (input) => sandboxHostExecInput.parse(input),
  },
  {
    name: sandboxStatusName,
    description: sandboxStatusDescription,
    schema: sandboxStatusSchema,
    parse: (input) => sandboxStatusInput.parse(input),
  },
  {
    name: sandboxGrepName,
    description: sandboxGrepDescription,
    schema: sandboxGrepSchema,
    parse: (input) => sandboxGrepInput.parse(workspaceArgs(input)),
  },
  {
    name: sandboxReadFileName,
    description: sandboxReadFileDescription,
    schema: sandboxReadFileSchema,
    parse: (input) => sandboxReadFileInput.parse(workspaceArgs(input, true)),
  },
  {
    name: sandboxReadFilesName,
    description: sandboxReadFilesDescription,
    schema: sandboxReadFilesSchema,
    parse: (input) => sandboxReadFilesInput.parse(workspaceArgs(input)),
  },
  {
    name: sandboxWriteFileName,
    description: sandboxWriteFileDescription,
    schema: sandboxWriteFileSchema,
    parse: (input) => sandboxWriteFileInput.parse(input),
  },
  {
    name: sandboxPatchFileName,
    description: sandboxPatchFileDescription,
    schema: sandboxPatchFileSchema,
    parse: (input) => sandboxPatchFileInput.parse(input),
  },
  {
    name: sandboxImportFileName,
    description: sandboxImportFileDescription,
    schema: sandboxImportFileSchema,
    parse: (input) => sandboxImportFileInput.parse(input),
  },
  {
    name: sandboxExportFileName,
    description: sandboxExportFileDescription,
    schema: sandboxExportFileSchema,
    parse: (input) => sandboxExportFileInput.parse(input),
  },
  {
    name: sandboxRepoTopologyName,
    description: sandboxRepoTopologyDescription,
    schema: sandboxRepoTopologySchema,
    parse: (input) => sandboxRepoTopologyInput.parse(workspaceArgs(input)),
  },
  {
    name: sandboxCallGraphName,
    description: sandboxCallGraphDescription,
    schema: sandboxCallGraphSchema,
    parse: (input) => sandboxCallGraphInput.parse(workspaceArgs(input)),
  },
  {
    name: sandboxRenderDiagramName,
    description: sandboxRenderDiagramDescription,
    schema: sandboxRenderDiagramSchema,
    parse: (input) => sandboxRenderDiagramInput.parse(input),
  },
  {
    name: sandboxCodeInspectName,
    description: sandboxCodeInspectDescription,
    schema: sandboxCodeInspectSchema,
    parse: (input) => sandboxCodeInspectInput.parse(workspaceArgs(input)),
  },
  {
    name: sandboxGitInsightsName,
    description: sandboxGitInsightsDescription,
    schema: sandboxGitInsightsSchema,
    parse: (input) => sandboxGitInsightsInput.parse(workspaceArgs(input)),
  },
  {
    name: sandboxGitPrepareName,
    description: sandboxGitPrepareDescription,
    schema: sandboxGitPrepareSchema,
    parse: (input) => sandboxGitPrepareInput.parse(workspaceArgs(input)),
  },
  {
    name: sandboxGitPrName,
    description: sandboxGitPrDescription,
    schema: sandboxGitPrSchema,
    parse: (input) => sandboxGitPrInput.parse(input),
  },
];
