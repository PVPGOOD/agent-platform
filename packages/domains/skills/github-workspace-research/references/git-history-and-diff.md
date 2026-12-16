# 场景：Git 历史演进、近期 Diff 与提交频率

优先使用 `sandbox_git_insights(cwd, action)`（`overview` / `authors` / `activity` / `hotspots`），必要时用 1 次 `sandbox_exec` 合并执行：

```bash
# 1. 近期提交与 diff 摘要
git log -n 8 --date=short --pretty=format:"%h %ad %an | %s" --stat
git diff HEAD~3..HEAD --stat

# 2. 按月提交频率与核心贡献者
git log --format="%ad" --date=format:"%Y-%m" | sort | uniq -c
git shortlog -sn --no-merges | head -n 15

# 3. 最早提交（注意区分项目自研首笔 vs 上游 sync 导入）
git log --reverse --date=iso --pretty=format:"%h %ad %an | %s" | head -n 5
```
