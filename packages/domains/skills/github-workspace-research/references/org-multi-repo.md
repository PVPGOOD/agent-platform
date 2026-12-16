# 场景：GitHub 组织级多仓库 Commit 与 Issue 汇总

Issue 数据保存在 GitHub 服务端而非 `.git` 历史中，查整个组织的仓库活跃度时：

1. 先调 1 次 `github_list_repos(org)` 获取组织下全部仓库清单（按 `pushed_at` 排序，识别活跃仓库与归档仓库）。
2. 对活跃/主要仓库，**同轮并发**调用 `github_repo_commits` 与 `github_list_issues`（不要用串行 `sandbox_exec` 逐个仓库去 `clone` 或 `curl`）。
3. 汇总时按活跃度分档列出：仓库名、近期 commit 概览、open/closed issue 状态与代表性议题；若仓库过多超出单轮预算，优先汇报最活跃的前 5–8 个仓库并如实说明其余仓库未逐一展开。
