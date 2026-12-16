---
name: architecture-design
kind: ondemand
title: 系统架构设计与技术方案评审
description: 需要设计新模块、拆解系统边界、设计 API 契约/数据库迁移或对比技术方案时读取
---

# 系统架构设计与技术方案评审

设计新功能或重构方案时，先明确**不变约束与单向依赖边界**，再落数据结构与接口契约。

## 场景路由表（按需选择读取）

| 场景 | 读取 Reference | 适用情况 |
|---|---|---|
| API 契约与状态模型 | `architecture-design/api-and-contracts.md` | 设计 HTTP/WS 接口、Zod Schema、乐观锁与错误码 |
| 存储与升级迁移 | `architecture-design/sqlite-and-migrations.md` | SQLite 表设计、索引、配置向后兼容与防升级失效 |
| 多 Agent 与预算编排 | `architecture-design/subagent-and-budget.md` | 主/子 Agent 边界、KV Cache 保持与 `wallMs` 预算匹配 |
