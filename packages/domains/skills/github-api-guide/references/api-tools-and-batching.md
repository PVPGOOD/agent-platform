# GitHub 快速探查与 `tool_exec` 并发脚本模式

先按需 `tool_discover(group="github")` 确认当前启用的工具与参数，单次查单个项目优先 `tool_call("github.repo_digest", ...)`，多仓或关联分析用 `tool_exec` 编写异步脚本在内存中过滤汇总。

## 常用只读探查工具（`tool_exec` 命名空间 `github.*`）

- 单仓全景（首选）：`github.repo_digest({ owner, repo, recentCommits, treeDepth })`
- 组织/用户多仓：`github.list_repos`、`github.repo_info`、`github.get_file_contents`、`github.list_branches`、`github.repo_commits`、`github.get_commit`、`github.list_releases`
- 搜索：`github.search_repos`、`github.search_code`

## 典型 `tool_exec` 批处理范式（零哈希噪音）

```js
const { repos } = await github.list_repos({ owner: "org-name", limit: 20 });
const active = repos.slice(0, 5);
const digests = await Promise.all(
  active.map((r) =>
    github.repo_digest({ owner: "org-name", repo: r.name, recentCommits: 10, treeDepth: 1 }),
  ),
);
const summary = digests.map((d) => ({
  repo: d.repo,
  status: d.maintenance.status,
  commits30d: d.maintenance.commits30d,
  latest: d.maintenance.recentCommits[0]?.subject ?? "",
  release: d.latestRelease?.tag ?? null,
}));
print(JSON.stringify(summary, null, 2));
return summary;
```

只在 `print` / `return` 中保留回答所需字段，过滤与聚合留在脚本内存中完成；单次 `tool_call` 返回的大结果会自动按 JSONL 落盘并用 `artifact_grep` / `artifact_read` 检索。
