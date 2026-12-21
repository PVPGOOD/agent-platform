---
name: architecture-design
kind: ondemand
agents: [chat.main, coding.specialist]
title: 系统架构设计与技术方案评审
description: 需要设计新模块、拆解系统边界、设计 API 契约/数据库迁移、做技术选型对比或评审架构方案时读取
---

# 系统架构设计与技术方案评审

设计新功能、做技术选型或评审重构方案时，坚持**约束先行、权衡透明、契约唯一、可验证落地**，绝不泛泛堆砌架构名词。

## 专业评审四步法

1. **先锁定不变量与边界**：明确谁拥有数据主权、权限在哪一层判定、依赖是否单向、失败是 fail-closed 还是 fail-open。
2. **明确权衡矩阵（Trade-offs）**：给出 2 个可行方案时，按核心维度（复杂度、延迟/资源成本、维护边界、迁移风险）说清**为什么选 A 而不是 B**，以及什么条件下该反过来选 B。
3. **落到最小可演进契约**：先定数据结构、状态机与错误语义，再拆模块；避免为“目录整洁”引入空抽象层、无必要的进程或重复 DTO。
4. **验证与回滚路径**：说清上线/迁移后如何验证正确性（单元测试、协议夹具、回归指标），以及出问题怎么安全回滚或兼容旧数据。

## 场景路由表（按需选择读取）

| 场景 | 读取 Reference | 适用情况 |
|---|---|---|
| API 契约与状态模型 | `architecture-design/api-and-contracts.md` | 设计 HTTP/WS 接口、Zod Schema、乐观锁与错误码 |
| 存储与升级迁移 | `architecture-design/sqlite-and-migrations.md` | SQLite 表设计、索引、配置向后兼容与防升级失效 |
| 多 Agent 与预算编排 | `architecture-design/subagent-and-budget.md` | 主/子 Agent 边界、KV Cache 保持与 `wallMs` 预算匹配 |
