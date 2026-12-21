---
name: workspace-coding
kind: ondemand
resumeHint: 核对缓存，必要时 sandbox_git_prepare(repo,cwd)，只读不传 branch。
agents: [coding.specialist]
title: 工作区源码同步、架构拓扑与调用链
description: 需要同步源码、分析项目架构拓扑、符号引用或调用链时读取
---

# 工作区源码同步、架构拓扑与调用链分析指南

## 仓库同步与快速项目探查
- 全部工作区工具位于懒加载分组 `sandbox`，按需用 `tool_discover(group="sandbox")` 确认参数，多步分析可用 `tool_exec`（命名空间 `sandbox.*`）一次并行完成并在内存中汇总。
- 已知 GitHub 仓库且需要读源码时，复用已确认的仓库和快照。仅在未缓存或确需更新时调用 `sandbox_git_prepare(repo=..., cwd=...)`（只读分析省略 `branch`，即同步最新主干），后续沿用返回的 `cwd`。
- **快速摸清项目架构、核心模块与调用链**：
  - `sandbox_repo_topology(cwd)`：一键产出目录树、核心高扇入模块排行（`coreModules`）、**纯文本 `asciiTopology` 依赖图**与 Mermaid 图。
  - `sandbox_call_graph(cwd, entry?, symbol?, direction?)`：快速生成**静态 ASCII 调用链 / 模块导入链**（带 `file:line` 锚点），可自动从入口展开或围绕核心函数双向追踪上下游。
  - `sandbox_git_insights(action='profile' | 'overview' | 'recent_commits' | 'diff' | 'authors' | 'activity' | 'hotspots')`：结构化查看近期维护节奏、提交记录与 diff（已精简为 7 位短 SHA、无邮箱噪音），细看单文件传 `path`。
- 核实单项行为时先用 `sandbox_code_inspect` 定位定义与引用，再用 `sandbox_read_file` 只读命中行段；非全局问题不扫描全仓。
