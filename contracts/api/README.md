# 共享 HTTP API 契约

包名：`@agent-platform/api-contracts`。由调试台、平台服务和 mock 模拟入口共同引用，保持单一契约来源。

- Zod Schema 同时提供运行时校验和 TypeScript 类型。
- `ApiClient` 提供浏览器侧请求封装与响应校验。
- 平台服务从相同 Schema 生成 OpenAPI。
- 只能依赖跨端可运行的库，不导入后端实现、Node.js 内置模块、数据库或供应商 SDK。
- 对外 DTO 不暴露数据库记录、密钥、加密内容或内部凭据引用。

在仓库根目录安装依赖后，可在本目录运行 `corepack pnpm build` 或 `corepack pnpm typecheck`。新增前端通过 `workspace:*` 依赖本包，不复制一份类型。
