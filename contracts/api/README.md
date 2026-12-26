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

`POST /providers/{id}/check-key` 用服务端已保存的密钥检查供应商（OpenRouter 官方地址使用 `/key`，其他地址请求模型列表），返回与连接预检相同的结果，不发起生成请求。

新增接口类型 `openrouter`、`minimax`、`kimi`、`qwen` 使用 Chat Completions，可留空使用默认国际站地址或指定对应区域的基础地址。OpenRouter 拉取模型前先校验密钥，优先采用返回的名称、上下文窗口和能力。模型目录和导入预览按模型 ID 中的品牌分组，未识别时回退到公共目录 ID。模型目录可按名称、ID、品牌和连接跨组搜索。

OpenRouter 连接可在创建、修改和查看时使用 `openRouter`，包含 `sort`（auto / price / latency / throughput）、`modelRoutes`（按实际模型 ID 保存 `model` 和上游标识列表 `only`，无记录的模型不限上游）、`allowFallbacks`、`sessionAffinity` 和 `explicitCache`。后三项默认开启。关闭显式断点不会禁用服务商自己的隐式缓存。上游选择默认单选，指定单一端点时对该模型强制关闭 OpenRouter 的上游故障转移。显式勾选多个后仅在允许列表内路由，清空后恢复该连接的路由策略。修改仍要求 revision。

`POST /providers/{id}/upstreams` 接受已配置的 `remoteModelId`，返回端点的量化精度、服务等级、工具支持、隐式缓存、每百万 token 的输入 / 输出 / 缓存读取美元价格、近 30 分钟可用率、首 token 延迟与吞吐量中位数，以及最近 7 天已记录的本地执行统计。只有官方地址会使用此连接凭据获取性能指标，未上报的值保留为空。面板的 90% 命中价仅按 10% 普通输入和 90% 缓存读取估算，不含缓存写入和输出。列表排序只影响显示。费用为 OpenRouter 在 `usage.cost` 上报的美元数，未报告时留空，实付与估算分开。执行节点的 `usage.costUsd` 保留该次报告值。

执行节点的 `usage.upstreamProvider` 和 `usage.cacheWrite` 分别表示 OpenRouter 上报的实际服务商和缓存写入 token 数。字段可缺省，缓存命中率仍只计算 `cachedInput`。

供应商拒绝认证和限流分别返回 `PROVIDER_KEY_REJECTED`、`PROVIDER_RATE_LIMITED`。

`PATCH /conversations/{id}` 使用 `{ "name": "..." }` 重命名会话，返回更新后的会话视图；不存在返回 404。

`DELETE /conversations/{id}` 删除指定会话（支持本地 Mock 与外部连接器）的平台本地归档、关联执行记录、研究落盘索引和记忆，返回 `{ "deleted": true }`；不存在返回 404，尚在处理或等待回显返回 409。连接器上游历史和续传水位不受影响。`POST /conversations/batch-delete` 接收 `{ "ids": [...] }` 批量删除多个会话，返回 `{ "deletedIds", "skippedIds" }`。

- `GET /users`、`POST /users`、`PATCH /users/{id}`、`DELETE /users/{id}` 管理统一平台用户实体（平台展示名唯一，重名返回 409；含平台角色、备注、绑定账号与记忆统计）。
- `POST /users/{id}/accounts` 将任意连接器账号绑定或合并到指定平台用户，记录完整回滚快照，自动归并记忆并在启用 `system.memory` 时按时间权重调用 LLM 整理合并冲突；`GET /users/merges` 列出最近可撤回的合并记录；`POST /users/merges/{mergeId}/undo` 原子撤回该次合并并恢复合并前的记忆版本；`DELETE /users/accounts/{accountId}` 解除绑定；`POST /users/{id}/consolidate-memory` 手动触发该用户的按时间 LLM 记忆归并整理。
- `GET /groups?kind=group|private` 与 `PATCH /groups/{id}` 管理从连接器同步的群聊/会话实体、群别名锁定、备注、更新通知订阅开关（`updateNotices`）与已映射为平台用户的成员列表。
- `GET /updates/notice-groups` 与 `PUT /updates/notice-groups` 直接读写平台群实体（`platform_groups.conversationKey`）的更新通知订阅集合，不再维护独立的连接器三元组配置。
- `GET /conversations/{id}/memory?includeRetired=true` 列出会话的当前记忆版本（可选包含已静默退役的历史槽位），由服务端 `MemoryService` 统一附带 `weight`、`heat`、`ageLabel`、`recordedAt`、`horizon`、`activation`、`scopeMode` 与 `tags`。
- `GET /memory/subjects` 列出所有已观测用户的跨会话记忆统计；`GET /memory/subjects/{subject}?includeRetired=true` 按用户聚合列出全部跨会话记忆。
- `GET /conversations/{id}/memory/participants` 列出当前会话中已归档的非机器人发言人。
- `POST /conversations/{id}/memory` 用 `scope`、`kind`、`slot`、`content`（及可选 `horizon`、`activation`、`scopeMode`、`tags`）新增群友或群记忆；群友记忆还需 `subject`，且该成员必须在当前会话发过言。同范围、同成员和同类别下的同名条目返回 409。
- `GET /conversations/{id}/memory/{memoryId}` 列出版本和同会话的证据节选；条目不存在或不属于当前会话返回 404。
- `PATCH /conversations/{id}/memory/{memoryId}` 使用 `revision`、`content`、`status`（及可选 `horizon`、`activation`、`scopeMode`、`tags`）追加修订；旧版本不覆盖，冲突返回 409。
- `POST /conversations/{id}/memory/{memoryId}/restore` 将已静默退役的记忆恢复为活跃版本。
- 记忆列表、版本历史和修订支持最多 1200 字符的正文，以兼容自动摘要。手动新增的正文上限为 500 字符。
- `DELETE /conversations/{id}/memory/{memoryId}` 删除指定记忆及其历史版本与证据关联，返回 `{ "deleted": true }`；不存在返回 404。
- `POST /conversations/{id}/memory/batch-delete` 接收 `{ "ids": [...] }` 批量删除选中的记忆条目，返回 `{ "deletedCount": N }`。
- `DELETE /conversations/{id}/memory` 清空指定会话范围内的全部记忆条目（含历史版本与压缩游标），返回 `{ "deletedCount": N }`。

`system.memory` 是独立的记忆整理员。为它保存模型绑定后，才会在新消息归档后异步整理；不回填历史，不继承主模型，也不调用工具。

`GET /api/v1/tools` 返回主 Agent 的工具目录，`requiredRole` 表示最低平台角色。实际每轮按发言人权限和工具组裁剪。平台管理工具只在主 Agent 中提供，群内确认不通过 HTTP 接收。

Agent MCP 分配接口（`GET /api/v1/agents/{id}/mcp` / `PUT /api/v1/agents/{id}/mcp`）：`toolIds` 上限为 `256`；支持可选 `autoServers`，按插件清单的 `defaultAssignAgents` 动态同步对应服务当前及新增工具，并保留逐项取消勾选（服务端以 `excludedToolIds` 持久化）。

`system.guard` 使用同一 Agent 模型配置接口，支持 `guardEnabled`。

Agent 绑定的 `budget.softTotalTokens` 为可选的累计 Token 软预算；旧配置未提供此值时沿用 Agent 默认值。进入收尾时仍保留工具定义。

在仓库根目录安装依赖后，可在本目录运行 `corepack pnpm build` 或 `corepack pnpm typecheck`。新增前端通过 `workspace:*` 依赖本包，不复制一份类型。
生产发行包：`GET /api/v1/updates` 返回当前版本、目标版本、上次检查时间和更新状态。`POST /api/v1/updates/check` 接受一次异步检查请求，不接收版本、下载地址或安装参数；开发模式返回 `409 UPDATE_UNAVAILABLE`。`GET /api/v1/updates/notice-groups` 与 `PUT /api/v1/updates/notice-groups` 读取和配置更新预告/恢复通知发送的目标群列表。以上接口使用现有 API 鉴权。

Token 用量统计：`GET /api/v1/usage/summary?range=all|24h|7d|30d` 基于独立的出站模型调用台账（`llm_usage_events`）与本地回归测试报告（`.data/regression/*.json`），汇总全部出站模型调用（对话主 Agent、子 Agent、工具守卫、记忆整理/压缩/归并、运行中群聊路由、系统广播与供应商连接探测）的真实 Token、首字延迟、速率、缓存命中率与实时缓存预警（`alerts`：KV Cache 击穿、低命中率、后台思考输出膨胀、未缓存输入尖峰）；`POST /api/v1/usage/delete` 支持一键清空全部/按时间范围统计，以及按供应商模型、Agent、会话或单份回归报告单独删除（仅清理统计台账与回归报告，不影响对话归档、记忆与执行追踪）。`GET /api/v1/conversations/{id}/usage` 同时返回主/子 Agent 拆分、未压缩消息数及待压缩联网研究轮次。

### 知识库

- `GET /api/v1/knowledge`：按可选 `query`、`tag`、`since`（`YYYY-MM-DD`）、`kind`（`article` / `answer` / `official`）、`conversationKey` 检索。公共资料包括 RSS 与官方入口目录；官方入口不参与纯时间筛选，`indexedAt` 为 `null`。指定会话时可同时检索该会话已成功交付、有外部引用的历史回答。
- `GET /api/v1/knowledge/sources`：返回精选订阅源、目录出处、标签及最近检查与成功时间。
- 命中官方文档目录时可能返回 `toolGroup`；实际可调用工具以 Agent 已启用的分配为准。外部 MCP 工具目录可返回 `fixedArguments`，这些字段由服务端随经过审核的调用发送，不在 Agent 参数白名单中。

## 工作台附件

POST /api/v1/simulator/messages 可选 uploads 数组，最多 4 项，每项含 fileName 和 dataBase64。合计最多 100 MiB（104857600 字节），PNG、JPEG、GIF、WebP 单张不超过 8 MiB 时直传。更大的图片和非图片文件需要启用沙箱。模拟连接器只接收媒体元信息，不接收上传正文。

### 沙箱工作区

`POST /api/v1/mcp/sandbox/workspace` 使用保存的 revision、mode、相对 path 和 action（list、preview 或 exec）。list 支持 offset，exec 另传 command。响应按 action 区分。禁用或配置过期时拒绝操作。无令牌时要求本地同源浏览器，宿主命令始终需要管理令牌。

工作区还支持 upload（独占新建，Base64，最多 8 MiB）、delete（移动至隐藏回收目录）及 Docker 终端 open、input、poll、close。终端使用随机会话标识并核对配置版本，poll 增量读取输出。文件变更可携带当前 conversationKey 生成静默系统事件。
