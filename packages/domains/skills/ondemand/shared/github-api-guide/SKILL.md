---
name: github-api-guide
kind: ondemand
resumeHint: GitHub API 只查近期、建仓和协作记录，筛选窗口非全历史。
agents: [research.agent, coding.specialist]
title: GitHub 快速探查与公开 API 基础指南
description: 仅公开 API 的批量查询、组织汇总与协作记录疑难，项目评价走工作区
---

# GitHub 快速探查与公开 API 基础指南

## 1. 职责分流（先轻量探查，按需深挖）
- **轻检索走 `research`（GitHub 公开 API）**：快速了解单个项目定位/近期维护/架构目录树（首选 `github_repo_digest` 一击拿全）、组织多仓清单、近期 commit 节奏与统计、release 或单份文档读取。组织多仓汇总直接用 API，不逐个克隆。
- **深源码与调用链走 `coding`（本地工作区）**：需要完整代码阅读、模块拓扑与 ASCII 调用链、AST 符号定位、深度 `git diff` 核实或改代码时派 `coding`，派单时直接传入已知仓库 URL 或 `owner/repo`。

建仓时间只看 github_repo_info.createdAt。提交查询的 selection 表明时段和完整性，筛选窗口的首条、条数不能当首提交或全量。历史核对走工作区 profile。

## 2. GitHub API 调用与省 Token 铁律
- 查 GitHub 数据一律调用懒加载分组 `github` 下的 `github_*` 工具，**严禁用 `web_fetch` 抓取 `github.com` 网页**。
- **只问简介或近期动态首选 `github_repo_digest`**：一次并发拿回元信息、语言占比、近 7/30 天维护活跃度、最新 Release、README 标题大纲、关键入口文件和 ASCII 目录树，零 40 位哈希噪音，省去 4–5 轮工具往返。
- 已有精确仓库 URL 或 `owner/repo` 时跳过仓库发现；已有短 SHA 时直接查该提交；近期更新优先用限定时间的 commit 列表。
- **渐进式按需子参考（用不到就不读）**：
  - 多仓并发批处理与 `tool_exec` 内存过滤：`github-api-guide/api-tools-and-batching.md`
  - **仅当用户明确询问 Issue / PR / CI Actions 时才读**：`github-api-guide/issues-prs-actions.md`
