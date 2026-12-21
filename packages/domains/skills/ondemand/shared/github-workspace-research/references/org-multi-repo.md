# 场景：GitHub 组织级多仓库 Commit 与 Issue 汇总

Issue 数据保存在 GitHub 服务端而非 `.git` 历史中。查整个组织的仓库活跃度时，**严禁用 `web_fetch` 抓取 `github.com` 网页，一律通过 `github_*` API 高效完成**：

1. **1 次拿全仓清单**：先调 1 次 `github_list_repos(org)` 获取组织下全部仓库清单（按 `pushed_at` 排序，识别活跃仓库、open issues 数量与归档状态）。若结果较大自动落盘，用 `artifact_read` / `artifact_grep` 提取仓库名、推送时间与 `openIssuesCount`。
2. **同轮并发核实核心仓库**：结合本次剩余预算，对最近活跃的核心仓库（以及 `openIssuesCount > 0` 的仓库），**在同一轮并发**调用 `github_repo_commits` 与 `github_list_issues`（不要串行逐个调，也不要逐仓 clone）。
3. **按预算收束**：在剩余预算内汇总核心仓库的近期 commit 概览、issue 状态与代表性议题，其余低活跃/零 issue 仓库基于 `github_list_repos` 列表一笔带过并如实说明未逐一展开。
