---
name: github-workspace-research
kind: ondemand
agents: [research.agent, coding.specialist]
title: GitHub 与热点项目沙箱调研
description: 调研开源/热点项目定位、架构拓扑、近期 diff、commit 频率、组织多仓汇总或源码核实时读取
---

# GitHub 与热点项目沙箱调研

对于热点或常关注项目，**优先在沙箱 `/workspace` 同步本地仓库分析，避免消耗 GitHub REST API 额度或被单文件截断**。
请根据当前问题所属场景，按需调用 `skills_read` 加载对应 `references` 手册：

## 场景路由表（按需选择读取）

| 场景 | 读取 Reference | 适用情况 |
|---|---|---|
| 项目定位与架构分析 | `github-workspace-research/repo-architecture.md` | 介绍项目定位、核心分层、模块依赖并绘制 ASCII 架构图 |
| 历史演进、Diff 与频率 | `github-workspace-research/git-history-and-diff.md` | 查最早提交、近期 `git diff`、按月 commit 频率、贡献者排行、文件热点 |
| 追问核实真实实现 | `github-workspace-research/code-verification.md` | 追问“某功能/机制在代码里有没有真实实现”时 `rg` + 分段精读 |
| 组织级多仓库汇总 | `github-workspace-research/org-multi-repo.md` | 查某个 GitHub 组织下所有仓库的 commit 与 issue 活跃度 |

## 通用前置动作
1. 单仓库调研先调 `sandbox_status` 检查 `/workspace` 缓存，再用 `sandbox_git_prepare(cwd, repo?)`（不传 `branch`）只读同步最新主干；**同步后禁止再调 `github_*` / `web_search` 重复查同一项目**。
2. 汇报时写清仓库路径、当前分支与 `HEAD` SHA，未核实部分如实标注缺口。
