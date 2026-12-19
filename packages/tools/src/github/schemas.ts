import { z } from "zod";

export const githubToolsets = ["repos", "search", "issues", "pull_requests", "actions"] as const;
export type GitHubToolset = (typeof githubToolsets)[number];

const ownerSlug = z
  .string()
  .trim()
  .min(1)
  .max(100)
  .regex(/^[A-Za-z0-9_.-]+$/, "必须是合法的 GitHub 组织/用户名");

const repoSlug = z
  .string()
  .trim()
  .min(1)
  .max(120)
  .regex(/^[A-Za-z0-9_.-]+$/, "必须是合法的 GitHub 仓库名");

const refSlug = z
  .string()
  .trim()
  .min(1)
  .max(120)
  .regex(/^[A-Za-z0-9_./-]+$/, "必须是合法的分支、Tag 或 SHA");

const repoPath = z
  .string()
  .trim()
  .max(400)
  .refine(
    (value) => !value.split("/").some((segment) => segment === ".."),
    "路径不能包含 .. 上级目录段",
  );

// --- repos toolset ---

export const githubListReposName = "github_list_repos";
export const githubListReposDescription =
  "列出指定 GitHub 组织或用户下的公开仓库列表（含仓库名、简介、语言、最近推送时间与链接）；拿到清单后可在同一轮并发调用 github_repo_commits / github_repo_info 等进一步深挖。";
export const githubListReposInput = z.strictObject({
  owner: ownerSlug.describe("GitHub 组织名或用户名，例如 ShirokaProject"),
  type: z.enum(["auto", "org", "user"]).optional().describe("默认 auto，先按组织查再回退个人"),
  limit: z.number().int().min(1).max(100).optional().describe("返回仓库数量上限，默认 50"),
});
export const githubListReposSchema = z.toJSONSchema(githubListReposInput, { io: "input" });

export const githubRepoInfoName = "github_repo_info";
export const githubRepoInfoDescription =
  "获取指定 GitHub 仓库的详细信息、语言分布与 README 内容摘要；若 README 提到 docs/ 或其他目录，可继续用 github_get_file_contents 阅读。";
export const githubRepoInfoInput = z.strictObject({
  owner: ownerSlug.describe("GitHub 组织名或用户名"),
  repo: repoSlug.describe("仓库名，例如 ShiroBot"),
  includeReadme: z.boolean().optional().describe("是否抓取 README，默认 true"),
});
export const githubRepoInfoSchema = z.toJSONSchema(githubRepoInfoInput, { io: "input" });

export const githubRepoDigestName = "github_repo_digest";
export const githubRepoDigestDescription =
  "单次并发拉取 GitHub 仓库高信号全景摘要（无 40 位哈希噪音）：含项目定位、语言占比、维护活跃度与近 7/30 天 commit 节奏、核心作者、最新 Release、README 标题大纲、关键入口文件与紧凑 ASCII 目录树。适合第一时间快速了解一个项目最近维护与整体架构。";
export const githubRepoDigestInput = z.strictObject({
  owner: ownerSlug.describe("GitHub 组织名或用户名"),
  repo: repoSlug.describe("仓库名"),
  recentCommits: z
    .number()
    .int()
    .min(5)
    .max(50)
    .optional()
    .describe("采样近期 commit 条数用于评估维护节奏，默认 15"),
  treeDepth: z
    .number()
    .int()
    .min(1)
    .max(3)
    .optional()
    .describe("ASCII 目录树展开深度（1–3），默认 2"),
});
export const githubRepoDigestSchema = z.toJSONSchema(githubRepoDigestInput, { io: "input" });

export const githubGetFileContentsName = "github_get_file_contents";
export const githubGetFileContentsDescription =
  "读取指定 GitHub 仓库的目录列表或文件内容（例如浏览根目录、docs/ 文档目录，或直接阅读 Markdown 文档与源码文件，支持按行范围分页读取；可在同一轮并发读取多份文档）。";
export const githubGetFileContentsInput = z.strictObject({
  owner: ownerSlug.describe("GitHub 组织名或用户名"),
  repo: repoSlug.describe("仓库名"),
  path: repoPath
    .optional()
    .describe("仓库内相对路径，留空或 '/' 表示根目录，例如 'docs' 或 'docs/guide.md'"),
  ref: refSlug.optional().describe("分支名、Tag 或 commit SHA，默认使用仓库默认分支"),
  startLine: z
    .number()
    .int()
    .min(1)
    .max(200_000)
    .optional()
    .describe("读取文件时的起始行号（从 1 开始），用于大文件分段阅读"),
  endLine: z
    .number()
    .int()
    .min(1)
    .max(200_000)
    .optional()
    .describe("读取文件时的结束行号（含），用于大文件分段阅读"),
});
export const githubGetFileContentsSchema = z.toJSONSchema(githubGetFileContentsInput, {
  io: "input",
});

export const githubListBranchesName = "github_list_branches";
export const githubListBranchesDescription =
  "列出指定 GitHub 仓库的分支列表、最新 commit SHA 与保护状态。";
export const githubListBranchesInput = z.strictObject({
  owner: ownerSlug.describe("GitHub 组织名或用户名"),
  repo: repoSlug.describe("仓库名"),
  limit: z.number().int().min(1).max(100).optional().describe("返回分支数量上限，默认 30"),
});
export const githubListBranchesSchema = z.toJSONSchema(githubListBranchesInput, { io: "input" });

export const githubRepoCommitsName = "github_repo_commits";
export const githubRepoCommitsDescription =
  "分页拉取指定 GitHub 仓库的 commit 记录（支持翻页，单次硬上限 500 条），并返回精确的提交者统计、最近提交时间与提交频率汇总。";
export const githubRepoCommitsInput = z.strictObject({
  owner: ownerSlug.describe("GitHub 组织名或用户名"),
  repo: repoSlug.describe("仓库名"),
  branch: refSlug.optional().describe("分支名或 SHA，默认使用默认分支"),
  since: z.string().trim().min(10).max(30).optional().describe("起始时间（YYYY-MM-DD 或 ISO8601）"),
  until: z.string().trim().min(10).max(30).optional().describe("结束时间（YYYY-MM-DD 或 ISO8601）"),
  maxCommits: z
    .number()
    .int()
    .min(1)
    .max(500)
    .optional()
    .describe("最多拉取的 commit 条数（硬上限 500），默认 100"),
});
export const githubRepoCommitsSchema = z.toJSONSchema(githubRepoCommitsInput, { io: "input" });

export const githubGetCommitName = "github_get_commit";
export const githubGetCommitDescription =
  "查看指定 commit 的完整提交信息、增删行数统计与改动文件列表（含可选精简 diff 片段）。";
export const githubGetCommitInput = z.strictObject({
  owner: ownerSlug.describe("GitHub 组织名或用户名"),
  repo: repoSlug.describe("仓库名"),
  sha: refSlug.describe("commit SHA 或分支/Tag 名"),
  includePatch: z.boolean().optional().describe("是否返回单文件精简 diff，默认 true"),
});
export const githubGetCommitSchema = z.toJSONSchema(githubGetCommitInput, { io: "input" });

export const githubListReleasesName = "github_list_releases";
export const githubListReleasesDescription =
  "列出指定 GitHub 仓库的 Release 发布记录、版本号、发布时间、本页完整更新日志与附件列表。hasMore 表示仍有未读页，核对文字可按 releases[i].body 读取。";
export const githubListReleasesInput = z.strictObject({
  owner: ownerSlug.describe("GitHub 组织名或用户名"),
  repo: repoSlug.describe("仓库名"),
  limit: z.number().int().min(1).max(30).optional().describe("返回 Release 数量上限，默认 10"),
});
export const githubListReleasesSchema = z.toJSONSchema(githubListReleasesInput, { io: "input" });

// --- search toolset ---

export const githubSearchRepositoriesName = "github_search_repositories";
export const githubSearchRepositoriesDescription =
  "按功能、主题或组织浅查候选仓库。优先用核心关键词或 topic: 标签，可加 archived:false 和按 stars 排序；避免把待核实的部署、功能或维护条件全部写成必匹配关键词。已有想到的候选可用 repo:owner/name 确认入口。项目比较时，把查到的 owner/repo 交给 Dig 查详情与维护。";
export const githubSearchRepositoriesInput = z.strictObject({
  query: z.string().trim().min(1).max(256).describe("GitHub 仓库搜索查询语句"),
  sort: z
    .enum(["stars", "forks", "updated"])
    .optional()
    .describe("排序方式，默认按相关性（best match）"),
  limit: z.number().int().min(1).max(30).optional().describe("返回数量上限，默认 10"),
});
export const githubSearchRepositoriesSchema = z.toJSONSchema(githubSearchRepositoriesInput, {
  io: "input",
});

export const githubSearchCodeName = "github_search_code";
export const githubSearchCodeDescription =
  "在 GitHub 组织、仓库或全站按代码或文档关键词检索匹配文件路径（建议限定 repo:owner/name 或 org:name；需要配置 GitHub Token）。";
export const githubSearchCodeInput = z.strictObject({
  query: z
    .string()
    .trim()
    .min(1)
    .max(256)
    .describe("GitHub 代码搜索语句，例如 'repo:ShirokaProject/ShiroBot plugin'"),
  limit: z.number().int().min(1).max(30).optional().describe("返回数量上限，默认 10"),
});
export const githubSearchCodeSchema = z.toJSONSchema(githubSearchCodeInput, { io: "input" });

// --- issues toolset ---

export const githubListIssuesName = "github_list_issues";
export const githubListIssuesDescription =
  "列出指定 GitHub 仓库的 Issue 列表（自动排除 PR），支持按状态、标签与排序筛选。";
export const githubListIssuesInput = z.strictObject({
  owner: ownerSlug.describe("GitHub 组织名或用户名"),
  repo: repoSlug.describe("仓库名"),
  state: z.enum(["open", "closed", "all"]).optional().describe("Issue 状态，默认 open"),
  labels: z.string().trim().max(200).optional().describe("按标签筛选，多个用英文逗号分隔"),
  sort: z.enum(["created", "updated", "comments"]).optional().describe("排序字段，默认 updated"),
  limit: z.number().int().min(1).max(50).optional().describe("返回数量上限，默认 20"),
});
export const githubListIssuesSchema = z.toJSONSchema(githubListIssuesInput, { io: "input" });

export const githubGetIssueName = "github_get_issue";
export const githubGetIssueDescription = "获取指定 GitHub Issue 的完整正文、标签、状态与评论列表。";
export const githubGetIssueInput = z.strictObject({
  owner: ownerSlug.describe("GitHub 组织名或用户名"),
  repo: repoSlug.describe("仓库名"),
  issueNumber: z.number().int().min(1).describe("Issue 编号"),
  includeComments: z.boolean().optional().describe("是否附带评论列表（最多 20 条），默认 true"),
});
export const githubGetIssueSchema = z.toJSONSchema(githubGetIssueInput, { io: "input" });

// --- pull_requests toolset ---

export const githubListPullRequestsName = "github_list_pull_requests";
export const githubListPullRequestsDescription =
  "列出指定 GitHub 仓库的 Pull Request 列表，支持按状态、目标分支与排序筛选。";
export const githubListPullRequestsInput = z.strictObject({
  owner: ownerSlug.describe("GitHub 组织名或用户名"),
  repo: repoSlug.describe("仓库名"),
  state: z.enum(["open", "closed", "all"]).optional().describe("PR 状态，默认 open"),
  base: refSlug.optional().describe("按目标分支筛选，例如 main"),
  sort: z.enum(["created", "updated", "popularity"]).optional().describe("排序方式，默认 updated"),
  limit: z.number().int().min(1).max(50).optional().describe("返回数量上限，默认 20"),
});
export const githubListPullRequestsSchema = z.toJSONSchema(githubListPullRequestsInput, {
  io: "input",
});

export const githubGetPullRequestName = "github_get_pull_request";
export const githubGetPullRequestDescription =
  "获取指定 Pull Request 的详情、分支流向、改动文件列表、精简代码 diff（patch）与评论摘要。";
export const githubGetPullRequestInput = z.strictObject({
  owner: ownerSlug.describe("GitHub 组织名或用户名"),
  repo: repoSlug.describe("仓库名"),
  pullNumber: z.number().int().min(1).describe("PR 编号"),
  includeFiles: z.boolean().optional().describe("是否附带改动文件列表（最多 40 个），默认 true"),
  includePatch: z.boolean().optional().describe("是否附带单文件精简 diff（patch），默认 true"),
  includeComments: z.boolean().optional().describe("是否附带 PR 评论（最多 20 条），默认 true"),
});
export const githubGetPullRequestSchema = z.toJSONSchema(githubGetPullRequestInput, {
  io: "input",
});

// --- actions toolset ---

export const githubListWorkflowsName = "github_list_workflows";
export const githubListWorkflowsDescription =
  "列出指定 GitHub 仓库的 GitHub Actions 工作流定义（ID、名称、文件路径与启用状态）。";
export const githubListWorkflowsInput = z.strictObject({
  owner: ownerSlug.describe("GitHub 组织名或用户名"),
  repo: repoSlug.describe("仓库名"),
  limit: z.number().int().min(1).max(50).optional().describe("返回数量上限，默认 30"),
});
export const githubListWorkflowsSchema = z.toJSONSchema(githubListWorkflowsInput, { io: "input" });

export const githubListWorkflowRunsName = "github_list_workflow_runs";
export const githubListWorkflowRunsDescription =
  "查看指定 GitHub 仓库最近的 GitHub Actions 工作流运行记录（状态、结论、触发分支与耗时）。";
export const githubListWorkflowRunsInput = z.strictObject({
  owner: ownerSlug.describe("GitHub 组织名或用户名"),
  repo: repoSlug.describe("仓库名"),
  workflowId: z
    .string()
    .trim()
    .min(1)
    .max(120)
    .optional()
    .describe("可选：指定工作流 ID 或文件名（如 ci.yml）"),
  branch: refSlug.optional().describe("可选：按分支筛选"),
  status: z
    .enum(["completed", "in_progress", "queued", "failure", "success", "cancelled"])
    .optional()
    .describe("可选：按运行状态或结论筛选"),
  limit: z.number().int().min(1).max(30).optional().describe("返回数量上限，默认 15"),
});
export const githubListWorkflowRunsSchema = z.toJSONSchema(githubListWorkflowRunsInput, {
  io: "input",
});

export const githubToolNames = [
  githubListReposName,
  githubRepoInfoName,
  githubRepoDigestName,
  githubGetFileContentsName,
  githubListBranchesName,
  githubRepoCommitsName,
  githubGetCommitName,
  githubListReleasesName,
  githubSearchRepositoriesName,
  githubSearchCodeName,
  githubListIssuesName,
  githubGetIssueName,
  githubListPullRequestsName,
  githubGetPullRequestName,
  githubListWorkflowsName,
  githubListWorkflowRunsName,
] as const;

export type GitHubToolName = (typeof githubToolNames)[number];

export interface GitHubToolSpec {
  name: GitHubToolName;
  toolset: GitHubToolset;
  description: string;
  schema: Record<string, unknown>;
  validate: (input: unknown) => unknown;
  timeoutMs: number;
}

function stripSchemaMeta(raw: Record<string, unknown>): Record<string, unknown> {
  const { $schema: _, ...rest } = raw;
  return rest;
}

export const githubToolSpecs: readonly GitHubToolSpec[] = [
  {
    name: githubListReposName,
    toolset: "repos",
    description: githubListReposDescription,
    schema: stripSchemaMeta(githubListReposSchema),
    validate: (input) => githubListReposInput.parse(input),
    timeoutMs: 15_000,
  },
  {
    name: githubRepoInfoName,
    toolset: "repos",
    description: githubRepoInfoDescription,
    schema: stripSchemaMeta(githubRepoInfoSchema),
    validate: (input) => githubRepoInfoInput.parse(input),
    timeoutMs: 18_000,
  },
  {
    name: githubRepoDigestName,
    toolset: "repos",
    description: githubRepoDigestDescription,
    schema: stripSchemaMeta(githubRepoDigestSchema),
    validate: (input) => githubRepoDigestInput.parse(input),
    timeoutMs: 22_000,
  },
  {
    name: githubGetFileContentsName,
    toolset: "repos",
    description: githubGetFileContentsDescription,
    schema: stripSchemaMeta(githubGetFileContentsSchema),
    validate: (input) => githubGetFileContentsInput.parse(input),
    timeoutMs: 18_000,
  },
  {
    name: githubListBranchesName,
    toolset: "repos",
    description: githubListBranchesDescription,
    schema: stripSchemaMeta(githubListBranchesSchema),
    validate: (input) => githubListBranchesInput.parse(input),
    timeoutMs: 15_000,
  },
  {
    name: githubRepoCommitsName,
    toolset: "repos",
    description: githubRepoCommitsDescription,
    schema: stripSchemaMeta(githubRepoCommitsSchema),
    validate: (input) => githubRepoCommitsInput.parse(input),
    timeoutMs: 35_000,
  },
  {
    name: githubGetCommitName,
    toolset: "repos",
    description: githubGetCommitDescription,
    schema: stripSchemaMeta(githubGetCommitSchema),
    validate: (input) => githubGetCommitInput.parse(input),
    timeoutMs: 18_000,
  },
  {
    name: githubListReleasesName,
    toolset: "repos",
    description: githubListReleasesDescription,
    schema: stripSchemaMeta(githubListReleasesSchema),
    validate: (input) => githubListReleasesInput.parse(input),
    timeoutMs: 15_000,
  },
  {
    name: githubSearchRepositoriesName,
    toolset: "search",
    description: githubSearchRepositoriesDescription,
    schema: stripSchemaMeta(githubSearchRepositoriesSchema),
    validate: (input) => githubSearchRepositoriesInput.parse(input),
    timeoutMs: 15_000,
  },
  {
    name: githubSearchCodeName,
    toolset: "search",
    description: githubSearchCodeDescription,
    schema: stripSchemaMeta(githubSearchCodeSchema),
    validate: (input) => githubSearchCodeInput.parse(input),
    timeoutMs: 18_000,
  },
  {
    name: githubListIssuesName,
    toolset: "issues",
    description: githubListIssuesDescription,
    schema: stripSchemaMeta(githubListIssuesSchema),
    validate: (input) => githubListIssuesInput.parse(input),
    timeoutMs: 15_000,
  },
  {
    name: githubGetIssueName,
    toolset: "issues",
    description: githubGetIssueDescription,
    schema: stripSchemaMeta(githubGetIssueSchema),
    validate: (input) => githubGetIssueInput.parse(input),
    timeoutMs: 18_000,
  },
  {
    name: githubListPullRequestsName,
    toolset: "pull_requests",
    description: githubListPullRequestsDescription,
    schema: stripSchemaMeta(githubListPullRequestsSchema),
    validate: (input) => githubListPullRequestsInput.parse(input),
    timeoutMs: 15_000,
  },
  {
    name: githubGetPullRequestName,
    toolset: "pull_requests",
    description: githubGetPullRequestDescription,
    schema: stripSchemaMeta(githubGetPullRequestSchema),
    validate: (input) => githubGetPullRequestInput.parse(input),
    timeoutMs: 20_000,
  },
  {
    name: githubListWorkflowsName,
    toolset: "actions",
    description: githubListWorkflowsDescription,
    schema: stripSchemaMeta(githubListWorkflowsSchema),
    validate: (input) => githubListWorkflowsInput.parse(input),
    timeoutMs: 15_000,
  },
  {
    name: githubListWorkflowRunsName,
    toolset: "actions",
    description: githubListWorkflowRunsDescription,
    schema: stripSchemaMeta(githubListWorkflowRunsSchema),
    validate: (input) => githubListWorkflowRunsInput.parse(input),
    timeoutMs: 15_000,
  },
];
