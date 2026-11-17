# Agent Platform

面向多人群聊的 Agent 平台。目前实现的是**可运行的文本对话基础闭环**，不是 `docs/` 中全部设计的完成版。设计以 `docs/00-总览.md` 及其索引为准，17 号调度文档仍是待确认草案。

## 快速启动

需要 Node.js 24+ 和 Corepack。不需要模型 API key，默认使用 mock。

```powershell
corepack pnpm install
corepack pnpm dev
```

- 调试台：<http://127.0.0.1:5173>
- 服务端：<http://127.0.0.1:3100>
- OpenAPI：<http://127.0.0.1:3100/api/v1/openapi.json>
- mock 连接器：`ws://127.0.0.1:3101/ws`

打开“调试工作台”，在连接器会话中连续发送消息。勾选 @ 会触发对话；不勾选且没有引用 bot 时保持沉默。点击某次 LLM 回答，右侧显示它关联的实际请求树、首 token、用量、工具与派发情况。

可用默认 Mock 模型测试 `计算 12 + 7`、`请派发两个总结任务，资料：准备升级测试环境`、`读取之前的消息`。模型的选工具与回复是脚本化的，计算、归档读取、守卫调用和子 Agent 请求确实执行；UI 明确标记 Mock 与估算用量，不冒充真实模型推理。

根脚本通过 `corepack pnpm` 调用子任务，不要求系统已经启用全局 `pnpm` 命令。按 Ctrl+C 关闭开发服务。

## 接入真实模型

1. 在“供应商与模型”添加连接：名称、协议、API key；官方地址可留空。
2. 添加该连接下的模型，填写供应商实际的模型 ID。
3. 可以先执行“测试调用”。**真实调用会按供应商规则计费。**
4. 在“Agent 配置”把新模型设为首选，按需配置回退模型和预算，保存后影响后续调用。

适配器支持 OpenAI Responses、OpenAI 兼容 Chat Completions、Anthropic Messages 和 Google GenAI 的文本、函数调用及工具结果续接。OpenAI Responses 续接保留同一连接的 response ID，Google 函数调用保留必要的 thought signature。尚未实现图片、独立结构化输出接口、推理内容展示和提示词缓存适配。填写的上下文窗口目前仅是元数据，不是已经实现的输入 token 裁剪器。

SDK 禁用 OpenAI/Anthropic 自动重试；runner 只在尚未产生内容、未超时的情况下尝试下一个已配置模型，不在文本或工具参数流中断后自动切换。CI 使用 mock 和本地 SSE 协议夹具，**不代表真实供应商已通过在线验证**。

## 调试工作台与执行追踪

- 对话始终走连接器：网页测试输入先送往 mock 连接器，再通过 WS 入站，不直接调用 Agent。真实平台的消息来自各自连接器；不支持网页注入的连接器只读展示入站消息。
- 会话原文持久化，模型请求带最近 30 条范围内的历史（含当前消息），不把后续入站消息混入较早请求。没有全量历史自动压缩。
- 只读工具为 `conversation_read`、`math_calculate`、`agent_delegate`。member 的每次工具调用由独立守卫模型检查，拒绝或守卫不可用会停止该 Run；admin/owner 按设计跳过守卫，其他代码权限门禁仍生效。
- subagent 仅开放固定 `summarizer` 模板，每批 1 至 4 个并行任务；独立上下文、继承步骤身份、无工具和再派发权限。子任务不自行发消息，由主 Agent 汇总回复。
- 单 Run 最多 16 次模型请求（含守卫及子任务）、12 次工具调用、每个 Agent 最多 8 轮；累计输出额度为主 Agent 单次输出上限的 4 倍。父取消/超时传递给子调用，相同工具和参数重复调用会终止循环。
- 每个 Agent、LLM、工具、派发节点持久化记录父子关系、状态、实际参数、返回值、开始/结束时间、耗时和可用的用量；LLM 记录首 token 延迟。缺失的测量显示“未记录”，不补假值。
- 右侧“请求”是传给供应商适配器的**标准化请求快照**，不是原始 HTTP 抓包。不包含认证头、API key 或 SDK 凭据，但会包含会话资料，访问仍应受本机账号/API token 保护。旧记录没有请求树时明确提示，不反推或伪造数据。
- 守卫与总结员当前复用主 Agent 的模型回退列表，尚未提供它们各自的配置编辑页。MCP 工具、外部副作用确认、完整规划图和更多领域模板仍待实现。
- 前端为自主实现的组件与样式，默认深色中性主题，颜色、间距、圆角集中在 `frontends/console/src/styles/tokens.css`。控件基于原生 HTML，复杂下拉使用无样式的 Radix Select 处理键盘与焦点语义。

## 仓库结构

```text
frontends/
  console/          独立 React + Vite 调试台项目，后续前端作为同级项目增加
backends/
  server/           HTTP API、配置/凭据、WS 连接器客户端、应用组装
  mock-connector/   独立 WS 服务端、持久化事件日志、模拟消息入口
contracts/
  api/              前后端共享的 Zod DTO、类型化客户端、API Schema
packages/
  protocol/         连接器帧、消息校验、身份基础类型
  core/             Agent runner、上下文、发言判断、Run 和投递编排
  domains/          领域 Agent 定义（当前启用 chat.main）
  models/           统一模型事件、路由、mock 和官方 SDK 适配器
  tools/            工具注册/权限门禁、执行器接口与 mock
  store/            SQLite 连接、迁移、归档及各类 repository
tests/              跨包单元测试与真实 WS/HTTP 集成测试
```

`frontends` 和 `backends` 是可独立启动、构建的应用项目，`contracts` 是跨端契约，`packages` 是平台运行时库，不是独立微服务。全部项目保留在同一个 monorepo，共用 pnpm workspace、锁文件和根目录工程配置，不拆分 Git 仓库。公共入口 `index.ts` 只导出 API，包内部直接导入具体模块。workspace 使用 `exports` 声明公共边界；开发时用 `development` 条件读取 TS，构建后默认读取 `dist`。

只开发调试台时可在根目录运行 `corepack pnpm dev:console`，或在 `frontends/console` 下运行 `corepack pnpm dev`。后端与连接器分别使用 `dev:server`、`dev:connector`，完整联调仍用 `dev`。单独构建前端用 `corepack pnpm build:console`，会先构建共享契约，不要求构建后端。

前端只依赖共享契约和浏览器 UI 库，不直接引用后端、SQLite、模型 SDK 或 Agent 运行时。后续增加移动端、用户门户等前端时，创建 `frontends/<name>/package.json` 并依赖 `@agent-platform/api-contracts` 即可。确实需要跨前端复用的 UI 再提取成独立包，不提前建立空库。

## 配置与数据

可将 `.env.example` 复制为 `.env`。服务端、mock 连接器和 Vite 代理从仓库根目录读取它；已有进程环境变量优先。

数据存放在根目录 `.data/`：

- `platform.sqlite`：配置、归档、工单/Run、投递、审计；SQLite WAL。
- `mock-connector.sqlite`：连接器稳定 ID、事件序列和动作结果，支持重启续传。
- `master.key`：AES-256-GCM 加密供应商密钥所需的主密钥。

**备份时必须同时保留数据库和 master.key；丢失主密钥无法解密供应商凭据。** 加密防止数据库直接泄露明文，但同一 OS 账号能够读取主密钥；Windows 文件保护依赖所在目录的 ACL，不能把它当成独立密钥管理服务。不要提交 `.data/` 或 `.env`。定期在线备份尚未实现。

默认只监听回环地址，供本机调试。设置 `API_TOKEN` 后，在调试台“API 认证”输入 token（仅保存在浏览器内存），API 请求使用 `Authorization: Bearer …`。非回环监听要求至少 24 字符的 token，但本版本仍按本机开发设计，**不应直接暴露公网**；没有完整登录、RBAC 管理界面或生产部署加固。

## API 契约

前端只依赖 `contracts/api`（包名仍为 `@agent-platform/api-contracts`），不导入数据库类型。请求和响应均经 Zod 校验；密钥不进入响应。OpenAPI 从相同 Schema 生成。

主要接口（前缀 `/api/v1`）：

| 方法       | 路径                          | 用途                              |
| ---------- | ----------------------------- | --------------------------------- |
| GET        | `/health`                     | 平台与连接器状态                  |
| GET / POST | `/providers`                  | 列表 / 新建供应商                 |
| PATCH      | `/providers/:id`              | 修改配置或替换凭据                |
| POST       | `/providers/:id/test`         | 指定模型的小请求测试              |
| GET / POST | `/models`                     | 列表 / 添加模型                   |
| PATCH      | `/models/:id`                 | 修改模型元数据                    |
| GET        | `/agents`                     | Agent 与当前绑定                  |
| PUT        | `/agents/:id/model-binding`   | 顺序模型绑定、温度、预算          |
| GET        | `/conversations`              | 最近会话目录（最多 500 个）       |
| GET        | `/conversations/:id/messages` | 每页 50 条；`cursor` 获取更早记录 |
| GET        | `/runs`                       | 每页 50 条；`cursor` 获取更早记录 |
| GET        | `/runs/:id`                   | 单次执行和 trace                  |
| GET        | `/runs/:id/execution`         | 实际请求、工具、派发的父子节点树  |
| GET        | `/tools`                      | 当前内置只读工具与参数契约        |
| GET        | `/deliveries`                 | 投递状态                          |
| POST       | `/simulator/messages`         | 通过 mock 连接器发送模拟消息      |

修改配置需携带当前 `revision`；过期返回 `409 REVISION_CONFLICT`。列表分页响应为 `{ items, nextCursor }`。会话消息每页按时间线排列，Run 按最新优先。UI 当前展示最新一页，API 支持继续分页。

错误格式为 `{ error: { code, message, requestId, fieldErrors? } }`。前端通过 `ApiClient` 统一处理请求、类型和响应校验。尚未提供删除配置接口，以免破坏已有绑定及历史数据。

## 构建与验证

```powershell
corepack pnpm check
```

包含 workspace 构建、严格 TypeScript 检查（含测试）及测试。测试覆盖协议校验、事件去重/缺口、身份来源、沉默、回显防循环、预算、回退、凭据加密、配置冲突、完整 WS 投递与重启续传。Node 24.14 使用 `node:sqlite` 时会输出 experimental 警告。

构建后可分别运行：

```powershell
corepack pnpm --filter @agent-platform/mock-connector start
corepack pnpm --filter @agent-platform/server start
```

分别在两个终端运行。服务端会托管已构建的调试台，可直接访问 3100 端口。

## 恢复语义与当前边界

- 入站事件与消息归档事务提交后才 ack；重复事件不会重复触发 Run。
- 单次消息对应一次性工单与 Run；当前最多 8 个活跃执行，尚无会话公平调度。
- 结果和待发投递一起提交；离线时保留 pending，重连后继续发送。
- 发送后丢失结果标记 unknown，不盲目重发。重启时中断的生成标为失败，不假装具备节点检查点恢复。
- mock 事件日志持久化，暂不实现日志清理；真实连接器的续传补洞、能力降级、令牌桶限速和长消息分条仍待实现。超出连接器字数上限会拒绝发送，不截断内容。
- 工具 registry 已接入上述内置只读工具与固定总结员派发；external 操作和缺失的 member 守卫均拒绝。没有真实 MCP、外部确认流程或任意代码执行。
- 未实现完整研究/编码主 Agent、长期记忆、人设润色、LSP 沙盒、周期/webhook 调度及完整观测平台；MockExecutor 明确返回 `verified: false`。
- 17 号文档的 Wake/租约/条件版本等草案未作为正式接口落地。
