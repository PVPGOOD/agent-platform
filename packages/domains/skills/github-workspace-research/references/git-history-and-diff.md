# 场景：Git 历史演进、近期 Diff 与提交时间分析

先用 `sandbox_git_prepare(cwd, repo?)`（省略 `branch`）把 `/workspace/<cwd>` 克隆或同步到最新默认分支，再结合 `sandbox_git_insights(cwd, action)`（`overview` / `authors` / `activity` / `hotspots`）与 1 次合并 `sandbox_exec` 拿到完整精确数据：

```bash
# 1. 近期 commit 精确时间戳（含时区：AuthorDate %aI 与 CommitterDate %cI）、作者与文件改动统计
git log -n 10 --format="%h | author=%aI | commit=%cI | %an | %s" --stat

# 2. 最新 / 近期具体 diff 内容（先看 --stat，再对核心文件看真实代码 diff，禁止只背 commit 标题）
git show HEAD --stat
git diff HEAD~3..HEAD --stat
git diff HEAD~1..HEAD -- . ':(exclude)*lock*' ':(exclude)*.min.*'

# 3. 提交时间分布（按月、按星期/小时段）与核心贡献者
git log --format="%ad" --date=format:"%Y-%m" | sort | uniq -c
git log --format="%ad" --date=format:"%H" | sort | uniq -c
git shortlog -sn --no-merges | head -n 15

# 4. 最早提交（注意区分项目自研首笔 vs 上游 sync 导入）
git log --reverse --date=iso-strict --pretty=format:"%h %ad %an | %s" | head -n 5
```

汇报时务必给出：
- 仓库同步状态（新克隆 / 已更新 N 条 commit / 已是最新）、分支名与 `HEAD` 短 SHA；
- 近期 diff **具体改了哪些模块与逻辑**（基于真实 diff 内容，不只复述 commit 标题）；
- **精确提交时间（含时区）**与时间分布规律（如集中时段、近期频率、维护节奏）。
