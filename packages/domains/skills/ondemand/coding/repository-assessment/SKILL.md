---
name: repository-assessment
kind: ondemand
resumeHint: 复用 cwd 与 HEAD，历史用一次 profile（含 maintenance / busFactor / recentFocus），结构与 CI/测试用一次 repo_topology（含 hygiene）。
agents: [coding.specialist]
title: 仓库评估与历史复用
description: 快速了解仓库全貌：一次 tool_exec 并发采集 git_insights(profile)、repo_topology(含 hygiene/CI/测试)、README 与按需 recent_commits，以客观事实和 Markdown 高密度表格呈现给用户自行判断。
---

普通评估争取 **1 次 `tool_exec`** 完成，允许合理预算保留关键实测证据，不必为了压字节丢掉维护动态与 CI/测试事实。注意 `tool_exec` 内统一用命名空间点号调用（`sandbox.status`、`sandbox.git_prepare`、`sandbox.git_insights`、`sandbox.repo_topology`、`sandbox.read_file`），**不要**写 `sandbox_git_prepare(...)` 扁平名。错误时保留成功部分，只修复失败项。

## 一次脚本速评清单
1. **定位/拉仓**：优先复用 `resumedCoding` 的 `cwd`、`HEAD` 和已读文件；未知缓存才用 `sandbox.status`；缺失或需刷新才 `sandbox.git_prepare({repo:"owner/repo",cwd:"repo"})`（只读省略 `branch`）。
2. **并发采集（同一 `tool_exec` 内 `Promise.all`）**：
   - **历史 + 活跃度 + 贡献分布 + 近期重心**：一次无时间过滤的 `sandbox.git_insights({action:"profile",cwd})`。它已内建返回客观统计：
     - `busFactor`（`minAuthorsFor50Percent`、`top1SharePercent`）
     - `maintenance`（`daysSinceLastCommit`、`commits30d/90d/180d`、`activeAuthors90d`、`longestGapDays`、`mergeRatio`、`recentTags`）
     - `recentFocus`（近 30 笔提交的 `topPrefixes`、`topAreas`、`recentMerges`、`recentSubjects`）
     - 不要再叠加 `overview`、`activity`、`authors`；区分建仓与提交时间，注明浅克隆或截断范围，不推测作者或披露邮箱。
   - **项目定位与文档**：`sandbox.read_file({path:"<cwd>/README.md",startLine:1,endLine:200})`。拿到 `topo.docs` 后，由你按问题价值自主决定是否继续读 `docs/` 核心文档、`AGENTS.md`/`CLAUDE.md` 或关键源码；高价值内容值得读完再下结论，证据已够就及时收束。
   - **模块 + CI/CD + 测试 + 工程配置**：一次 `sandbox.repo_topology({cwd,maxDepth:2,maxEntries:150,includeMermaid:false})`。它已内建返回 `hygiene`（`hasLicense`、`hasSecurityMd`、`hasContributing`、`hasChangelog`、`hasCi`、`ciWorkflows` 含触发器与 test/release/security 标记、`hasTests`、`testDirs`、`testFileCount`、`hasDependabot`/`hasRenovate`、`hasDockerfile`、`lockfiles`、`binaryFilesCount`）。**不要**再对 `.github` 等目录调用 `sandbox.read_file`。
   - **近期提交/PR 细节（按需）**：若需看具体单文件改动规模或最近 PR 节奏，可同时带 `sandbox.git_insights({action:"recent_commits",cwd,limit:20})`。
3. **精炼打印与核实缺口**：
   - 在 `tool_exec` 脚本里分别提取 `prof`（保留 `totalCommits`/`uniqueAuthors`/`busFactor`/`maintenance`/`recentFocus`/`firstCommit`/`latestCommit`/`peak`/精简 `monthly`）、`topo`（保留 `stats`/`hygiene`/`coreModules`/精简 `tree`）、`readme` 关键段落，避免无差别 dump 整包导致无意义的 `artifact_read` 往返；**对比 ≥2 个仓库时**，不要把多仓的完整 `tree` 拼进一次输出（省略 `tree` 或改为每仓并行单独派发），防止截断耗尽预算。需要深挖某个 CI workflow 时，直接用 `hygiene.ciWorkflows` 里的具体文件路径 `sandbox.read_file`。
   - 仅当用户明确要求**打分 / 量化横评**时，先读取 `references/scoring-rubric.md` 按固定锚点与证据层级（L1/L2/L3）打分；默认速评不主动打分。
   - **架构/调用链配图（按需）**：当用户要求画图或追问具体实现细节（如“Provider 怎么路由/收束”“缓存链路怎么跑”）时，按 `architecture-diagram` skill 走 `sandbox_render_diagram` → `sandbox_export_file` 收束出图。
   - 确需命令时先看 `availableTools`（区分 `sandbox_host_exec` 与 `sandbox_exec`），且路径必须带 `<cwd>/` 前缀；不要对目录调 `read_file` 或 `code_inspect`。
4. **高密度客观交付格式（总览表 + 近 1 个月维护表 + 演进时间线表）**：
   - 以**陈述实测事实**为主，**不要**替用户贴主观标签（如“跑路风险”“会不会断更”“值不值得依赖”），把判断权留给用户。
   - 支持 Markdown 时在报告正文最前输出**三张清晰紧凑的表格**（表前后留空行，每格只写实测短句与关键数字；提醒主代理转述时原表直出并保留已实测数字，不要压回口语化散点；若调用了 GitHub API，必须原样保留 `created_at`、`pushed_at`、`stargazers_count`、`forks_count`、`open_issues_count`、`archived`）：
     1. **总预览核心事实表**：项目定位、GitHub 元数据、活跃度与贡献分布（最后提交距今、近 30/90/180 天提交与活跃作者、`minAuthorsFor50Percent`/`top1SharePercent`、`longestGapDays`、合并比例）、近期重心（`topPrefixes`、`topAreas`）、CI/CD 与测试（`ciWorkflows` 数量/触发器/测试/发版/安全扫描标记、`testDirs` 与 `testFileCount`）、工程配置（`LICENSE`/`SECURITY.md`/`CONTRIBUTING.md`/`CHANGELOG.md`/依赖自动化/锁文件/二进制文件数）、核心模块/技术栈与数据局限。
     2. **最近 1 个月维护明细表**：基于 `maintenance.last30dByDay`、`recentFocus.recentSubjects`、`recentFocus.recentMerges` 与近 30 天内的 `recentTags`，按日期倒序列出有活动的日期（列：`日期` | `普通提交` | `合并提交` | `代表提交 / PR 或 Tag`），直观展示最近 30 天实际改了什么。
     3. **月度演进时间线表**：基于 `profile.monthly`、`maintenance.recentTags`、`firstCommit`/`latestCommit` 与 `examples`，按时间顺序列出各月或关键版本节点（列：`时间` | `普通提交` | `合并提交` | `Tag/版本` | `代表提交或维护方向`）。无提交的空白月份可合并标注。
   - 表格后可补 2–3 条客观观察与本地不可见项（如远端 Issue/PR 响应时间、`archived` 状态）。纯文本渠道改用单行短要点。
