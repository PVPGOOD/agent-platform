# 调试台前端（`@agent-platform/console`）

独立的 React + Vite 管理与调试台，仅依赖 `@agent-platform/api-contracts` 与浏览器库。默认深色中性主题（可切换浅/深色及 `neutral / blue / violet` 强调色），视觉 token 唯一来源为 `src/styles/tokens.css`。

## 功能分区

- **核心**：调试工作台（对话、附件、执行链路决策与 Subagent 历程、沙箱工作区与终端）、执行记录、Token 统计与缓存预警、分层记忆与滚动摘要。
- **智能体与扩展**：供应商与模型（含 OpenRouter 上游筛选与密钥检测）、Agent 配置、Skills 与 MCP 与工具（含独立扩展检查/热更新与声明式 `McpUiRenderer`）。
- **安全与运维**：安全审计、运维（磁盘真实占用、冷盘归档、清理建议与单表安全清空）。
- **系统**：用户与群管理（跨群关联与合并撤销）、控制台设置（数据导入导出、平台更新、Webhook 告警）。

## 开发与构建

在仓库根目录执行（完整联调推荐 `corepack pnpm dev`）：

```powershell
corepack pnpm dev:console     # 访问 http://127.0.0.1:5173（/api 代理到 3100）
corepack pnpm build:console   # 仅构建控制台与共享 API 契约，产物在 dist/
```

独立部署 `dist/` 时须配置 `/api` 同源反向代理并按 `PUBLIC_ORIGINS` 配置服务端 `Host`/`Origin` 校验。

## 边界

- 所有 API 调用经 `ApiClient`，类型来自 `@agent-platform/api-contracts`；页面不直接 `fetch`，不导入后端、SQLite、模型 SDK 或 Agent 运行时。
- 鉴权使用 Better Auth `HttpOnly` Cookie 会话，不持久化明文 API token。
- 原生 `<dialog>` 管理焦点；复杂下拉复用无样式 Radix Select 并由本仓库定义视觉契约。
- 新增前端应作为同级项目放在 `frontends/` 下。
