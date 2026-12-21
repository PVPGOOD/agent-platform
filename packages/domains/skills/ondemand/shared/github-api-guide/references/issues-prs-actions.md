# GitHub Issues、Pull Requests 与 Actions 查询指南

仅当用户明确询问 Issue、PR 评审/改动或 CI Workflow 运行状态时读取本参考：

- **Issues**：`github.list_issues`、`github.get_issue`、`github.search_issues`
- **Pull Requests**：`github.list_prs`、`github.get_pr`（仅在需要查看具体改动行时传 `includeFiles: true`，避免无谓拉取大 diff）
- **Actions**：`github.list_workflows`、`github.list_workflow_runs`

批量统计多个 PR/Issue 状态或按标签/作者筛选时，优先使用 `tool_exec` 在内存中过滤统计后输出紧凑结论。
