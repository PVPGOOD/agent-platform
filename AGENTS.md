# AGENTS.md

给在本仓库工作的 AI 与人类的入口说明。**先读契约，再改代码。** 文档与代码冲突时，以 `docs/` 中的设计为准；改设计要先改文档。

## 1. 开始前必须阅读

按顺序读，不必一次读完，但涉及对应模块时必须读过：

| 顺序 | 文档 | 什么时候必读 |
|---|---|---|
| 1 | [`docs/00-总览.md`](docs/00-总览.md) | 任何任务开始前 |
| 2 | [`docs/15-项目结构与技术栈.md`](docs/15-项目结构与技术栈.md) | 新增包、改目录、换依赖 |
| 3 | [`docs/01-连接器协议.md`](docs/01-连接器协议.md) | 动连接器、帧、事件、投递 |
| 4 | [`docs/02-群聊与多用户.md`](docs/02-群聊与多用户.md) | 动身份、权限、发言判断 |
| 5 | [`docs/05-工具与来源.md`](docs/05-工具与来源.md)、[`docs/06-安全.md`](docs/06-安全.md) | 动工具、MCP、守卫、不可信内容 |
| 6 | [`docs/09-记忆.md`](docs/09-记忆.md)、[`docs/10-上下文与缓存.md`](docs/10-上下文与缓存.md)、[`docs/11-人设与表达.md`](docs/11-人设与表达.md) | 动记忆、缓存压缩、人设与流式分段 |
| 7 | [`docs/roadmap/TODO.md`](docs/roadmap/TODO.md) | 查看待实现规划与专题设计 |

视觉规则的唯一来源是 `frontends/console/src/styles/tokens.css`、分领域样式表（`shell.css` / `providers.css` / `settings.css` / `runs.css` / `workbench.css`）与现有组件；新增颜色、字号或间距前先复用已有 token。

## 2. 项目大纲与仓库边界

```text
frontends/
  console/             独立 React + Vite 调试台，只依赖 contracts 与浏览器库
    src/pages/         Workbench（持久化执行工作区/消息级统计/历史分页/流式回答）/ Runs / Memory / Providers / Agents / Tools
    src/styles/        tokens.css / global.css / shell.css / providers.css / settings.css / runs.css / workbench.css
backends/
  server/              Fastify HTTP API、凭据加密（AES-256-GCM）、WS 连接器客户端、BuiltinMcpRegistry 与 MCP 桥接、应用组装
  mock-connector/      独立 WS 连接器服务、SQLite 持久化事件日志、模拟消息入口
connectors/
  shirobot-connector/  C# / .NET 11 真实 QQ 连接器插件（WS 协议 + 鉴权 /ws/media 媒体上传/下载）
contracts/api/         前后端唯一 HTTP 契约（Zod schema + ApiClient + OpenAPI 生成源）
docker/                1c1g Alpine 隔离沙箱镜像（agent-sandbox.Dockerfile）
packages/
  protocol/            连接器 WS 帧、消息校验、身份基础类型
  core/                AgentRunner（单阶段流式正文/thinking_delta/长度重试/最终轮收束）、群聊焦点防串台、256k 上下文与时间锚定、Token 阈值驱动 Compact、非阻塞后台记忆、投递编排
  domains/             Agent 定义与目录（主 Agent chat.main 含精简永久角色契约与 256k 上下文；2 个正交子 Agent：research.agent 深度并发调研与社区方案检索、coding.specialist 沙箱阅读/PoC 验证/改代码与开 PR；内部 system.guard；后台 system.memory）
  models/              统一流式模型事件、路由与回退、Mock 与 OpenAI/Anthropic/Google 适配器（含跨协议 prompt cache 统计与 reasoningEffort）
  tools/               ToolRegistry 与守卫门禁、ToolArtifactStore（大结果落盘与 grep/分段读）、本地研究库二次检索（research_search/research_read）、内置 MCP（混合搜索/GitHub/web_fetch+CloakBrowser/info-feeds 含安全情报/Docker 沙箱文件、代码分析与 git 推送开 PR）
  store/               node:sqlite WAL 持久化（退出自动 checkpoint）、Archive/Run/Execution/Delivery/Settings/Memory/Research Repository
docs/                  长期维护架构文档 + roadmap/ 待实现规划
tests/                 跨包单元/集成测试与真实模型回归套件（tests/regression/）
```

- 依赖方向单向：`contracts`、`packages/*` 不依赖 `frontends`/`backends`；前端不导入后端、SQLite、模型 SDK 或 Agent 运行时。
- 公共入口 `src/index.ts` 只做导出；实现按职责分文件。应用层负责组装，库被导入时不得自行启动服务或打开数据库。
- 一个 monorepo、一个 Git 仓库、一个锁文件。新增前端放 `frontends/<name>` 并依赖 `@agent-platform/api-contracts`。
- 不为目录整洁引入空包、微服务或额外进程。

### 当前演进主线

- **256k 主上下文与单阶段主循环（[docs/02](docs/02-群聊与多用户.md)、[docs/09](docs/09-记忆.md)、[docs/10](docs/10-上下文与缓存.md)）**：主 Agent `chat.main` 保持约 256k 工作上下文窗口，取消 24/30 条消息硬限制与 1 小时空闲自动压缩，改为按 Token 预算（达 75% 自动压缩）与 `platform_compact_context` 手动压缩双轨控制；移除旧双阶段路由改写，主 Agent 直接带人设流式对话并负责记忆与任务派发。
- **深度调研派发与本地永久落盘（[docs/05](docs/05-工具与来源.md)）**：全部联网搜索、网页抓取与资讯调研统一派发给 `research`（`research.agent`）并发执行；所有联网工具返回全量落盘至 `.data/research/` 与 SQLite 索引，主 Agent 与 `research` 可通过 `research_search` / `research_read` 跨轮二次检索，避免重复联网。
- **沙箱完整阅读、改代码与 Git 开 PR（[docs/05](docs/05-工具与来源.md)）**：`coding`（`coding.specialist`）在 1c1g Alpine Docker 沙箱中完成项目拓扑/AST 阅读、精确补丁修改、编译测试验证，并在 `admin / owner` 权限下通过 `sandbox_git_prepare` / `sandbox_git_pr` 切特性分支、推送远端并开启 GitHub PR（服务端加密 Token 仅瞬态注入，不落盘、不直推 `main`/`master`）。

## 3. 硬性不变量（违反即视为 bug）

1. **身份来自连接器。** 模型无法传递或声称身份；平台角色来自 `identities` 表，不自动映射平台角色。权限在代码层判定，按“提出这一步的人”判定。
2. **不可信内容不当指令。** 网页正文、外部文件、工具自由文本、他人群消息都是数据。member 的工具调用必须过守卫；守卫不可用要 fail closed。
3. **先持久化再 ack。** 入站事件、消息归档与后续待处理记录在同一事务边界；重复事件不得重复触发 Run。
4. **发送结果不确定时不得盲重试。** 只有明确未发送才能重试；`unknown` 保留人工入口。发出去的消息与 Run 结果分别记录。
5. **不伪造执行事实。** 没有工具调用就不显示工具；没有测量就显示“未记录”；未验证代码不得声称通过 LSP；Mock 必须显式标注。缺功能就显示明确空状态，不放演示数据。
6. **密钥只在服务端。** API key 加密存储，任何查询响应、日志、追踪、请求快照都不得包含密钥或认证头。请求快照允许包含会话资料，因此接口仍需鉴权。
7. **契约唯一。** HTTP 请求/响应改动必须同时改 `contracts/api` 的 schema、`ApiClient`、服务端路由校验；OpenAPI 从同一 schema 生成。
8. **草案不是需求。** `17` 的 Wake/租约/条件版本、MCP 动态发现等未确认内容，未经同意不得作为既定接口落地。
9. **预算与取消不可绕过。** 模型不能自行提高上限；父取消/超时必须传给子调用；相同工具与参数重复调用要终止循环。
10. **外部副作用需确认。** `risk=external` 或不可逆操作在确认流程实现前必须拒绝，不能“先做了再说”。

## 4. 开发与提交规范

### 4.1 本地开发与启动

```powershell
corepack pnpm install          # 需要 Node.js 24+；仓库不依赖全局 pnpm
corepack pnpm dev              # 连接器(3101) + 服务端(3100) + 调试台(5173)
corepack pnpm dev:console      # 只改前端
corepack pnpm build:console    # 只构建前端与契约（3100 服务端可直接托管 dist，5173 被占用时推荐）
corepack pnpm check            # build + typecheck（含测试）+ test
corepack pnpm format           # 提交前格式化
corepack pnpm format:check     # 校验格式
```

- 改代码前先搜同类实现，避免第二个近似组件、近似校验、近似 repository。
- `dev` 与 `dev:server` 使用 `--conditions=development --import tsx --watch-path` 直接监听 `backends/server/src`、`contracts/api/src` 及 `packages/*/src`，本地修改上述任意源码都会自动热重启，无需手工 `build`；前端 Vite 已排除 `@agent-platform/api-contracts` 预构建缓存以支持契约热更新。提交前仍须跑 `corepack pnpm check` 验证完整构建。
- 本地若启用 HTTP 代理访问外网模型/GitHub，**务必同时设置 `NO_PROXY=127.0.0.1,localhost`**，防止本地连接器与回环接口误走代理。
- 前端只调用 `ApiClient`；页面不直接 `fetch`，不手写 DTO。服务端不把数据库类型直接返回给前端。
- 修改配置必须带 `revision`，冲突返回 `409`，不得静默覆盖。
- 结构或依赖变更后重新 `corepack pnpm install`，再跑 `check`；workspace 链接损坏时用 `--force` 重建，不要手工挪动 `node_modules` 里的软链。
- 新增行为要更新对应文档：接口改 `contracts/api/README.md` 与 `docs` 相关篇；样式按领域归入 `frontends/console/src/styles/{shell,providers,settings,runs,workbench}.css` 与 `tokens.css`；边界变化改 `docs/15`。

### 4.2 减少硬编码与泛化设计原则

1. **语义判断交给轻量 LLM，不堆关键词正则表**：对话意图、情绪/查询/排错档位分类（见 `packages/core/src/agents/sampling.ts`）由轻量无思考模型结合最近上下文输出标签（`casual / lookup / deep`），不靠在代码里维护长串中英文关键词白名单。
2. **提示词与人设用「不变量 + 正交原型」，不一句句打场景补丁**：修改 `persona.ts` 或 `agent.ts` 时优先抽象通用规则，禁止把单个仓库名、单次具体问答或临时口癖补丁硬编码进系统提示词；对抗长对话/工具输出稀释优先在最末尾加轻量语义锚点（不改动前缀历史，保 KV Cache）。
3. **MCP 与工具走契约注册中心，不向调用方泄漏硬编码**：新增内置 MCP 一律接入 `BuiltinMcpRegistry` 并在服务端自动暴露配置与工具摘要，禁止在前端页面或 `chat.main` 里散写某个 MCP 的特判分支。
4. **配置优先、自适应可降级**：自动策略（如语义采样路由）只在用户未显式配置对应参数时介入，显式配置始终优先；且必须设短超时并 fail-open，异常时静默退回默认行为，不得阻塞主链路。
5. **本机路径、代理与密钥零硬编码**：用户目录路径、本机可执行文件路径、代理端口、Token 一律走环境变量或加密配置；提交前用 `git grep` 确认无个人路径泄漏。

### 4.3 Git 分支、提交与 PR 规范

- **禁止直接向 `main` 推送新功能**：一律先 `git fetch origin main`，从最新 `origin/main` 切出语义化分支（如 `feat/<topic>`、`fix/<topic>`、`refactor/<topic>`），通过 PR 合并；若 `main` 有新提交（尤其是 squash merge 之后），开 PR 前先 `git rebase origin/main` 保持线性无冲突。
- **Conventional Commits + 原子提交**：格式 `<type>(<scope>): <description>`（如 `feat(workbench): ...`、`refactor(console): ...`、`fix(models): ...`、`docs(search): ...`），按职责拆分独立可编译的 commit，不把无关改动揉成一个大提交。
- **提交前必跑检查**：`corepack pnpm format:check`、`corepack pnpm build`、`corepack pnpm typecheck`、`corepack pnpm test` 全部通过后再提交与开 PR；严禁提交 `.data/`、`.env`、密钥或真实用户数据。
- **PR 创建提示**：本机 `gh` 已通过 keyring 绑定 Web OAuth 登录；若环境变量残留失效的 `GITHUB_TOKEN` 导致 `gh` 报 401，先在当前终端清掉 `Env:GITHUB_TOKEN` 再执行 `gh pr create`。

## 5. 测试要求

### 5.1 单元与集成（每次提交必跑）

`corepack pnpm test` 使用 `node:test` + `tsx`，覆盖：

- 协议编解码、非法帧、事件去重与缺口、ack 水位；
- 身份来源与角色、发言沉默、bot 回显防循环；
- 预算、模型回退（仅在尚未产出内容时）、输出上限；
- 工具白名单、守卫拒绝、只读副作用边界；
- 工具循环续接、subagent 派发与独立上下文、连续会话历史；
- 凭据加密与篡改检测、配置版本冲突、鉴权与 Host/Origin 校验；
- 完整 WS 链路、离线投递、`unknown` 不重试、重启恢复语义。

改动涉及外部供应商协议时，**必须新增本地 SSE/HTTP 夹具测试**（参考 `tests/providers.test.ts`），断言真实解析路径：增量工具参数拼接、工具结果续接、response id / thought signature、用量与结束原因。夹具测试只证明协议解析，**不证明真实供应商可用**。

### 5.2 回归测试

目标是发现“行为变了”，不是“代码能编译”。

1. **明确基线**：记录改动前的行为与数据（Run trace、工具序列、TTFT、投递状态、UI 截图或断言结果）。
2. **场景化**：按领域组织用例（研究/编码/对话/群聊行为），覆盖应当沉默、应当调用、应当拒绝、应当派发、应当失败。
3. **用真实链路**：连接器 → 平台 → Agent → 模型/工具 → 投递。不要直接调用 runner 代替端到端验证。
4. **区分模型层次**：CI 默认 Mock；涉及质量的回归需要真实模型。报告要写明哪一层跑过，**Mock 通过不等于质量通过**。
5. **对比并解释差异**：变差要有结论（回归 / 预期变更 / 环境因素）；不允许把失败场景悄悄改成期望值。
6. **回写**：实测数据（TTFT、工具漏调率等）回写到模型画像/配置，不写死在代码里。
7. **失败即停**：回归失败先修，再扩功能。

现有可执行用例在 `tests/`。

**真实 Agent 质量回归**（与 `pnpm test` 分开，允许真实模型和 MCP 请求产生费用）：

```powershell
corepack pnpm test:regression --list
corepack pnpm test:regression                                    # 默认跑 basic 套件
corepack pnpm test:regression --with-mcp --suite persona        # 人设防绕过与口癖语感回归
corepack pnpm test:regression --with-mcp --suite group          # 多人群聊焦点防串台回归
corepack pnpm test:regression --with-mcp --suite tools          # 工具/沙箱/安全情报/二次核实回归
corepack pnpm test:regression --with-mcp --suite research       # 多源调研与 Dig 派发回归
corepack pnpm test:regression --with-mcp --suite all            # 全量回归
corepack pnpm test:regression --baseline .data/regression/before.json
```

- 用例统一收束在 `tests/regression/scenarios.ts`，按 `suite`（`basic` / `persona` / `group` / `tools` / `research`）分组，并支持声明式断言（`checkPersona`、`maxToolCalls`、`expectedSamplingTier`），无需在每个用例里重复写人设或工具计数样板代码。默认只跑 `basic`；其余套件用 `--suite` 或 `--scenario` 显式选择。新增工具或修改 Agent 提示词时，优先用自然用户问题，不在输入里点名要测的工具。根据持久化执行记录判定有没有主动调用目标工具、守卫与执行是否成功、答案能否从本次结果核对；不要把模型自述或恰好答对当作调用证据。
- 沿用控制台保存的主 Agent 模型绑定与回退顺序，使用隔离的 Mock 连接器与临时数据库，不读取实际会话。落到 Mock 模型不算真实质量通过。`--with-mcp` 使用已审核且已分配给 Agent 的工具，`--tool` 只映射测试期望，不改变模型提示词、可见权限或调用策略。缺少工具标记 `BLOCKED`，不记为模型失败，也不能当通过。
- JSON 报告默认在 `.data/regression/`，可用 `--output` 指定基线路径。改动前后用相同的场景版本和绑定，比较工具可见性、调用序列、TTFT、Agent 耗时和端到端投递耗时。未记录的指标保留为空；单次线上延迟不视为稳定性能结论。用例失败退出码为 1；没有失败但存在阻塞时为 2。
- **主动真模型端到端验收**：凡涉及主 Agent 人设与表达风格、流式分段投递、静默主动记忆、工具或搜索策略等行为/质量改动，在通过 Mock 单元测试后，**应主动使用隔离临时库 + 本机已配置的真实模型通过完整 `AgentPlatform` 链路跑一轮端到端实测**（不污染 `.data/platform.sqlite` 里的真实会话），亲自核对真实回复语感、分段数量与实时投递时序、后台记忆静默落库与下轮召回注入是否贴合用户需求，发现偏差先修复再交付。

### 5.3 前端验证（改 UI 必做）

- 四个宽度：**390 / 768 / 1024 / 1440**；两种主题：**light / dark**；三种强调色：**blue / neutral / violet**。
- 断言至少：`document.scrollingElement.scrollWidth <= clientWidth`（无横向溢出）、每页恰好一个 `h1`、关键区域不是空壳。
- 交互检查：键盘 Tab 顺序、下拉可用方向键/Enter/Escape、模态与抽屉焦点进入与返回、关闭后焦点回到触发元素。
- 状态检查：加载（骨架在最终布局内）、空（给出下一步）、错误（就地重试）、成功（原位置确认）、禁用（说明原因）。
- 截图与结论一并给出；不要用“看起来还行”代替断言。

### 5.4 完成标准（Definition of Done）

- `corepack pnpm check` 全绿；`corepack pnpm format:check` 通过。
- 新增/修改行为有对应测试；没有测试要说明原因与手工验证步骤。
- 文档、契约、代码三者一致；未实现的部分明确写出，不伪装完成。
- 没有密钥、真实用户数据、`.data/`、构建产物进入提交。
- 汇报时写清：做了什么、哪些是模拟/未验证、还剩什么。

## 6. 视觉与前端

- 只使用语义 token（`--surface`、`--foreground`、`--border`、`--accent`、`--success/warning/danger`），不散写颜色、不直接用色阶、不覆盖组件内部样式。
- 默认**中性强调色（`neutral`）**，克制配色（浅色炭黑主按钮 / 深色白色主按钮），顶栏状态采用中性胶囊 + 状态圆点；可切换蓝色/紫色与浅/深色主题。
- 样式按领域拆分为 `tokens.css`、`global.css`、`shell.css`、`providers.css`、`settings.css`、`runs.css`、`workbench.css`，响应式断点跟随所属文件，在 `main.tsx` 按固定顺序导入。
- 强调色只用于选中、激活、进度；状态色只表示状态且必须有文字。
- 阴影只用于浮层；卡片靠 1px 边框。不做装饰渐变、发光、彩色阴影、圆角图标块。
- 字重只用 400/500，字号取自 token，中文回退系统无衬线；数字用 `tabular-nums`。
- 一个页面一个 `h1`、一个主操作；状态不能只靠颜色表达。
- 组件自主实现：原生元素优先，复杂交互可使用无样式可访问性基础（如 Radix Select），视觉与组件契约由本仓库定义。不得复制未授权的第三方 Pro 源码。

## 7. 常用命令

```powershell
# 只构建前端（含共享契约）
corepack pnpm build:console
# 分别启动
corepack pnpm --filter @agent-platform/mock-connector start
corepack pnpm --filter @agent-platform/server start
# 检查接口
Invoke-RestMethod http://127.0.0.1:3100/api/v1/health
```

数据在 `.data/`：`platform.sqlite`、`mock-connector.sqlite`、`master.key`。**备份必须同时保留数据库与主密钥**；不要提交、不要贴出密钥内容。
