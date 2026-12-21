# 场景：Git 历史演进、近期 Diff 与提交时间分析

先用 `sandbox_git_prepare(cwd, repo?)`（省略 `branch`）将仓库克隆或同步到工作目录最新默认分支，再优先直接调用结构化的 **`sandbox_git_insights`**（无需 Docker、无需自由 Shell，所有角色均可用）：

## 推荐调用节奏（结合本次动态预算，避免逐条发散）

1. **同步/克隆仓库**：`sandbox_git_prepare(cwd, repo?)`（省略 `branch`）。
2. **近期提交精确时间戳与时段分布**：
   - `sandbox_git_insights(cwd, action="recent_commits", limit=8)`
   - 直接获取每笔提交的 `sha`、`authorDate`（含时区 ISO-8601）、`committerDate`、`author`、`subject`、改动文件清单与增删行数，以及 `hourDistribution` / `weekdayDistribution` 时段分布。
3. **近期真实代码 Diff**：
   - `sandbox_git_insights(cwd, action="diff", ref="HEAD~3..HEAD")`（或单个 commit 如 `ref="HEAD"`；如需深看特定文件再按 `path` 聚焦，**避免对每笔 commit 逐一循环调 `diff`**）。
   - 必须基于真实 `patch` 代码改动归纳模块与逻辑变化，**禁止只背 commit 标题**。
4. **仅在明确问及最早提交/贡献者/热点时补充**：按需补充 `overview` / `authors` / `activity` / `hotspots` / `file_history`。
5. **仅在需要自定义复杂命令且当前为 owner 时**：宿主机模式用 `sandbox_host_exec`，Docker 容器模式用 `sandbox_exec`（绝不混用）。

汇报时务必给出：
- 仓库同步状态（新克隆 / 已更新 N 条 commit / 已是最新）、分支名与 `HEAD` 短 SHA；
- 近期 diff **具体改了哪些模块与逻辑**（基于真实 diff 内容，不只复述 commit 标题）；
- **精确提交时间（含时区）**与时间分布规律（如集中时段、近期频率、维护节奏）。
