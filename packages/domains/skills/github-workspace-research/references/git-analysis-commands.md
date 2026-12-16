# Git 深度分析与脚本模板

在 `/workspace/<repo>` 下可通过 1 次 `sandbox_exec` 合并执行下列命令，避免多轮零散调用：

## 1. 近期提交时间戳与 Diff 概览
```bash
git log -n 8 --format="%h | %aI | %an | %s" --stat
git diff HEAD~3..HEAD --stat
```

## 2. 按月与按时段提交频率、核心贡献者
```bash
git log --format="%ad" --date=format:"%Y-%m" | sort | uniq -c
git log --format="%ad" --date=format:"%H" | sort | uniq -c
git shortlog -sn --no-merges | head -n 15
```

## 3. 文件修改热点（最近 90 天）
```bash
git log --since="90 days ago" --name-only --pretty=format: | grep -v '^$' | sort | uniq -c | sort -nr | head -n 20
```

## 4. 关键词精准定位实现（追问核实专用）
```bash
rg -n "<symbolA|symbolB>" src/ packages/
```
拿到文件路径与行号区间后，再调用 `sandbox_read_file(path, startLine, endLine)` 精读。
