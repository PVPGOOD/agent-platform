# 共享 HTTP API 契约（`@agent-platform/api-contracts`）

本包是前后端之间的**唯一 HTTP 契约源**：调试台（`frontends/console`）、平台服务（`backends/server`）与 `mock-connector` 共享同一套 Zod Schema、`ApiClient` 与声明式 `mcp-ui` 协议。

> **低维护原则**：具体字段、枚举、字符上限与路由签名不再在此文档手写镜像，直接查阅 `src/` 下对应模块。

## 模块导航

| 文件                                                                             | 覆盖域                                                                   |
| -------------------------------------------------------------------------------- | ------------------------------------------------------------------------ |
| `src/client.ts`                                                                  | 浏览器端 `ApiClient`（请求封装、鉴权过期回调与响应校验）                 |
| `src/auth.ts` / `src/audit.ts` / `src/webhooks.ts`                               | Better Auth 会话、安全审计明细与 Webhook 告警                            |
| `src/providers.ts` / `src/models.ts` / `src/agents.ts`                           | 供应商连接（含 OpenRouter/DeepSeek 等）、模型目录与 Agent 绑定           |
| `src/mcp.ts` / `src/mcp-ui.ts` / `src/extensions.ts`                             | 外部/内置 MCP、Agent 分配（含 `autoServers`）、声明式 UI 与扩展管理      |
| `src/execution.ts` / `src/runtime.ts` / `src/broadcast.ts` / `src/regression.ts` | 运行状态、执行树、Token 用量与缓存预警、系统事件广播、回归报告与评测调度 |
| `src/users-groups.ts`                                                            | 统一平台用户、跨群账号关联/合并撤销、群实体与更新订阅                    |
| `src/memory.ts`                                                                  | 分层记忆条目、修订历史、退役恢复与 `session_digests`                     |
| `src/knowledge.ts`                                                               | 官方入口目录、精选 RSS 订阅与历史回答检索                                |
| `src/data.ts`                                                                    | 7 大逻辑域状态、快照、压缩导入导出、冷盘归档与单表清理                   |

## 边界约定

- 仅依赖跨端可运行库，严禁导入后端实现、Node.js 内置模块、数据库或供应商 SDK。
- 对外 DTO 严禁暴露数据库行、密钥、加密字段或内部凭据引用。
- 变更 HTTP 请求/响应时，必须同步更新本包 Schema、`ApiClient` 与服务端路由校验。
- 新增前端通过 `workspace:*` 依赖本包，不复制 DTO 类型。
