---
name: github-workspace-research
kind: ondemand
resumeHint: 用 profile 查历史，直接核对相关源码、失败路径与测试。
agents: [research.agent, coding.specialist]
title: GitHub 与热点项目沙箱调研
description: 复杂项目演进、架构或源码核实的补充指南，常规 profile 无需加载
---

# GitHub 与热点项目工作区调研

对于热点或常关注项目，**优先在本地工作目录（宿主机受控工作区或容器 `/workspace`）同步本地仓库分析，免消耗 GitHub REST API 额度、免被单文件截断，也不强依赖 Docker**。
请根据当前问题所属场景，按需调用 `skills_read` 加载对应 `references` 手册：

## 场景路由表（按需选择读取）

| 场景 | 读取 Reference | 适用情况 |
|---|---|---|
| 项目定位与架构分析 | `github-workspace-research/repo-architecture.md` | 介绍项目定位、核心分层、模块依赖并绘制 ASCII 架构图 |
| 历史演进、Diff 与频率 | `github-workspace-research/git-history-and-diff.md` | 查最早提交、近期 `git diff`、精确提交时间、贡献者排行、文件热点 |
| 追问核实真实实现 | `github-workspace-research/code-verification.md` | 追问“某功能/机制在代码里有没有真实实现”时用 AST / 分段精读核实 |
| 组织级多仓库汇总 | `github-workspace-research/org-multi-repo.md` | 查某个 GitHub 组织下所有仓库的 commit 与 issue 活跃度 |

## 项目评价
- 先 sandbox_status 核对远端、分支与 HEAD。缓存能回答当前快照就复用，未缓存或要更新时 sandbox_git_prepare(repo,cwd) 省略 branch。失败写明覆盖范围，不用 API 冒充源码。
- sandbox_git_insights(action=profile) 和 sandbox_repo_topology 并发。用阶段提交定位代表 diff，结合目标、实现、失败路径和测试判断主线是否连贯。区分读过测试和实际跑过。避免默认列缺陷等级。
- 保留 SHA、时间范围、浅历史标记。月度普通提交与合并分列，作者身份含机器人，不能推算实际开发人数或工时。追问只补缺口。
