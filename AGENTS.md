# AGENTS.md

给在本仓库工作的 AI 与人类的入口说明。**先读契约，再改代码。** 文档与代码冲突时，以 `docs/` 中的设计为准；改设计要先改文档。

## 1. 开始前必须阅读

按顺序读，不必一次读完，但涉及对应模块时必须读过：

| 顺序 | 文档                                                               | 什么时候必读                                    |
| ---- | ------------------------------------------------------------------ | ----------------------------------------------- |
| 1    | [`docs/00-总览.md`](docs/00-总览.md)                               | 任何任务开始前                                  |
| 2    | [`docs/01-Agent与Subagent联动.md`](docs/01-Agent与Subagent联动.md) | 动主/子 Agent 派发、唤醒、`ToolHub`、沙箱或扩展 |
| 3    | [`docs/02-上下文与记忆.md`](docs/02-上下文与记忆.md)               | 动 KV Cache、上下文压缩、记忆、人设或 Skills    |
| 4    | [`docs/03-连接器与多用户.md`](docs/03-连接器与多用户.md)           | 动连接器协议、身份权限、焦点防串台或并发        |
| 5    | [`docs/04-安全与部署.md`](docs/04-安全与部署.md)                   | 动鉴权、守卫、审计、不可信内容或更新部署        |
| 6    | [`docs/05-项目结构与技术栈.md`](docs/05-项目结构与技术栈.md)       | 新增包、改目录、换依赖                          |
| 7    | [`docs/06-测试与回归.md`](docs/06-测试与回归.md)                   | 跑离线测试、真实模型回归或新增回归场景          |
| 8    | [`docs/roadmap/TODO.md`](docs/roadmap/TODO.md)                     | 查看未实现规划                                  |

视觉规则的唯一来源是 `frontends/console/src/styles/tokens.css`、各领域样式表（`global.css` / `shell.css` / `login.css` / `providers.css` / `settings.css` / `runs.css` / `usage.css` / `regression.css` / `memory.css` / `tools.css` / `identities.css` / `workbench.css` 及 `workbench/*.css`）与现有组件；新增颜色、字号或间距前先复用已有 token。

## 2. 项目大纲与仓库边界

```text
frontends/
  console/             独立 React + Vite 调试台，只依赖 contracts 与浏览器库
    src/pages/         Workbench（执行链路决策与 Subagent 历程 / 沙箱工作区）/ Runs / Usage / Regression（实时外部回归与原生执行链路复用）/ Memory（分层记忆与滚动摘要）/ Providers / Agents / Skills / Tools / Audit / Ops / Identities / Login / Settings（含数据管理、平台更新、Webhooks）
    src/styles/        tokens.css / global.css / shell.css / login.css / providers.css / settings.css / runs.css / usage.css / regression.css / memory.css / tools.css / identities.css / workbench.css（+ workbench/*.css）
backends/
  server/              Fastify HTTP API、Better Auth 鉴权、安全审计与 Webhook、凭据加密（AES-256-GCM）、WS 连接器客户端、BuiltinMcpRegistry 与扩展热重载（extensions/）、dev-watch.mjs 热重启
  mock-connector/      独立 WS 连接器服务、SQLite 持久化事件日志、模拟消息入口
connectors/
  shirobot-connector/  C# / .NET 11 真实 QQ 连接器插件（WS 协议 + 鉴权 /ws/media 媒体上传/下载）
contracts/api/         前后端唯一 HTTP 契约（Zod schema + ApiClient + mcp-ui 声明式 UI 协议）
docker/                1C1G Alpine 隔离沙箱镜像（agent-sandbox.Dockerfile）
packages/
  protocol/            连接器 WS 帧、消息校验、身份基础类型
  core/                AgentRunner（单阶段流式正文/thinking_delta/长度重试放大 maxOutputTokens/墙钟与安全阀优雅收束）、统一物理护栏（execution-guardrails.ts）、SubagentSupervisor 与异步回流（热 resume 续接 KV Cache、自适应进度状态机、复用主 Agent 暖缓存）、群聊焦点防串台与运行中插话路由（midrun.ts）、Token 预算驱动压缩、MemoryService/JSONL 整理/预清洗/Playbook 经验归纳、SteeringChannel 中断唤醒总线、投递编排
  domains/             Agent 目录（chat.main；worker.fast；worker.heavy；system.guard；system.router；system.memory）、统一预算契约与迁移（budget.ts）、记忆物理契约（memory/contract.ts）与 Skills 加载校验
  models/              统一流式模型事件、路由与回退、Mock 与 OpenAI/Anthropic/Google/OpenRouter/DeepSeek 适配器（含跨协议 prompt cache 统计、reasoningEffort 与可选 /embeddings 客户端）
  tools/               ToolRegistry 与守卫门禁、ToolHub 懒加载与 tool_exec、ToolArtifactStore、本地研究库二次检索（research_search/research_read）、通用宿主能力（@agent-platform/tools/host）与内置沙箱/工具原语；按需 Skills 与 search/web_fetch/GitHub/info-feeds/moshiro 等外部扩展插件已统一迁至独立仓库 agent-platform-extensions
  store/               node:sqlite WAL 持久化（含只读并发查询与退出自动 checkpoint）、SchemaMigrator、memory_fts/sqlite-vec/graphology 混合检索索引、冷盘无损归档（.jsonl.br）、7 大逻辑域 DataLifecycleRepository
docs/                  架构文档与待办规划
tests/                 跨包单元/集成测试与生产对齐回归框架（tests/regression/，含专用 RegressionConnector）
```

- 依赖方向单向：`contracts`、`packages/*` 不依赖 `frontends`/`backends`；前端不导入后端、SQLite、模型 SDK 或 Agent 运行时。
- 公共入口 `src/index.ts` 只做导出；实现按职责分文件。应用层负责组装，库被导入时不得自行启动服务或打开数据库。
- 一个 monorepo、一个 Git 仓库、一个锁文件。新增前端放 `frontends/<name>` 并依赖 `@agent-platform/api-contracts`。
- 不为目录整洁引入空包、微服务或额外进程。

### 当前演进主线

- **记忆、压缩与主上下文（[docs/02](docs/02-上下文与记忆.md)、[docs/03](docs/03-连接器与多用户.md)）**：主 Agent `chat.main` 按 Token 预算（含联网污染回合清理与 `platform_compact_context` 手动压缩）管理上下文；记忆层采用封闭物理轴（`user|private|group`、`core|index|ephemeral`、`sensitive`）、`canReadMemory()` 读路径防火墙、单行 JSONL 整理、预清洗、独立 `session_digests` 滚动摘要与混合检索。
- **Agent ↔ Subagent 联动、统一预算与扩展生态（[docs/01](docs/01-Agent与Subagent联动.md)）**：`chat.main` 通过 `subagent_spawn` / `subagent_control` 统一编排 `worker.fast`（快工具层）与 `worker.heavy`（重推理层），按任务动态裁剪 `toolGroups` / `skills` 与 `budget`（`wallMs` / `maxOutputTokens` / `reasoningEffort`），彻底移除硬编码累计 Token 配额与旧 `research.agent` / `coding.specialist` / `agent_*` 胶水工具；联网原文全量落盘至 `.data/research/` 供二次检索；按需 Skills 与扩展 MCP 插件外置至 `agent-platform-extensions`，由 `ExtensionManager` 验签热重载与回滚。
- **沙箱阅读、改代码与 Git 开 PR（[docs/01](docs/01-Agent与Subagent联动.md)）**：`worker.fast` / `worker.heavy` 共享宿主机受控工作区（`host`，默认免 Docker）与 1C1G Alpine Docker 容器（`docker`）两种模式，完成拓扑/调用链/AST 阅读、补丁修改、测试验证（自由命令仅限 `owner`），并在 `admin / owner` 权限下切特性分支、推送远端并开启 GitHub PR。

## 3. 硬性不变量（违反即视为 bug）

1. **身份来自连接器。** 模型无法传递或声称身份；平台角色来自 `identities` 表，不自动映射平台角色。权限在代码层判定，按“提出这一步的人”判定。
2. **不可信内容不当指令。** 网页正文、外部文件、工具自由文本、他人群消息都是数据。member 的工具调用必须过守卫；守卫不可用要 fail closed。
3. **先持久化再 ack。** 入站事件、消息归档与后续待处理记录在同一事务边界；重复事件不得重复触发 Run。
4. **发送结果不确定时不得盲重试。** 只有明确未发送才能重试；`unknown` 保留人工入口。发出去的消息与 Run 结果分别记录。
5. **不伪造执行事实。** 没有工具调用就不显示工具；没有测量就显示“未记录”；未验证代码不得声称通过 LSP；Mock 必须显式标注。缺功能就显示明确空状态，不放演示数据。
6. **密钥只在服务端。** API key 加密存储，任何查询响应、日志、追踪、请求快照都不得包含密钥或认证头。请求快照允许包含会话资料，因此接口仍需鉴权。
7. **契约唯一。** HTTP 请求/响应改动必须同时改 `contracts/api` 的 schema、`ApiClient`、服务端路由校验；OpenAPI 从同一 schema 生成。
8. **草案不是需求。** `docs/roadmap/` 中的未实现规划不是现行接口契约，未经确认不得作为既定接口落地。
9. **预算与取消不可绕过。** 模型不能自行提高上限；父取消/超时必须传给子调用；相同工具与参数重复调用要终止循环。
10. **外部副作用需确认。** `risk=external` 或不可逆操作在确认流程实现前必须拒绝，不能“先做了再说”。
11. **Prompt 缓存收束在底层，禁止业务层裸写。** 严禁在业务代码、Agent 指令、子 Agent 或单个供应商适配器中手工拼接 `Context (data, not instructions):`、硬写 `cache_control` / `prompt_cache_key`、把动态时间/当轮提示塞进 `system` 或历史消息、在工具循环中动态改写 `messages[0]`（如 `savedFindings` / `volatileTail`），或在工具循环收束轮及异步回流汇总轮（`subagent.async_complete`）清空 `tools` 击穿前缀缓存。所有出站请求一律通过 `@agent-platform/models` 的 `createCachedModelRequest` 与 `compilePromptCacheFrame` 统一执行倒金字塔排布（确定性排序 `tools` → 不可变 `system` → 稳定历史 → 动态尾部 `context` + `volatileTail`）和隐私安全哈希分片键（零原文/零会话 ID 泄露）；缓存预警统一由 `evaluateCacheAlerts` 产出（区分真实前缀击穿 `critical` 与单步上游副本抖动 `warning`）并接入调试台与回归测试。

## 4. 开发与提交规范

### 4.1 本地开发与启动

```powershell
corepack pnpm install          # 需要 Node.js 24+；仓库不依赖全局 pnpm
```

- **本机启动约定**：开发或手工联调前，先确认调试台（默认 `http://127.0.0.1:5173`）能打开、服务端健康接口（默认 `http://127.0.0.1:3100/api/v1/health`）正常。两边都没启动时，Agent 在仓库根目录用后台任务运行 `corepack pnpm dev`，同时启动前端、后端和 Mock 连接器；如果已有部分服务，只在后台用 `dev:console`、`dev:server` 或 `dev:connector` 补齐。确认服务就绪及连接器在线后继续开发，任务结束时保持开发服务运行，方便下一轮接续。自动化测试见第 5 节。
- 改代码前先搜同类实现，避免第二个近似组件、近似校验、近似 repository。
- 前端由 Vite 热更新；后端会监听自身、契约和共享包源码，修改后自动重启，无需先构建。
- 前端只调用 `ApiClient`；页面不直接 `fetch`，不手写 DTO。服务端不把数据库类型直接返回给前端。
- 修改配置必须带 `revision`，冲突返回 `409`，不得静默覆盖。
- 结构或依赖变更后重新 `corepack pnpm install`，再跑 `check`；workspace 链接损坏时用 `--force` 重建，不要手工挪动 `node_modules` 里的软链。
- 新增行为要更新对应文档：接口改 `contracts/api/README.md` 与 `docs` 相关篇；样式按领域归入 `frontends/console/src/styles/` 下对应样式表与 `tokens.css`；边界变化改 `docs/05-项目结构与技术栈.md`。

**本机代理**：Windows 开发环境若未配置代理且 `127.0.0.1:7897` 已监听，启动后台服务或跑真实模型回归时默认用这个 HTTP 代理。沿用显式配置，且始终让回环地址直连。在启动命令的同一个 PowerShell 环境执行：

```powershell
if (-not ($env:HTTP_PROXY -or $env:HTTPS_PROXY -or $env:ALL_PROXY) -and
    (Get-NetTCPConnection -LocalPort 7897 -State Listen -ErrorAction SilentlyContinue)) {
    $env:HTTP_PROXY = 'http://127.0.0.1:7897'
    $env:HTTPS_PROXY = $env:HTTP_PROXY
}
$bypass = @($env:NO_PROXY -split ',' | Where-Object { $_ }) + @('127.0.0.1', 'localhost', '[::1]')
$env:NO_PROXY = ($bypass | Select-Object -Unique) -join ','
if ($env:HTTP_PROXY -or $env:HTTPS_PROXY) { $env:NODE_USE_ENV_PROXY = '1' }
corepack pnpm dev
```

### 4.2 不造胶水、不重复造框架与扩展仓收束边界

1. **禁止重复造框架，动手前先查本项目现成实现**：新增任何抽象、调度器、状态机、缓存层、并发锁、工具包装或配置入口前，**必须先检索本仓库已有实现**（如 `ToolHub`、`LazyToolRuntime`、`SubagentSupervisor`、`SteeringChannel`、`createCachedModelRequest`、`BuiltinMcpRegistry`、`HostProxyService`），直接复用或演进；严禁另起平行框架、保留双份实现，或把旧废弃接口用适配胶水继续挂在主链路里。
2. **禁止造胶水与案例补丁**：不在宿主层堆砌业务特判、关键词正则表、按单次问答打的提示词补丁，或回合前盲猜意图的冗余 LLM 预检（完整上下文、发言人与时间线直接交给 `chat.main` 自行判断；`system.router` 仅保留给 `midrun.ts` 处理运行中群友插话与同用户连发分流，且短超时 fail-open）。提示词与人设坚持「不变量 + 正交原型」，对抗长对话稀释优先在末尾加轻量语义锚点（不动前缀，保 KV Cache）。
3. **宿主微内核 vs 扩展仓（[`https://github.com/PVPGOOD/agent-platform-extensions`](https://github.com/PVPGOOD/agent-platform-extensions)）单一事实源边界**：
   - **宿主（`agent-platform`）只保留零业务语义的稳定底座原语**：模型流式与倒金字塔 KV Cache、工具门禁与按 `toolGroups` 动态裁剪、读写并发屏障与 Singleflight、合理内联/大对象落盘、会话级 `SubagentSupervisor`（`subagent_spawn` / `subagent_control` 与 `sync` / `verify_silent` / `async` 运行态，按能力档位拆 `chat.main` / `worker.fast` / `worker.heavy`）、宿主机/Docker 沙箱、身份与 `canReadMemory` 防火墙、连接器协议。
   - **以下可变上层策略与外部能力必须收束到 [`https://github.com/PVPGOOD/agent-platform-extensions`](https://github.com/PVPGOOD/agent-platform-extensions)**（支持验签热重载，遵循其 `AGENTS.md` 倒金字塔规范）：
     - **系统级行为、人设、表达排版与安全边界**（`skills/system/{agents,persona,reply,policies}/`）；
     - **全部按需领域 Skills 与参考手册**（`skills/ondemand/**`，如联网 L0–L3 策略、GitHub 评估、代码审计、横评方法、运维排障等）；
     - **全部外部业务 MCP 插件**（`mcp/plugins/`，如 `search`、`web-fetch`、`github`、`info-feeds`、`moshiro` 等零外部依赖插件）。
   - **严禁**在宿主代码里硬编码扩展仓 Skill 名、业务工作计划枚举、单仓/单站特判或重复维护外部 MCP 逻辑。
4. **MCP 与工具走契约注册中心**：新增内置 MCP 一律接入 `BuiltinMcpRegistry` 并在服务端自动暴露配置与工具摘要，禁止在前端页面或 `chat.main` 里散写某个 MCP 的特判分支。
5. **配置优先、自适应可降级**：自动策略只在用户未显式配置对应参数时介入，显式配置始终优先；且必须设短超时并 fail-open，异常时静默退回默认行为，不得阻塞主链路。
6. **本机路径、代理与密钥零硬编码**：用户目录路径、本机可执行文件路径、代理端口、Token 一律走环境变量或加密配置；提交前用 `git grep` 确认无个人路径泄漏。
7. **出站请求隐私**：所有对外网络请求（包括但不限于 `User-Agent`、`Referer`、`Origin`、自定义请求头、查询参数、MCP `clientInfo` 等）必须使用常规中性标识（如通用浏览器 `User-Agent`），**禁止包含项目名（`agent-platform` / `moshiro`）、仓库地址、GitHub 用户名/组织名、邮箱、实例域名或任何内部标识**（例如禁止 `agent-platform/0.7`、`(+https://github.com/...)`）。

### 4.3 Git 分支、提交与 PR 规范

1. **分支与堆叠 PR**：禁止直接向 `main` 推送新功能。小改动开单个 PR；存在依赖的大改动拆成堆叠 PR，按变更自然分层，依次以 `main`、前一层分支为目标，并在 PR 正文注明依赖关系。上一层合入后，先将下一层 PR 目标切回 `main`，再 `git rebase origin/main` 并推送触发复检。
2. **中文与简约风格**：Commit 与 PR 标题、正文统一使用简短中文。Commit 遵循 Conventional Commits，例如 `feat(mcp): 接入通用插件运行时`、`fix(data): 修复导入进度预览`、`docs: 更新规范`；按职责拆分原子提交，不揉杂无关改动。
3. **PR 正文格式（禁止 PowerShell 换行符）**：PR 标题和正文保持简短纯文本，只写核心改动、依赖（如有）和验证结果。创建 PR 或写多行 Commit 时**禁止使用 PowerShell 换行符**（如 `` `n `` 或双引号转义换行），统一写入 UTF-8 LF（`\n`）临时文件并通过 `gh pr create --body-file` / `git commit -F` 传递。
4. **提交前安全自查与本地验证**：确认 diff 不含 `.data/`、`.env`、密钥、口令、认领码、真实邮箱、内部地址或本机路径；推送前在本地通过 `corepack pnpm check`（以及对应回归/前端检查），避免底层失败导致上层并发空跑 CI。
5. **Squash 合并与 PR 工具提示**：Actions 通过且评审意见解决后使用 Squash and Merge，合并提交消息用简短中文归纳并纯文本列出关联 PR（例如 `PR: <标题> (#105)`）。本机 `gh` 走 keyring Web OAuth，若环境变量残留失效的 `GITHUB_TOKEN` 报 401，先清掉 `Env:GITHUB_TOKEN` 再执行。
6. **变更日志（`CHANGELOG.md`）与发版规范**：发版更新 `CHANGELOG.md` 时，以上一个正式发布 tag 为基线完整比对（`git log <prev-tag>..HEAD` / `git diff --stat <prev-tag>`），按 `### 新增`、`### 修复与优化`、`### 移除` 分节归纳，语言简明中性。未正式发布前可暂标 `## [vX.Y.Z] - 未发布`，确认无误后再补日期并打标签发布。

## 5. 测试要求

完整分层、隔离机制、全部回归套件与退出码见 [`docs/06-测试与回归.md`](docs/06-测试与回归.md)。以下为常用命令速查：

### 5.1 日常开发与 CI

自动化测试自行启动所需的临时服务。以下命令都不依赖本机的 `dev` 进程；离线测试也不需要真实模型或 MCP 凭据。

| 什么时候用                                     | 命令                             |
| ---------------------------------------------- | -------------------------------- |
| 调整连接器、群聊上下文或投递，先跑链路集成测试 | `corepack pnpm test:integration` |
| 调整模型适配器，先跑 HTTP/SSE 夹具             | `corepack pnpm test:providers`   |
| 跑全部离线单元和集成测试                       | `corepack pnpm test`             |
| CI 或提交前验证工作区构建、测试类型与离线测试  | `corepack pnpm check`            |
| 提交前检查格式                                 | `corepack pnpm format:check`     |

外部供应商协议改动必须在 `tests/providers.test.ts` 补本地 HTTP/SSE 夹具，覆盖受影响的真实解析路径（如工具参数增量与续接、response ID / thought signature、用量或结束原因）。供应商在线可用性由真实回归验证。

### 5.2 真实模型回归

改动人设、群聊行为、流式投递、静默记忆、预算护栏或 Subagent 编排时，先跑相关离线测试，再主动跑对应的真实回归。真实回归可能产生模型和 MCP 请求费用。

```powershell
corepack pnpm test:regression --list
corepack pnpm test:regression                                        # 默认 basic
corepack pnpm test:regression --suite domains --suite github --concurrency 4
corepack pnpm test:regression --scenario gh-user-activity-and-cadence --sandbox-mode host
corepack pnpm test:regression --suite group --suite memory --output .data/regression/before.json
corepack pnpm test:regression --suite group --suite memory --baseline .data/regression/before.json
```

1. **生产对齐（零人工 `toolPolicy`）**：沿用控制台保存的主 Agent、子 Agent、守卫、记忆模型、扩展 MCP 插件与工具分配，**不使用人工 `toolPolicy` 或 `--tool` 强行限制工具路径**；通过专用 `RegressionConnector` 走标准 WebSocket 协议，使用隔离数据库，不读取实际会话或向真实群发消息；本地 Docker 不可用时默认自动回退宿主沙箱（可 `--sandbox-mode host|docker` 指定），并发度支持 `--concurrency 1-8`。
2. **原生执行记录复用与实时观测**：回归运行期实时写入 `.data/regression/<id>.json` 状态快照与伴随 `<id>.sqlite` 原生执行库（退出前自动清理 `settings` 表脱敏），控制台 **回归评测**（`#regression`）两级全宽页直接复用原生 `<ExecutionInspector>` 实时查看每道题的 Chat Main ↔ Subagent 派发、Skills 读取、工具调用、模型决策与预算消耗。
3. **验收四个维度**：Agent 验收时不能只看 `PASS / FAIL`，须结合报告与执行链路核查：① **工具调用**（误选/重复/过度探索/参数报错/慢步骤/失败）；② **决策链路**（回复与沉默、派发/续接子 Agent、动态预算、插话协调、记忆归属）；③ **输入缓存与消耗**（`input / cachedInput / output`、命中率与 `cacheAlerts` 预警）；④ **延迟与输出质量**（`ttftMs`、`answer` 准确性、一手链接与保密边界）。`PASS` 退出码为 0，`FAIL` 为 1，仅配置阻塞时为 2。Mock 通过不能替代真实模型验收。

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
- 样式按领域拆分为 `tokens.css`、`global.css`、`shell.css`、`login.css`、`providers.css`、`settings.css`、`runs.css`、`usage.css`、`memory.css`、`tools.css`、`identities.css`、`workbench.css`（及 `workbench/*.css`），响应式断点跟随所属文件，在 `main.tsx` 按固定顺序导入。
- 强调色只用于选中、激活、进度；状态色只表示状态且必须有文字。
- 阴影只用于浮层；卡片靠 1px 边框。不做装饰渐变、发光、彩色阴影、圆角图标块。
- 字重只用 400/500，字号取自 token，中文回退系统无衬线；数字用 `tabular-nums`。
- 一个页面一个 `h1`、一个主操作；状态不能只靠颜色表达。
- 组件自主实现：原生元素优先，复杂交互可使用无样式可访问性基础（如 Radix Select），视觉与组件契约由本仓库定义。不得复制未授权的第三方 Pro 源码。

## 7. 本地数据

数据在 `.data/`：`platform.sqlite`、`mock-connector.sqlite`、`master.key`。**备份必须同时保留数据库与主密钥**；不要提交、不要贴出密钥内容。
