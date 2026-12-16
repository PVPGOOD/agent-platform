---
name: code-review-audit
kind: ondemand
title: 代码审查与安全边界审计
description: 需要评审 PR/Diff、排查安全漏洞（SSRF/注入/越权）、并发竞态或资源泄漏时读取
---

# 代码审查与安全边界审计

按严重程度分级输出：**[P0 阻断/安全] → [P1 逻辑缺陷] → [P2 改进建议]**，每条附文件路径与行号。

## 场景路由表（按需选择读取）

| 场景 | 读取 Reference | 适用情况 |
|---|---|---|
| 安全与边界审计 | `code-review-audit/security-checklist.md` | SSRF、路径穿越、注入、Token 泄漏与不可信输入 |
| 并发、事务与资源 | `code-review-audit/concurrency-and-state.md` | 竞态、幂等/重试、WAL 锁、流与定时器泄漏 |
