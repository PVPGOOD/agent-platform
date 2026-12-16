# 共享 HTTP API 契约

包名：`@agent-platform/api-contracts`。由调试台、平台服务和 mock 模拟入口共同引用，保持单一契约来源。

- Zod Schema 同时提供运行时校验和 TypeScript 类型。

`GET /health` 的 `connectors` 列出各连接器的名称、ID 和在线状态；原 `connector` 字段仍表示默认连接器。

`ApiClient.health()` 的可选 `build` 字段描述服务端构建：`version`、完整 `commit`（缺失时分别为 `null`）、`timestamp`（生成构建信息的 UTC ISO 时间）和 `development`。旧版服务端可能不返回此字段。

`POST /simulator/messages` 可传 `connectorId` 指定在线的 Mock 连接器；省略时沿用默认连接器。真实连接器不接受模拟消息。

消息附件的下载链接使用 `/api/v1/media/{connectorId}/{mediaId}`，由该连接器提供文件。旧版未指定连接器的链接仍走默认连接器。

- `ApiClient` 提供浏览器侧请求封装与响应校验。
- 平台服务从相同 Schema 生成 OpenAPI。
- 只能依赖跨端可运行的库，不导入后端实现、Node.js 内置模块、数据库或供应商 SDK。
- 对外 DTO 不暴露数据库记录、密钥、加密内容或内部凭据引用。

供应商连接支持 `adapter: "deepseek"`。测试连接、拉取模型和生成均可省略 `baseUrl`，默认使用 DeepSeek 官方地址；仍需要 API key。模型 ID 从供应商模型列表导入。

`POST /providers/{id}/check-key` 用服务端已保存的密钥请求供应商模型列表，返回与连接预检相同的结果，不发起生成请求。供应商拒绝认证和限流分别返回 `PROVIDER_KEY_REJECTED`、`PROVIDER_RATE_LIMITED`。

`PATCH /conversations/{id}` 使用 `{ "name": "..." }` 重命名会话，返回更新后的会话视图；不存在返回 404。

`DELETE /conversations/{id}` 删除指定会话（支持本地 Mock 与外部连接器）的平台本地归档、关联执行记录、研究落盘索引和记忆，返回 `{ "deleted": true }`；不存在返回 404，尚在处理或等待回显返回 409。连接器上游历史和续传水位不受影响。`POST /conversations/batch-delete` 接收 `{ "ids": [...] }` 批量删除多个会话，返回 `{ "deletedIds", "skippedIds" }`。

- `GET /conversations/{id}/memory` 列出会话的当前记忆版本，包括有争议但不用于回忆的条目。
- `GET /conversations/{id}/memory/participants` 列出当前会话中已归档的非机器人发言人。
- `POST /conversations/{id}/memory` 用 `scope`、`kind`、`slot`、`content` 新增群友或群记忆；群友记忆还需 `subject`，且该成员必须在当前会话发过言。同范围、同成员和同类别下的同名条目返回 409。
- `GET /conversations/{id}/memory/{memoryId}` 列出版本和同会话的证据节选；条目不存在或不属于当前会话返回 404。
- `PATCH /conversations/{id}/memory/{memoryId}` 使用 `revision`、`content` 和 `status` 追加修订；旧版本不覆盖，冲突返回 409。
- 记忆列表、版本历史和修订支持最多 1200 字符的正文，以兼容自动摘要。手动新增的正文上限为 500 字符。
- `DELETE /conversations/{id}/memory/{memoryId}` 删除指定记忆及其历史版本与证据关联，返回 `{ "deleted": true }`；不存在返回 404。
- `POST /conversations/{id}/memory/batch-delete` 接收 `{ "ids": [...] }` 批量删除选中的记忆条目，返回 `{ "deletedCount": N }`。
- `DELETE /conversations/{id}/memory` 清空指定会话范围内的全部记忆条目（含历史版本与压缩游标），返回 `{ "deletedCount": N }`。

`system.memory` 是独立的记忆整理员。为它保存模型绑定后，才会在新消息归档后异步整理；不回填历史，不继承主模型，也不调用工具。

`GET /api/v1/tools` 返回主 Agent 的工具目录，`requiredRole` 表示最低平台角色。实际每轮按发言人权限和工具组裁剪。平台管理工具只在主 Agent 中提供，群内确认不通过 HTTP 接收。

`GET /identities` 列出已上报或预置的身份、有效角色、关联目标 `linkedTo` 和从归档提取的 `groups`（含连接器、群 ID 和群名）；`POST /identities` 支持预置连接器用户身份；`PATCH /identities/{id}` 用 `revision` 更新 `role` 或 `nickname`，也可单独设置 `linkedTo`（目标身份 ID 或 `null` 解除）。同一平台内关联后共用目标角色，不支持链式关联。`PUT /identities/{id}/role` 兼容旧版仅更新 `role`；`DELETE /identities/{id}` 删除身份记录及其权限映射，保留消息归档。`system.guard` 使用同一 Agent 模型配置接口，支持 `guardEnabled`。

在仓库根目录安装依赖后，可在本目录运行 `corepack pnpm build` 或 `corepack pnpm typecheck`。新增前端通过 `workspace:*` 依赖本包，不复制一份类型。
生产发行包：`GET /api/v1/updates` 返回当前版本、目标版本、上次检查时间和更新状态。`POST /api/v1/updates/check` 接受一次异步检查请求，不接收版本、下载地址或安装参数；开发模式返回 `409 UPDATE_UNAVAILABLE`。`GET /api/v1/updates/notice-groups` 与 `PUT /api/v1/updates/notice-groups` 读取和配置更新预告/恢复通知发送的目标群列表。以上接口使用现有 API 鉴权。

Token 用量统计：`GET /api/v1/usage/summary?range=all|24h|7d|30d` 聚合全部实测模型用量与缓存命中率，拆分正式会话、Mock 调试会话与本地回归测试报告（`.data/regression/*.json`），并按 Agent 与按会话列出输入/输出/缓存与主/子 Agent 消耗。`GET /api/v1/conversations/{id}/usage` 同时返回主/子 Agent 拆分、未压缩消息数及待压缩联网研究轮次。
