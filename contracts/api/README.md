# 共享 HTTP API 契约

包名：`@agent-platform/api-contracts`。由调试台、平台服务和 mock 模拟入口共同引用，保持单一契约来源。

- Zod Schema 同时提供运行时校验和 TypeScript 类型。
- `ApiClient` 提供浏览器侧请求封装与响应校验。
- 平台服务从相同 Schema 生成 OpenAPI。
- 只能依赖跨端可运行的库，不导入后端实现、Node.js 内置模块、数据库或供应商 SDK。
- 对外 DTO 不暴露数据库记录、密钥、加密内容或内部凭据引用。

`DELETE /conversations/{id}` 删除指定 Mock 会话的平台归档和关联执行记录，返回 `{ "deleted": true }`。非 Mock 会话返回 403，不存在返回 404，尚在处理或等待回显返回 409。连接器续传日志不受影响。

`GET /identities` 列出已上报的身份；`PUT /identities/{id}/role` 用 `revision` 和 `role` 更新平台角色。`system.guard` 使用同一 Agent 模型配置接口，支持 `guardEnabled`。

在仓库根目录安装依赖后，可在本目录运行 `corepack pnpm build` 或 `corepack pnpm typecheck`。新增前端通过 `workspace:*` 依赖本包，不复制一份类型。
