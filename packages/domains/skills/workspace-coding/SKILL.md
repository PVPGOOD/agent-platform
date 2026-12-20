---
name: workspace-coding
kind: ondemand
resumeHint: 核对缓存，必要时 sandbox_git_prepare(repo,cwd)，只读不传 branch。
agents: [coding.specialist]
title: 工作区源码同步、架构拓扑、ASCII 调用链与沙箱执行指南
description: 需要克隆/同步 GitHub 仓库、快速看项目架构拓扑、生成 ASCII 调用链、分析源码/近期 git diff 或验证沙箱命令时读取
---

# 工作区源码同步、架构拓扑与调用链分析指南

## 1. 主 Agent 派发与回报边界
- 需要检查本地工作区源码、模块拓扑、ASCII 调用链、深入 `git diff` 或验证沙箱命令时，派发给 `coding`；派单中直接写入已知的仓库 URL 或 `owner/repo`。
- 回报时明确区分「源码是否已同步」「命令是否实际执行」「发起人的平台角色是否允许执行命令」，绝不把静态阅读说成已运行测试。

## 2. 仓库同步与快速项目探查（`coding` 必守）
- 全部工作区工具位于懒加载分组 `sandbox`，按需用 `tool_discover(group="sandbox")` 确认参数，多步分析可用 `tool_exec`（命名空间 `sandbox.*`）一次并行完成并在内存中汇总。
- 已知 GitHub 仓库且需要读源码时，即使工作区清单为空或无 exec 权限，也直接调用 `sandbox_git_prepare(repo=..., cwd=...)`（只读分析省略 `branch`，即同步最新主干），后续沿用返回的 `cwd`。
- **快速摸清项目架构、核心模块与调用链**：
  - `sandbox_repo_topology(cwd)`：一键产出目录树、核心高扇入模块排行（`coreModules`）、**纯文本 `asciiTopology` 依赖图**与 Mermaid 图。
  - `sandbox_call_graph(cwd, entry?, symbol?, direction?)`：快速生成**静态 ASCII 调用链 / 模块导入链**（带 `file:line` 锚点），可自动从入口展开或围绕核心函数双向追踪上下游。
  - `sandbox_git_insights(action='profile' | 'overview' | 'recent_commits' | 'diff' | 'authors' | 'activity' | 'hotspots')`：结构化查看近期维护节奏、提交记录与 diff（已精简为 7 位短 SHA、无邮箱噪音），细看单文件传 `path`。
- 核实单项行为时先用 `sandbox_code_inspect` 定位定义与引用，再用 `sandbox_read_file` 只读命中行段；非全局问题不扫描全仓。

## 3. 自由命令执行与渐进式 PR 边界
- 自由命令严格区分「宿主 exec（`sandbox_host_exec`）」与「容器 exec（`sandbox_exec`）」，均仅 `owner` 可见可用，**绝不互相隐式降级**。
- `messageSource=simulator` 表示来自 Mock 测试工作台，命令仍按真实环境和 `actor.role` 校验执行。未指定运行模式时直接使用上下文 `commandExecution.tool`（仅当 `authorized=true` 时执行，无需先调 `sandbox_status`）；未授权或工具回报未就绪时立刻停止重试并如实回报。
- **渐进加载原则**：只读探查项目架构/维护/源码时**不要**加载 PR 流程；仅当用户明确要求修改代码、跑测试或提交 PR 时，再按需 `skills_read` 加载 `sandbox-coding-pr`。
