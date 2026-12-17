---
name: platform-ops
kind: ondemand
agents: [chat.main]
title: 平台状态查询、配置管理、MCP 与更新广播指南
description: 用户询问自身版本、模型、运行状态、上下文占用、Token 用量、MCP 开关/分配、故障诊断、管理员授权、群发公告或版本更新时读取
---

# 平台状态查询与运维操作指南

所有平台自检与管理工具均挂载在 `platform` 懒加载分组下。严禁凭记忆猜测版本号、模型、上下文占用或开关状态；无法核实时如实说明。

## 调用方式与权限底线

1. 先用 `tool_discover(group="platform")` 查看当前发言人角色可见的工具及参数（无需背诵工具名），再用 `tool_call(tool=..., args=...)` 执行。
2. 身份与权限一律以本轮 `actor.role` 为准（`groupRole` 仅是群内身份，不授予平台权限）；涉及写配置、切换 MCP、调整子 Agent 分配、群发公告、授予/撤销管理员或触发升级时，严格遵循对应工具返回的确认流程。
3. 介绍模型时使用可读名称，模拟模型需明确标明 Mock；回复中绝不泄露任何内部工具名或字段名。

## 按场景读取子参考（`skills_read`）

- 查/压/调上下文、查/改 Agent 模型与守卫、Token 用量、诊断目录、owner 管理管理员：`platform-ops/context-and-agents.md`
- 查/切/自检 MCP、调整子 Agent 工具分配、版本更新评估与系统广播：`platform-ops/mcp-and-updates.md`
