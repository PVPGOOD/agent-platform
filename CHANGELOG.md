# Changelog

本项目遵循 [Semantic Versioning](https://semver.org/)，每次打 `vX.Y.Z` 标签时自动构建多平台发行包并同步发布至 [GitHub Releases](https://github.com/PVPGOOD/agent-platform/releases)。

## [v0.18.1] - 2026-12-27

### 新增

- **Memory v2 控制台分类视图**：重构 `MemoryPanel` 为独立子组件（`MemoryFilterBar`、`SessionDigestsSection`、`MemoryCard`），移除旧版 `群短记忆` 标签，改为 `全部 / 核心常驻 / 按需索引 / 短期动态 / 群共识与背景 / 滚动摘要` 分层切换，并自动聚合归纳类型（`kind`）与高频 `#tag` 主题筛选，卡片展示 `核心/索引/短期` 层级及 `已更新 v{revision}` 修订标记。
- **执行链路决策与 Subagent 历程视图**：拆分 `ExecutionInspector` 为 `trace-helpers.tsx`、`TraceTimeline.tsx` 与 `SubagentJourneyStrip.tsx`；每个 LLM 轮次直接标注决策类型（`直接回复` / `调用 N 个工具` / `派发 Subagent` / `续接 Subagent` / `推理中` / `决策失败`）及目标工具名，链路顶部新增 Subagent 历程总览条（阶段耗时分布条、任务摘要、用量与缓存命中率）。
- **Windows 开发热更新脚本**：新增 `backends/server/scripts/dev-watch.mjs`（启动预扫描 + `fs.watch` + `mtimeMs` 过滤与 250ms 防抖），替换在 Windows 上触发虚假变更重启循环的 `node --watch-path`。

### 修复与优化

- **接入 Memory v2 读路径防火墙并强化主动纠错更新**：在 `MemoryService` 的 `buildPromptView`、`buildSubagentCard`、`recallForTool` 及新增 `domainHints()` 中接入 `canReadMemory` / `extractDomainHints`；更新整理规则明确对照 `existing` 主动纠错/覆盖旧结论，允许全类型（含群记忆）与 `profile ↔ preference` 跨类型 `supersedes` 退役，并增加正文分词相关度排序。
- **修复插件 `encryptedSecrets` 跨机迁移漏重加密**：`backends/server/src/http/routes/data.ts` 的 `transformVaultFields` 补齐 `encryptedSecrets` 字典重加密支持，同步更新 `tests/data-lifecycle.test.ts` 至 `mcp-plugin:github:config`。
- **拆分长文件与清理文档**：拆分 `data-lifecycle.ts`（`data-lifecycle-types.ts`、`data-lifecycle-transfer.ts`）与 `extensions/manager.ts`（`types.ts`、`remote.ts`）；清理无引用的 `callInfoFeedsMcp`、`legacyPhase` 与临时目录前缀；同步更新 `.env.example`（补充 `EXTENSIONS_AUTO_CHECK=0`）、`AGENTS.md`、`README.md`、`docs/00-总览.md` 与 `docs/15-项目结构与技术栈.md`。
- **控制台视觉收束（Moshiro + Material 3）**：浅色主题切为冷灰中性色板并统一 M3 圆角阶梯（`8px` / `12px` / `999px`）；侧边栏按 `核心 / 智能体与扩展 / 安全与运维 / 系统` 分组并使用浮白胶囊激活态与精简底部栏；统一拍平 6 个页面的二级子导航，按钮改为胶囊圆角；供应商与模型左侧列表改为微圆角卡片导航并修复 `Anthropic / Claude` 截断、`myopenrouter` 断词换行及「安全审计」`安全事件` 错位。

## [v0.18.0] - 2026-12-26

### 新增

- **Memory v2 底座、Compact v2 与滚动摘要（`session_digests`）**：新增 `packages/domains/src/memory/contract.ts`（3 封闭物理轴与 `canReadMemory()` / `extractDomainHints()`）、严格单行 JSONL 解析（`packages/core/src/agents/jsonl.ts`）、0-Token 预清洗与静默切段（`chat-sanitize.ts`，支持 `exit_code` JSON 探针剥离、QQ 小程序卡片精简与纯占位段跳过）、`session_digests` 独立表与 `GET/DELETE /conversations/:id/digests` 接口，以及控制台滚动话题摘要区块。
- **混合检索与经验归纳原语**：接入 `sqlite-vec` + `graphology` + `fuseRrf` + SQLite `trigram` FTS5 混合检索（`packages/store/src/memory-index.ts`，无 Embedding 配置自动退化为 `FTS5 + graphology`）、可选 OpenAI 兼容 `/embeddings` 客户端（`packages/models/src/embeddings.ts`）、强类型 `SteeringChannel` 中断唤醒总线（`packages/core/src/runs/steering.ts`）、`activeMemoryHits` 动态多轮指数衰减打分，以及 ACE 风格后台经验归纳器（`playbook-distiller.ts`）。
- **事件感知广播**：复用 `systemEvents` 通道广播 `context.compacted`、`skills.changed` 与 `mcp.changed`。

### 修复与优化

- **拆分 `002_memory_v2` 迁移保留 v1 基线校验和**：将 `session_digests` 与 `memory_fts`（含幂等回填）从 `001-initial.ts` 拆出为独立 `002-memory-v2.ts`，保持 `001_initial` 与 `#112` 完全一致，避免既有 v1 库升级触发 checksum 冲突。
- **显式约束记忆 `scope` 归属并减少主题揉杂**：在 `MEMORY_OUTPUT_CONTRACT` 中显式引入 `scope: "user|group"`，在 `memory-organizer.ts` 纠偏误标为 `scope="user" + kind="background"` 的条目并拦截 `scope="group" + profile/preference`，杜绝个人设备/爱好/健康失眠误落群记忆。
- **修复 `lengthRetried` 引发的 KV Cache 击穿与空 `system` 风险**：超长重试不再将 `reasoningEffort` 切换为 `"none"`（消除 28k tokens 缓存归零），改为放大 `maxOutputTokens`；同时对空 `system` 指令加兜底防止供应商 HTTP 400。
- **修复开发热更新与回归脚手架**：`backends/server` 的 `dev` 脚本从 Node 26 + Windows 下会卡死的 `tsx watch` 切换为 Node 原生 `--watch-path`；`tests/regression/run.ts` 未传 `--skills-dir`/`--mcp-catalog` 时自动回退加载 `.data/extensions/.../current`；`run-scenario.ts` 按 `conversationKey` 隔离并发场景的 `outboundModelCalls` / `cacheAlerts`。
- **修复跨实例合并导入产生同名孤儿用户**：`DataLifecycleRepository.importDomainData()` 在 `merge` 模式下按 `user_accounts.account_id` 自动将跨实例不同 UUID 的重复 `platform_users` 归并至本地主用户，同步重写 `user_accounts.platform_user_id`、`user_merge_history`、`memory_items.subject` 与 `subagent_sessions.actor_id`；`memory_items` 命中同槽位冲突时保留本地条目（避免级联删除本地版本与证据）。多对一歧义映射不自动猜测并给出警告。
- **修复大包导入 `HTTP 408` 并缓存 SQLite 预编译语句**：将 Fastify `requestTimeout` 从 `30s` 对齐至客户端上传超时 `180s`，并在 `importDomainData()` 内按表与列组合缓存 `prepare()`，显著降低大批量导入耗时。
- **稳定更新器测试**：为 `tests/updates.test.ts` 的 `same-tag` 取消/暂停状态等待补齐 `10s` 超时，避免 CI 负载抖动。

### 移除

- **移除旧单体记忆实现与宽松 JSON 胶水（Breaking）**：删除 869 行旧 `packages/core/src/agents/memory.ts` 及 `parseMemoryJson` / `repairLooseJson` / `{"items":[...]}` 包裹兼容；清理 `dispatch.ts` 硬编码解压正则与重复提示词块。
- **收束迁移框架并移除历史遗留包袱（Breaking）**：
  - 将 `001..013` 迁移与 `baseline.ts` 折叠为单一干净的 `001-initial.ts`（`version: 1`），以 `schema_migrations` 为唯一事实源，移除 `schema_version` 双写与旧 `v3`/`v5` 收养补丁；打开旧库时拒绝启动并给出过渡步骤（配合更新器自动回滚）。
  - `SchemaMigrator` 新增只读 `plan()`、`status()` 与 `prunePreMigrateBackups()`；`DataMigrationRunner` 新增 `pruneFinished()`；`DataLifecycleRepository` 新增统一清理自检入口 `cleanupMigrationsAndHealth()`，并在导入旧 `schemaVersion` 备份包时给出列对齐提示。
  - 移除一次性历史数据回填任务 `backfill.usage_decouple_v1`、`backfill.messages_day_index_v1`（保留可复用 `compact.execution_nodes_v1`），以及 `plugin-adapter.ts` 的 `migrateLegacyState()`。

## [v0.17.1] - 2026-12-26

### 修复与优化

- **修复大包分批导入与快照恢复的外键约束失败**：SQLite 会忽略事务内的 `PRAGMA foreign_keys` 切换；将 `DataLifecycleRepository.importDomainData()` 与 `restoreBackup()` 中的 `PRAGMA foreign_keys=OFF/ON` 移出 `transaction()`（`finally` 确保恢复开启），并将控制台分批导入顺序（`IMPORT_DOMAIN_ORDER`）调整为 `config → identities → chat → memory → knowledge → usage → audit`，避免 `memory` 先于 `chat` 导入时触发 `FOREIGN KEY constraint failed`。补充 `tests/data-lifecycle.test.ts` 回归用例。

## [v0.17.0] - 2026-12-26

### 新增

- **独立扩展仓库与通用宿主能力（`@agent-platform/tools/host`）**：将宿主能力收束为通用原语（`host.storage` 命名空间持久化 KV、`host.http` 公开请求与内容提取、`host.text` 清洗与 RSS 解析、`host.browser` 无头渲染、`host.vault` 域名白名单与多密钥轮换）；支持独立扩展仓库 [agent-platform-extensions](https://github.com/PVPGOOD/agent-platform-extensions) 按 `skills-v*` / `mcp-v*` 独立检查、下载、验签切换、健康探测与回滚，控制台新增独立 **Skills**（`#skills`）页面与 `ExtensionUpdateBar`。
- **扩展默认托管与后台静默自动更新**：`EXTENSIONS_REPO` 默认托管 `PVPGOOD/agent-platform-extensions`、`EXTENSIONS_AUTO_CHECK` 默认开启；服务端新增空闲等待、ESM `cacheBust` 热重载、插件加载异常透出、健康检查失败自动回滚与屏蔽坏版本的静默更新循环（含 `extensions.auto_updated` / `extensions.auto_rolled_back` 审计记录，存在本地覆盖目录时自动跳过）。
- **声明式 MCP 插件运行时与宿主 UI 组件包**：新增 `contracts/api/src/mcp-ui.ts`、`ExtensionPluginMcpAdapter` 与通用路由 `POST /api/v1/mcp/builtins/:id/ui/:viewId`、`POST /api/v1/mcp/builtins/:id/action/:actionId`；新增 `McpUiRenderer` / `McpUiViewHost`，插件复用宿主语义 token 渲染视图，宿主不再感知插件业务域。
- **Agent MCP `autoServers` 默认自动同步框架**：插件清单新增可选 `defaultAssignAgents`，`contracts/api` 的 `agentMcpSelectionSchema.toolIds` 上限提升至 `256` 并新增 `autoServers`；服务端通过 `autoServers` + `excludedToolIds` 动态同步当前及未来新增工具并兼容旧版自定义快照，控制台「智能体」页展示「自动同步」标识并在保存时透传。
- **数据导入导出压缩、进度预览与一键撤销**：支持 `.json.gz` gzip 导出与解压导入、上传/下载/压缩/应用状态机与进度条、`pre-import` 自动快照与导入后撤销入口、Cloudflare Tunnel 100 MB / 100s 大包提醒，并拆分 `DataManagement.tsx` 为 `data/` 子模块。

### 修复与优化

- **Skills 全量外置与严格目录注册契约**：将按需与系统技能文本迁至 `agent-platform-extensions/skills/`，保留宿主加载、哈希版本化与 KV 缓存引擎；`packages/domains/src/skills.ts` 强制收束 `<name>/SKILL.md` 目录结构、必填 YAML frontmatter、`name === dirName`、`kind` 命名约束、`description` ≤ 1024 及 `references/*.md` 死链校验，不兼容技能跳过并告警（不注册），包内重名仍抛错保留旧覆盖；`persona.ts` 与 `turn-evidence.ts` 改为动态读取，无扩展包挂载时不再启动报错或导致 `GET /api/v1/agents` 返回 500。
- **主 Agent 外部 MCP 与工具调用体验优化**：修复 `chat.main` 过滤逻辑允许已分配的 `category === "external"` 工具进入 `mainCatalog`/`allowedTools`；`skills_read` 免除落盘，避免阅读技能时二次 `artifact_read`；`external` 类工具采用 `8,000` 字符内联阈值减少不必要落盘；`plugin-adapter.ts` 为外部插件补充通用 `serverId`/`remoteName` 分组并对只读文本响应执行 JSON/JSONL 紧凑化；`LazyToolRuntime` 将必填参数前置排序、支持无歧义裸名解析并在错误提示中附带 `suggestNames()` 候选。
- **动态 MCP 工具分发与旧配置兼容**：`host/loader.ts` 新增 `setDynamicTools()` 修复远程 MCP（如 Moshiro）动态发现工具调用报 `Unknown tool`；`plugin-adapter.ts` 兼容迁移旧版 `builtin-<id>:configuration` 配置与加密密钥；`agent-mcp.ts` 按工具名去重避免 `GET /agents/:id/mcp` 契约冲突；移除服务端 `dev` 脚本中已删除的 `packages/domains/skills` 监听路径。
- **孤儿记忆主题可见**：`MemoryRepository.listSubjects()` 补充展示导入后尚未关联 `platform_users` 的 `memory_items.subject`。
- **回归夹具与文档规范**：修复 `tests/regression/fixtures.ts` 插入 `messages` 时的显式列名、`environment.ts` 复制 `mcp-plugin:%:config` 与 `run.ts` 异常摘要透传；放宽过度严格的回归断言（`skills.ts`、`tools.ts`）；补充 `docs/` 鉴权、审计、Webhook、运维与 `TODO.md` 归档文档及 `contracts/api/README.md` 说明；更新 `AGENTS.md` 与 `README.md`。

### 移除

- 移除已迁往 `agent-platform-extensions` 的宿主内置实现与页面：`Knowledge.tsx`、`InfoFeedsPreview.tsx`、`knowledge-sources.ts`、`knowledge-catalog.ts`、`info-feeds-mcp.ts`、`web-fetch-mcp.ts`、`github-mcp.ts`、`moshiro-mcp.ts`、`GET /api/v1/info-feeds/preview`、`knowledge:catalog` 脚本及 `packages/domains/skills/`。

## [v0.16.6] - 2026-12-25

### 新增

- **版本化迁移框架与可续跑数据任务（PR #101）**：新增 `SchemaMigrator`（冻结 `001..010` 基线、兼容 `v3`/缺失 `v5` 与历史遗留表、`< 7` 与高版本拒启、Checksum 校验、磁盘预检、迁移前 `VACUUM INTO` 快照、`verify()` 与外键检查）及 `DataMigrationRunner`（分批游标断点续跑），`restoreBackup()` 后自动对齐 schema。
- **执行记录瘦身、聊天冷盘与磁盘观测（PR #103）**：新增 `012`/`013` 迁移，解耦 `llm_usage_events` 与 `execution_nodes`；写时剥离 `dataBase64` 并支持按时间瘦身/清理；新增按天 `.jsonl.br` 无损聊天冷盘与透明读回（保留主键存根不断外键）及按日期导出；新增 `POST /api/v1/data/optimize` 与 7 个 Agent 数据观测/建议/确认制管理工具。
- **控制台「运维」导航与单表安全清空**：左侧新增「运维」页面（`#ops`），展示主库/WAL/空闲页/沙箱工作区/快照/研究资料/冷盘真实占用、分域分表占比、清理建议及快捷运维操作；新增白名单 `POST /api/v1/data/tables/clear` 支持预览并清空单个可回收表（含可选自动快照与统计列回填）。

### 修复与优化

- **过滤高频轮询审计噪音**：`audit_api_requests` 跳过 `GET /api/v1/health`、`/api/v1/data/status`、`/api/v1/updates` 的 `2xx`/`3xx` 记录；拆出独立 `audit` 数据域并为 `data/status` 增加 15s 缓存。
- **优化「数据与备份」默认勾选与排序**：默认勾选高价值迁移项（配置与密钥、身份、记忆、聊天记录）与「导出包含密钥与凭据」，低价值项（用量、资讯库、审计）默认折叠保留，并实时汇总已选中记录数与预计大小。

## [v0.16.5] - 2026-12-25

### 修复与优化

- **整理 HTTP 客户端默认配置**：统一服务端、工具模块与更新器的默认客户端配置并同步文档。
- **优化 `moshiro-ops` 路由追踪汇报格式**：支持 Markdown 时默认输出包含跳数、IP、ASN/运营商（含级别与 `netname`）、地区（含来源/置信度/多源差异/Anycast 标注）、rDNS 与延迟的标准表格（不支持时降级为紧凑文本，并视用户偏好收束）；同步补充 `geolite2-city` / `merged-ip` 来源说明。

## [v0.16.4] - 2026-12-25

### 修复与优化

- **透传 Moshiro MCP 错误，不再中断整轮对话**：`backends/server/src/moshiro-mcp.ts` 在远端返回 `isError: true` 或 RPC/HTTP/认证错误时改为直接返回 `{ isError: true, error }`，不再误抛 `ToolPolicyError` 导致 Run 直接失败，也不再被外层错误清洗吞成通用提示。
- **接入 `moshiro_ip_lookup` 与 `moshiro_dns_lookup` 只读分类**：将 `ip_lookup$` 与 `dns_lookup$` 加入 `readToolPattern`（`risk: "read", requiredRole: "admin"`）。
- **完善 `moshiro-ops` 运维技能**：补充 `ip_lookup`、`dns_lookup`、`target_info`、地区列与 ECMP 混包判读规则，并明确容器模式升级需跳过 `update_download` 直接调用 `update_apply`。

## [v0.16.3] - 2026-12-25

### 修复与优化

- **优化 `moshiro` 与短句追问工具调用**：将内置 `moshiro_*` 工具设为 `archiveResult: false`（保留同轮大结果 `artifactId` 检索，不再误计入 `pollutedResearchTurns` 或过早压成短摘要）；补齐 `turn-evidence` 顶层已读按需 Skill 去重；优化 `turn-intent` 对短句/结果追问的判定，避免无故重复查记忆、重读技能或重跑诊断工具。
- **收紧 `moshiro-ops` 诊断规范（PR #96）**：约束 `ip_family` / `protocol` 使用规范枚举值，并补充 `agents_trace` 不盲信 IP 库标注城市、优先结合 ASN 与 RTT 增量判读位置的规则。
- **CI/CD 与纯 WASM 出图优化（PR #94、PR #95）**：`ci.yml` 跳过纯文档变更并开启并发取消；架构图渲染从 `@napi-rs/canvas` 切换为 `@resvg/resvg-wasm`，`release.yml` 收束为单 `ubuntu-latest` runner 打包全部 4 个平台。

## [v0.16.2] - 2026-12-25

### 修复与优化

- **放宽 MCP 工具落盘阈值，减少多余 `artifact_read` 往返**：将 `MCP_OFFLOAD_THRESHOLD_CHARS` 调整为 `6,000`、`EXTERNAL_MCP_OFFLOAD_THRESHOLD_CHARS` 与 `MCP_ALWAYS_OFFLOAD_MIN_CHARS` 调整为 `4,000`，并移除普通 MCP 工具（如 `moshiro_*`、`platform_*`）的 `offloadLargeCollections` 强制落盘，使小体积结构化返回直接内联进入上下文。
- **修复顶层 Skill 跨轮重复读取**：`chat.main` 的 `skills_read` 将全部已读顶层 `SKILL.md`（不再仅限含 `resumeHint` 的技能）按内容哈希记入 `guideReads`，避免同一会话跨轮反复调用 `skills_read` 读取 `moshiro-ops`、`platform-ops` 等入口技能。

## [v0.16.1] - 2026-12-25

### 新增

- **内置可配置 Moshiro 探针与运维 MCP**：在 `BuiltinMcpRegistry` 中注册 `moshiro` 插件（`backends/server/src/moshiro-mcp.ts`），复用声明式控制台面板支持动态配置远程 Streamable HTTP MCP 地址、加密 API Key（含按需查看/复制与清除）、单次请求超时与连通检查同步工具列表（`moshiro_*` 前缀）。全部工具按最小权限隔离：只读工具限 `admin`/`owner`，变更工具限 `owner`。
- **渐进式 `moshiro-ops` 技能**：新增 `packages/domains/skills/ondemand/chat/moshiro-ops/`（主入口 `SKILL.md` 与 `agents-and-diag.md`、`ops-audit-and-updates.md` 两份子参考页），面向 `owner` / `admin` 询问 VPS 状态、部署、探针监控、互测对比、Ping/Trace 诊断、流量审计、通知与版本更新场景按需读取，明确角色边界与凭据不泄露规范。

## [v0.16.0] - 2026-12-23

### 新增

- **统一鉴权收束与登录管理**：接入 Better Auth 邮箱/密码鉴权（单 Owner 首次初始化后关闭注册），所有受保护 `/api/*` 接口强制校验 HttpOnly Session Cookie 或 `Authorization: Bearer <API_TOKEN>`；支持「记住登录状态」（遵循 Better Auth `rememberMe` / `dont_remember` 机制）、在线修改密码（默认注销其他会话）以及服务器 CLI 忘记密码重置脚本；支持通过环境变量 `PUBLIC_ORIGINS` 与「控制台设置 → 登录认证」动态管理公网/Tunnel 域名。
- **安全审计页面**：新增顶级「安全审计」页面（左侧二级侧边栏），提供接口与状态分布、来源 IP 与 UA 统计、请求明细及安全事件记录（自动保留 30 天，剥离查询参数）。
- **安全 Webhook 告警**：在「控制台设置 → Webhook 通知」支持登录成功、登录失败、暴力破解告警、密码修改、未授权访问等事件推送，兼容通用 HMAC-SHA256、飞书、钉钉、企业微信及 `ShiroBot.Plugin.Webhook`，并提供草稿测试发送与投递历史。

### 安全与修复

- **收束公开接口信息暴露**：移除 `GET /api/v1/auth/session` 中的 `ownerEmail` / `ownerName` 与登录页邮箱预览占位；`GET /api/v1/health` 未登录仅返回 `{ ok: true }`；统一拦截大小写变体 `/API/*` 与非法 `Host` / `Origin` 请求头，并补齐安全响应头（`Cache-Control: no-store`、`X-Content-Type-Options: nosniff`、`X-Frame-Options: DENY`）。
- **测试适配**：补充 `tests/auth.test.ts` 鉴权与安全回归用例，并通过测试辅助函数适配既有 API 测试以适应强制鉴权。

## [v0.15.5] - 2026-12-22

### 新增

- **平台在线重启与消息接收暂停（PR #82）**：支持在「设置 → 平台更新」通过 IPC 触发平台重启，并支持按会话或按连接器暂停与恢复消息接收。
- **架构与调用链出图工具（PR #84）**：新增 `sandbox_render_diagram`（ELK.js + `@napi-rs/canvas`），免 Chromium 渲染默认亮色主题的 PNG 架构图与调用链图，支持分组、组内方向、跨语言签名、`file:line` 锚点及扇入/扇出标记；配套新增 `architecture-diagram` 按需技能。
- **可配置轻量路由与客观仓库评估（PR #83）**：开放 `system.router` 模型绑定配置；`git_insights(profile)` 补充贡献集中度、活跃度与近期重心统计，`repo_topology` 补充工程卫生、CI 与测试摘要，配套客观三表评估指南与通用评分参考页。

### 修复与优化

- **Skill 哈希版本化与预算修复（PR #83）**：技能加载记录改为内容哈希版本化，避免更新后误用旧缓存；修复输出字符预算误计入网关元数据导致提前中断的问题；移除子 Agent 硬编码的软 token 上限，并按运行模式隐藏不匹配的命令执行工具。
- **内置调试连接器媒体回传（PR #84）**：为 `mock-builtin` 补齐本地媒体桥接，修复 `sandbox_export_file` 在调试台内无法发送图片附件的问题。
- **执行详情与人设口吻统一（PR #83）**：优化执行链路轮询、子任务交接展示与 MCP 编辑器默认折叠，修复工具名和用量指标截断；统一技术与日常场景的对话口吻。

## [v0.15.4] - 2026-12-22

### 新增

- **数据包导入、一键跨机器迁移与密钥按需查看（PR #80）**：支持在「设置 → 数据与备份」中导入 `agent-platform-bundle/v1` JSON 数据包（SHA-256 校验、`merge`/`replace` 模式、受保护域二次确认、自动 `pre-import` 安全快照）；新增可选未脱敏导出（`includeSecrets: true` / `secretEncoding: "plain"`），导入时自动使用目标机 `master.key` 重新加密保存，实现一键跨机器迁移；新增统一复用的 `RevealSecretControl` 组件，支持按需查看/复制已保存的供应商 API Key 与 MCP 密钥。
- **切换主模型防抖自动压缩（PR #79）**：切换 `chat.main` 主用模型时自动在后台用旧模型与旧 Router 快照触发一次上下文压缩（`keepRecent: 2`），带 10s 防抖（A→B→C 保留初始热缓存模型 A，A→B→A 直接取消），避免新模型直接承接大段无缓存历史。

### 修复与优化

- **参考页去重与联网调研步骤增强（PR #79）**：将 `freshRefs`（如 `system_persona_core/motherly-care.md`）与预注入语感页持久化写入 `guideReads` 并跨轮去重，避免重复调用 `skills_read`；增强陌生词/歧义词结合记忆做领域假设消歧、动态盘点时效锚定及一手官方博客/论文/技术解读并发深挖规范。
- **导出脱敏类型修复（PR #80）**：`redactSecrets` 不再把布尔值和数字（如 `hasCredential`）脱敏为 `"[REDACTED]"`，并在导入老脱敏包时自动兼容还原。
- **工作台特定宽度布局抖动修复（PR #79）**：`.app-body` 改为 Flex 列布局自适应 `.topbar` 真实高度，统一 `767px` 响应式断点，单面板模式关闭 `.wb-panels` 滚动条。

## [v0.15.3] - 2026-12-22

### 新增

- **统一数据生命周期管理与按需清理（PR #72）**：收束聊天、用量、记忆、资讯/研究库、身份与配置 6 大逻辑域，提供 `GET /api/v1/data/status`、SQLite `VACUUM INTO` 在线快照与恢复、带外键顺序及影响预览的按需清理（清理聊天/用量/资讯时保留供应商、模型、API Key、MCP 与记忆本体，受保护域需二次确认）以及脱敏 JSON 导出（含 SHA-256 校验和）。控制台「设置 → 数据与备份」同步上线。

### 修复与优化

- **平台更新立即检查与下载速度预览（PR #73）**：手动检查更新时显式绕过 ETag 与 HTTP 缓存并清空退避/查询缓存；更新器按平滑窗口每 250ms 上报下载速度（`bytesPerSec`）与预计剩余时间（`etaSeconds`）；前端轮询提升至 500ms，下载进度条展示速度与剩余时间，并明确「取消下载」按钮文案。

## [v0.15.2] - 2026-12-22

### 修复与优化

- **合并较早的群内闲聊，去除重复 JSON 外壳**：在 `prepareTurnHistory` 中，将前一天及更早、未 `@` 机器人且未被当前引用的连续 `[群内闲聊]` 按日历日合并为紧凑单行（每组最多 40 条），保留发言人与话题关键词，去掉重复的 `role/content` JSON 外壳与逐条时间戳。
- **防误答「没聊过」提醒**：折叠后的较早长回复与合并后的较早群聊均附带核实提醒，要求模型在未检索记忆/归档前不要声称某话题「没聊过」。当天消息和前几天的问答对保持原样，不删 SQLite 归档，当天内前缀缓存保持稳定。

## [v0.15.1] - 2026-12-22

### 修复与优化

- **按天边界折叠较早的 Bot 长回复**：在 `prepareTurnHistory` 组装活跃历史时，自动将前一天及更早、超过 400 字且未被当前回合引用的 Bot 回复折叠为单行预览占位（注明原文仍保留在归档），不删除任何数据库记录。按本地日历日分界，保证当天内前缀缓存稳定命中。
- **主动压缩去噪**：更新 `COMPACT_MEMORY_INSTRUCTION`，引导压缩模型主动舍弃无长期保留价值的一次性冗长输出（如原始 `nexttrace` / `traceroute` / `ping` 路由追踪报告、测速数值、大段临时日志/报错堆栈、完整对比表及纯水聊），仅保留必要的一句话结论与关键待办/决策，同时仍至少产出 1 条极简摘要以正常推进游标。

## [v0.15.0] - 2026-12-22

### 新增

- **OpenRouter 独立适配器与上游路由**：接入 `@openrouter/sdk`，支持为 OpenRouter（及直连官方地址的兼容连接）按模型或连接配置上游范围、单选上游锁定（`provider.only` + `allow_fallbacks: false`）、会话亲和性（`session_id`）及显式缓存断点。通过官方公开目录拉取模型端点信息，凭据仅用于已配置的服务地址。
- **供应商控制台与执行详情**：控制台新增 OpenRouter 上游路由面板、端点表格与路由模型视图，补充 MiniMax、Kimi、Qwen、OpenRouter 品牌图标与家族识别。执行详情展示 OpenRouter 返回的实际费用、上游名称与缓存写入量。
- **开发热重启**：后端 `dev` 脚本改用 `tsx watch` 监听源码、共享包、契约与技能变化并自动重启（文档同步说明轮询环境变量）。

### 修复与优化

- **统一记忆与会话压缩为 JSONL**：`organizeMemory`、`summarizeCompactBatch` 与跨账号记忆归并统一输出每行一条 JSON 对象的 JSONL（向下兼容旧 `{"items":[...]}` 格式）。新增单行故障隔离、未转义双引号 / 原始控制字符 / 尾随逗号自动修复，压缩解析失败时自动重试一次；放宽 `compactItemSchema` 并将超出 12 条的 `evidence` 截断而非整批报错，修复 `qwen4` / `deepseek-flash` 等模型触发 `SyntaxError` 与 `ZodError` 导致无法压缩上下文的问题。
- **缓存读取与上游 404 归因**：Chat Completions 优先读取 `prompt_tokens_details.cached_tokens` 并严格校验非负整数（写入不计入读取）。区分 OpenRouter 上游模型未找到的 HTTP 404 并标记为可重试错误。

## [v0.14.0] - 2026-12-21

### 新增

- **沙箱工作区**：调试工作台可并排查看会话、文件和执行链路，支持调整面板大小、最大化工作区和折叠执行详情。窄屏可在弹窗中查看工作区。文件浏览器支持预览、上传和删除，交互式终端可直接运行命令。宿主模式的命令和文件变更需要管理令牌。
- **文档导航与快速检索**：`web_fetch` 新增 `docsQuery`，按标题和路径从网页、Markdown 文档索引或站点地图筛选最多 8 个同源链接。`web_search` 新增 `quick` 深度，默认返回最多 5 条短摘要。
- **子任务管理**：派单可选择调研或编程计划。主 Agent 可查看子任务耗时、模型请求、上下文占用和缓存用量，并按需压缩活动子任务的历史。编程任务也可保存阶段性成果。
- **工作区工具**：新增结构化压缩包解压，支持在受限任务中解压并读取文件。容器补充 Bash、curl、GNU wget 与 patch，工具状态可查看命令可用性。

### 修复与优化

- 浅搜识别项目后，调研 Agent 可并发核对官方教程、示例和对应版本源码。交接区分网页原文、搜索摘要和资讯摘要，保留日期、链接及引用片段。续接优先复用已读内容，同一轮重试与续接共享模型预算。
- 资讯检索先筛选来源，再并行查询。按去除跟踪参数后的链接去重，隔离自定义订阅缓存。大结果预览提供条目位置，便于按需回读。
- 按角色整理常驻指令与按需技能，缓存参考页并保留权限检查。优化日常短答、情绪回应、陌生梗查证及技术追问。
- 补丁应用前先试运行，文件写入、导入和补丁成功后清除旧读缓存。工作区请求校验路径、沙箱模式和配置版本，避免误操作已切换的工作区。

## [v0.13.1] - 2026-12-20

### 升级注意事项

- **本次补丁包含不兼容变更。** 移除 `/maintenance/legacy`、`/maintenance/legacy/cleanup`、`/memory/migration-status` 和 `/memory/migrate`，记忆接口不再返回 `legacy` 字段。控制台与服务端请一同升级。
- 已有数据库须完成 v0.9.0 或更高版本的初始化（`schema_version` ≥ 7）。升级前备份数据库、主密钥和配置。更早的数据库请先用 v0.13.0 启动并核对数据。如有旧记忆或单密钥搜索配置，请先在 v0.13.0 完成迁移。

### 修复与优化

- 修复指令、Skills 或工具更新后，旧会话反复等待历史压缩导致的首答延迟。新请求直接使用当前配置和预算内的历史，保留已有摘要、归档、按容量自动压缩和手动压缩。
- 普通对话的意图路由等待预算缩短至 1 秒，引用、调研和记忆消歧场景保留 2.5 秒。群聊回复减少无关插话干扰，引用对象不明确时先询问。
- 移除启动时的旧身份、群组和用量回填，查询群组时不再扫描全部历史消息。启动时不再重写 Agent 和 MCP 的默认配置。
- 增加大历史窗口、旧会话追问和中途追加消息的回归覆盖。真实模型回归报告按轮记录从入站开始的阶段耗时。
- 发布流程不再按标签保存 pnpm 缓存，临时打包文件保留 1 天，正式发行包不受影响。

## [v0.13.0] - 2026-12-20

### 新增

- 子任务可以异步执行。主 Agent 可先回复已确认的结果，再根据阶段进展补充。支持查看进度、暂停后续接，或提前结束并取回已有证据。
- 任务进行中，相关补充会同步给原任务，独立问题可单独回答。需要选择调研方向时，原提问人可直接回复选项编号。
- 工作台支持选择、拖放和粘贴附件，发送前可预览或移除，发送失败时保留附件。执行详情按时间展示原始提问、追加消息和选项回复。
- 沙箱新增 Git 历史概览，按月区分普通提交和合并提交，统计作者身份并标明浅克隆范围。提交查询分别返回总数、样本数和截断状态。

### 修复与优化

- 群聊中的简短追问可结合引用和近期对话识别指代，有歧义时先澄清。未明确引用时，附件追问只关联同一会话中该用户近期发送的文件。
- 同一轮内的研究重试与续接共享模型预算。按用户、角色和会话复用已读技能要点，删除会话时一并清理关联的子任务快照。
- 区分 GitHub 建仓时间与最早提交时间。网页摘录保留表头，模型测评按指标、版本和单位对齐数据，回归测试覆盖多轮追问与引用。

### 附件与配置

- 工作台每条消息最多上传 4 个附件，合计不超过 100 MiB。非图片文件和超过 8 MiB 的图片需要启用沙箱，导入失败时不会把文件正文直接交给模型。
- ShiroBot 的 `MaxMediaDownloadMb` 默认值提高到 100，已有配置保持不变。

## [v0.12.0] - 2026-12-20

### 新增

- 子任务支持新建、续接和关闭。SQLite 迁移 `009-subagents` 保存会话与阶段性发现，按发起人和对话隔离。工作台执行树展示续接记录。
- 新增模型测评技能，按型号并发读取原页，保留表头、数值和来源。回归报告记录逐轮回答，检查测评引用与输出格式。
- 连接器可通过 `supportsMarkdown` 声明当前会话的渲染能力，ShiroBot 根据频道能力和配置选择回复格式。

### 修复与优化

- 追问优先复用已有结论和落盘资料，只有需要补充证据时才续接子任务。调研可保存阶段性摘要。
- 保留 GitHub 发版正文与 README，区分提交样本和统计窗口，补充标签、代码检索范围及读取失败信息。修复沙箱工作区路径解析。
- 优化网页正文提取和大结果预览，识别浏览器空响应，保留原页链接。精简 README 核心架构说明。

### 移除

- 移除 `agent_delegate` 的 `resumeResearch` 参数。新建使用 `agent_delegate`，后续操作使用 `agent_resume` 或 `agent_destroy`。

## [v0.11.0] - 2026-12-19

### 新增

- **本地知识库与官方文档 MCP**：新增 `knowledge_search` 工具与 SQLite 迁移 `008-knowledge`，支持检索官方入口（`kind="official"`）、精选 RSS 文章与本会话历史回答；服务端新增 `KnowledgeRefresh` 后台同步、`official-mcp` 官方文档 MCP 接入及 `/api/v1/knowledge` 路由，控制台新增「资讯库」页面（`#knowledge` / `#knowledge/sources`，原 `#tools/info-feeds` 自动重定向）。
- **调研追问续接（`resumeResearch`）**：回合意图分析器支持识别针对已交付调研的追问并标记证据复用；主 Agent 派单时可续接同一会话与发起人最近 3 轮已投递调研的任务与结论，保留 `resumedFromRunId` 追踪并重新校验当轮预算与权限。
- **网页检索 `limit` 与 `focus` 落盘摘录**：`web_search` 新增 `limit` 参数（1–12）；`web_fetch` 落盘预览优先定位 `focus` 命中片段并返回 `readContent`、`focusMatch`、`contentTruncated` 等按需读取提示。
- **紧凑 JSONL 落盘与归档（#45）**：MCP 落盘、研究归档与 Agent 工具交互切换为紧凑 JSONL 格式，并统一通过 `.gitattributes` 与 `.editorconfig` 规范 LF 行尾。

### 变更

- **紧凑工具参数签名与校验提示**：`annotations.ts` 新增 `formatToolParam` 并提取数组元素类型及 `min`/`max` 约束；`ToolRegistry` 校验报错与懒加载目录复用同一套紧凑签名，MCP 客户端支持按需精简固定 Schema。
- **Skills 与系统指令更新**：同步 `research-followup`、`web-deep-search` 与 `system_agent_chat` / `system_agent_research` / `system_research_reasoning` 指导，补充官方文档入口表、按缺口取证原则及 `knowledge_search` 使用规范。
- **工作台执行检查器按轮次树形嵌套**：`execution-tree.ts` 与 `ExecutionInspector.tsx` 按模型请求轮次顺序组织调用树，子 Agent 折叠在派发节点下，区分工具真实载荷字节数与送入模型的估算 Token，并支持思考文本就地展开与截断标注。

## [v0.10.0] - 2026-12-18

### 新增

- **统一 `ToolHub`、懒加载 MCP 运行时与默认落盘**：在 `@agent-platform/tools` 新增 `ToolHub`、`LazyToolRuntime` 与统一工具注释提取（`annotateToolEntry`）；外部 / 调研 / 沙箱 / 平台控制工具按需通过 `tool_discover`、`tool_call`、`tool_exec` 暴露，并将 MCP 与大体积响应默认落盘为紧凑 JSON Schema + `artifactId`，按需配合 `artifact_grep` / `artifact_read` 检索。
- **运行级 `PayloadRefTable` 引用压缩（`$rN`）**：自动识别工具响应中重复出现的 URL、路径/命名空间前缀及高频长字面量，在模型侧以 `$r1`/`$r2` 占位节省 Token，同时在工具入参与面向用户的最终/流式输出边界自动还原；磁盘归档始终保留原始未压缩内容。
- **项目速览与调用链拓扑工具**：新增 `github_repo_digest`（单次汇总仓库概况、近期提交与发版动态）、`sandbox_call_graph`（生成源码调用链与 ASCII 拓扑图）及 `sandbox_code_inspect` 快速拓扑视图。
- **模块化渐进式 Skills 与多话题意图拆分**：将各 Agent 核心指令外置至 `packages/domains/skills/system/*.md`，新增 `github-api-guide`、`platform-ops`、`workspace-coding`、`research-followup` 及分层 `references/`；新增每轮意图与话题切换分析器（`turn-intent.ts`），精准识别话题岔开、歧义追问与上下文指代。
- **模型价格目录与 USD 成本核算**：新增 `ModelPricingCatalog`，支持从 `models.dev` 同步模型单价并内置 DeepSeek 离线费率回退；控制台 `#usage` 新增总成本、缓存节省金额、分模型费率展示与一键刷新价格目录。
- **工作台双栏分屏执行检查器**：重构右侧检查器为可展开宽度的左右分屏布局（左栏执行树 + 右栏节点详情），支持默认自动跟随最新 Run、展示 Subagent 派发卡片与嵌套 `tool_exec` 工具链、每步标注 `+Xk tok` / `出 +Xk tok` 增量，并区分「LLM 读到的」与「真实落盘原件」双视图。

### 变更

- **默认上下文窗口升级至 256K 与供应商目录发现容错**：将默认模型上下文窗口与预算上限提升至 `256,000` 并自动修复旧版无元数据的 32K 配置；`ProviderDiscovery` 增加目录抓取重试、自动回退 `models.dev/api.json` 与内置窗口表（含 `deepseek-flash`/`pro` 1M 窗口），并在供应商编辑页展示目录来源、告警与「重试目录」按钮。
- **核心内置与 GitHub 工具输出瘦身**：精简 `memory_recall`、`memory_save`、`conversation_read`、`research_search`、`research_read` 与 `github_*` 工具响应，剥离内部 UUID、打分、冗余 commit hash 与发行版附件直链噪声（保留按需查询完整详情的工具入口）。
- **全栈按领域拆分上帝类与大文件**：将 `@agent-platform/tools` 按 `artifacts/`、`core/`、`github/`、`hub/`、`sandbox/`、`web/` 重组目录；将 `@agent-platform/core` 拆出 `tool-pipeline.ts`、`run-coordinator.ts`、`memory-scheduler.ts`；将服务端 `routes.ts`、`platform-controls.ts` 与控制台 `Memory.tsx`、`Usage.tsx` 拆分为独立领域子模块。
- **Prompt Cache 锚点与并发子 Agent 序列隔离**：`compilePromptCacheFrame` 支持 `activeUserIndex` 稳定锚点；`evaluateCacheAlerts` 按 `agentExecutionId` 维度独立追踪缓存序列，避免并发子 Agent 互相误报缓存击穿。

### 修复

- **修复 Skills 重复阅读与作用域越界**：在同一轮 Run 内对 `skills_read` 去重并返回 `alreadyLoaded`，收紧 `github-api-guide` 与 `workspace-coding` 的 Agent 可见范围。
- **修复工具参数猜错与 JSONPath 引号键解析**：在 `availableTools` 索引中暴露紧凑参数签名并在 Zod 校验报错时附带签名提示；修复 `artifact_read` 无法解析 `result["owner/repo"]` 等带引号方括号路径的问题。
- **修复并发子 Agent 展示缺失与已完成 Run 无效轮询**：修正执行树仅取首个子 Agent 导致并发派发漏显的问题，并在 Run 结束后自动停掉 1.5s 轮询。
- **修复意图路由误触发与回归校验偏差**：收紧 `turn-intent.ts` 对通用术语及平台版本查询的误判，修正回归套件中 `forbidOtherTools` 对 `tool_call` 的误报。

### 移除

- 移除工作台消息气泡内冗余的 `MessageToolsSummary.tsx` 组件（统一收束至右侧执行检查器与气泡底部精简指标条）。
- 移除 `packages/tools/src/` 根目录下散落的旧平铺源文件（统一迁入按领域划分的子目录结构）。
- 移除代码中硬编码的各 Agent 大段内联 `instruction` 文本（统一收束至 `packages/domains/skills/system/*.md`）。

## [v0.9.0] - 2026-12-17

### 新增

- **底层 Prompt Cache 框架与统一缓存预警**：在 `@agent-platform/models` 封装唯一缓存编译层（工具字典排序、静态前缀与动态尾段隔离、不透明 `promptCacheKey`、Anthropic 显式断点与 OpenAI/DeepSeek 工具收尾轮防击穿），并在 `AGENTS.md` 固化禁止上层裸写缓存与泄露隐私的边界契约。
- **控制台与回归测试缓存预警**：在控制台 `#usage` 与回归 CLI（新增 `--warn-cache-below`、`--max-scenario-tokens`、`--strict-cache`）统一监测并提示 KV Cache 击穿、低缓存命中率、后台组件思考输出膨胀与单场景 Token 超阈。
- **全量出站 Token 账本与按项清理**：新增 `llm_usage_events` 独立 SQLite 账本，完整记录主对话、子 Agent、记忆整理、压缩、路由与播报的全部真实出站调用；新增 `POST /api/v1/usage/delete`，控制台 `#usage` 支持按模型、Agent、会话、回归报告单独删除或按时间范围一键清空，不触碰聊天记录、记忆与执行追踪。
- **网页正文净化与按需 `rawData` 落盘**：在 `@agent-platform/tools` 引入 `defuddle` + `linkedom` 统一内容净化器，自动剥离 HTML/CSS/导航噪声并将 HTML 及 `text/markdown` 内嵌表格压为紧凑 Markdown 表格；原始未清洗或未截断响应通过内部侧通道自动落盘为 `rawArtifactId`，按需使用现有 `artifact_grep` / `artifact_read` 读取。

### 修复与优化

- **修复思考流 TTFT 与解码速率虚高（#37）**：Anthropic、Google、OpenAI/DeepSeek 流式思考阶段即上报 `first_token`；统一 `computeDecodeDurationMs` 逻辑，修正带思考内容及缓冲突发场景下 `tok/s` 虚高的问题，并同步覆盖 `llm_usage_events` 账本。
- **记忆整理降频与低开销默认配置**：合批整理放宽至 15 条 / 2,400 tokens / 60s 防抖 / 5 分钟上限，并在会话压缩前自动刷完待整理批次；默认关闭 `system.memory` 思考（`reasoningEffort: "none"`）并同步至配置视图与默认重置，收紧整理默认上下文与输出预算，消除思考模型输出截断风险。
- **前缀与工具开销无损精简**：压缩内置工具与按需 Skills 索引描述（工具 Schema 约减 40%），将每轮动态锚点移入 `volatileTail` 保稳定前缀；修复 `web_search` 与资讯源残留数字/十六进制 HTML 实体（如 `&#039;`）。
- **回归测试默认关闭后台记忆整理**：回归环境默认关闭 `system.memory` 后台整理（仅记忆回归场景自动开启并合批静默消息），大幅降低日常回归开销；优化默认配置升级同步、回复格式与搜索校验。

### 移除

- 移除各模型 Provider 内旧的裸 `messages()` 拼接入口（统一收束至 `compilePromptCacheFrame`）。
- 移除 `web_fetch`、`web_search` 与资讯源内多份重复的 HTML/XML 实体解析实现（统一收束至 `content-sanitizer.ts`）。

## [v0.8.0] - 2026-12-17

- **按端适配回复格式**：控制台支持结构化 Markdown，优化代码块、表格和引用展示；QQ 等纯文本会话使用适合聊天的分层排版。
- **多源搜索与并发调研**：新增 Bing 网页和新闻、Hacker News、Wikipedia、arXiv 免费来源；先摸底，再按不同渠道并发调研，减少重复搜索。
- **托管更新管理**：支持查看下载进度、暂停续传、取消及回滚上一构建。手动检查直接核实 GitHub Release 和制品，可识别同一 tag 下的新构建；服务恢复后控制台自动刷新。
- **账号映射与记忆**：支持安全条件下的同名账号一键合并，复杂冲突改用可搜索的确认弹窗；改善被动记忆和用户表达偏好的应用，统一系统广播。
- **QQ 回归覆盖**：使用隔离的 QQ 协议夹具覆盖多人群聊、引用、沉默与记忆归属，并记录模型、工具、守卫、投递和步骤耗时。

## [v0.7.0] - 2026-12-17

### 新增

- **记忆系统重构（三档时间权重 + 渐进式加载 + 静默纠错）**：独立记忆规则域与统一 `MemoryService` 门面；支持 `short`（48h）/ `medium`（14d）/ `long`（60d/30d）三档时间衰减、`global` 常驻与 `contextual` 按需目录（`memoryIndex` + `memory_recall(slots)`）、跨会话全局/仅本会话作用域（私聊严格不泄漏进群聊）、A/B 关联推理、静默退役与重复槽位归并、子 Agent 个性化记忆卡片与一键迁移旧记忆。
- **统一平台用户与群管理（Breaking：下线旧 `/identities` 接口）**：连接器入站即映射为唯一规范平台用户（`platform_users`）与平台群（`platform_groups`），Agent、记忆、权限与更新通知群统一消费平台实体；支持账号冲突拖拽映射、含记忆合并二次确认、合并快照与一键原子撤回（含 LLM 归并回滚）。
- **记忆真实模型回归套件（`--suite memory`）**：新增 10 个覆盖领域好恶召回、跨会话项目记忆、全局说话风格与口癖克制、静默纠错与时间衰减的真实模型回归场景。

### 优化

- **控制台重构与样式拆分**：将「用户映射」「平台用户管理（身份组）」「群聊与会话」拆分为独立分区；将原 `settings.css` 拆分为 `settings.css`、`memory.css`、`identities.css`、`tools.css`。
- **人设表达去复读**：清理默认人设与示例中的高频固定开场/过渡词（「唔……」「不过嘛……」），增强自然变体轮换。

## [v0.6.1] - 2026-12-17

- 修复长摘要导致记忆列表和版本历史加载失败的问题，保留已有摘要原文。
- macOS 发行包改用 Intel runner 构建，继续提供 Intel 和 Apple Silicon 两种下载。

## [v0.6.0] - 2026-12-17

- 设置页支持按平台和群 ID 筛选历史用户、关联同一人的账号、调整角色和移除用户。
- Owner 可通过 Agent 授予或撤销 admin；服务端在确认后重新校验权限并验证结果。
- 模型可识别当前角色、角色变化及 Mock 工作台来源；仅 owner 可执行自由命令，默认使用配置的工作区模式。
- ShiroBot 连接器在可用时补充头像、群名和成员数。

## [v0.5.2] - 2026-12-17

### 修复与优化

- 修复 Windows GitHub Actions 跨盘符暂存目录导致的 `pnpm deploy` 打包失败（将暂存目录保持在与仓库相同的盘符内）。
- 发布资产同步生成固定名最新别名（`agent-platform-<platform>.tar.gz`）并写入 `SHA256SUMS`，使 `README.md` 的各平台 `releases/latest/download/...` 直链可直接下载最新版。

## [v0.5.1] - 2026-12-17

### 新增

- **多平台并发构建与发布**：GitHub Actions 切换 macOS 构建机为 Apple Silicon（`macos-26`），并发打包 `macos-arm64`、`macos-x64`、`windows-x64` 与 `linux-x64` 发行包。
- **多平台自动更新清单**：`latest.json` 与 `SHA256SUMS` 支持多平台汇总签名，托管更新器按宿主机 OS/架构自动匹配安装包。
- **自动化 Release 说明与 `CHANGELOG.md`**：发布时自动提取对应版本更新日志并附带分平台推荐下载地址；同步完善 `README.md` 下载与部署指引。

### 移除

- 移除发布流程对慢速 `macos-15-intel` 构建机的依赖。

## [v0.5.0] - 2026-12-17

### 新增

- **默认配置分离与一键重置**：主 Agent（人设、流式分段、预算）、Subagent 绑定及 Agent MCP 工具分配与 SQLite 解耦，未自定义时随升级自动同步最新默认值；新增 `POST /api/v1/configuration/reset-defaults` 与前端「恢复默认配置」确认弹窗。
- **供应商 / 模型速率统计与遗留扫描清理**：Token 统计新增「按供应商 / 模型」维度、平均首字延迟（TTFT）与解码速率（`tok/s`）；新增 `GET /api/v1/maintenance/legacy` 与 `POST /api/v1/maintenance/legacy/cleanup`，支持一键扫描并清理/迁移遗留 Agent 记录、旧 MCP/Skills 键与失效引用。
- **调试诊断接口**：新增 `GET /api/v1/diagnostics/recent`，一次获取最近失败 Run、失败工具/模型节点脱敏原始数据与最近对话明细。

### 修复与优化

- **工具未授权优雅跳过**：调用未授权或不可用工具时不再熔断整轮 Run，改为记为工具节点失败并返回不可用状态由模型跳过继续作答（安全守卫、越权与确认门禁维持 fail-closed）。
- **契约升级自动 Compact**：检测到系统 Skills 或人设契约变更时，自动先压缩旧未压缩会话再按新契约加载上下文。
- **调试台收束与复用**：统一「执行记录」与「回答请求详情」为单一 `ExecutionInspector` 组件；优化「工具与 MCP」工具集折叠网格、参数双列布局与导航状态点。

### 移除

- 移除代码中的 `legacyIds` / `agentLegacyIds` 旧子 Agent 别名回退与前端硬编码旧 ATRI 人设副本。

## [v0.4.2] - 2026-12-17

### 新增

- **多人群聊并发协调**：回复过程中支持判断新发言群友是否加入话题，以及同一用户多次 `@` 追问的合并回复 / 分条回复（含未发送草稿抑制）。
- **智能提及与引用**：自动将回复中的 `@昵称` 转为连接器协议 `mention`，按语境决定是否附带引用回复。
- **ShiroBot 连接器纯文本清理**：在连接器侧新增 Markdown 纯文本清理器，避免聊天端透出原始标记。

### 修复与优化

- **提示词与系统 Skills 收束**：将 ATRI / 妈妈系核心人设、动作白描、群聊边界与防泄露规范统一收束至 `packages/domains/skills/system/*.md` 单一来源。
- **构建与校验提速**：启用增量编译与并行 `build` / `test`，加快 `corepack pnpm check` 执行速度；开发态监听 `packages/domains/skills` 热更新。

### 移除

- 移除代码中与 `skills/system/*.md` 重复的人设与边界文案。

## [v0.4.0] - 2026-12-16

> `v0.4.1` 与 `v0.4.0` 指向同一提交。

### 新增

- **宿主机受控 Git 工作区与代码分析**：免 Docker 直接在宿主机受控目录拉取/同步 GitHub 仓库，支持结构化拓扑、AST 符号检索、近期 diff 与提交频率分析，并按动态工具预算收敛执行。
- **渐进式按需 Skills 库**：新增多场景按需 Skills 与分层 `references/`，按 Agent 作用域严格隔离加载并防止内部文件名泄露。
- **群聊连续性与衰减压缩**：增强群聊主线/旁白分区、话题衰减权重与结构化摘要压缩，支持 `memory_recall` 联查被压缩归档原文。
- **平台管理能力**：新增更新通知群定向配置、上下文上限调整工具、身份管理与无版本别名模型目录映射。

### 修复与优化

- 精炼 ATRI 与妈妈系模块化人设、第一人称自述与轻巧动作白描，修正多处 IM Markdown 格式问题。

## [v0.3.0] - 2026-12-16

### 新增

- **256k 连续主循环与正交子 Agent**：重构主 Agent 256k 上下文与 Token 阈值自动压缩；拆分 `research.agent`（深度并发调研）与 `coding.specialist`（沙箱阅读/改代码/开 PR）正交职责。
- **本地研究库与按会话隔离**：联网工具结果全量持久化到本地研究库，支持 `research_search` / `research_read` 跨轮二次检索，避免重复联网。
- **沙箱 Git PR 工作流**：新增 `sandbox_git_prepare` 与 `sandbox_git_pr` 特性分支推送与 GitHub PR 创建能力。
- **控制台用量与追踪增强**：新增 Token 用量统计页、分层子 Agent 追踪视图、批量删除会话与记忆，以及全仓热重载开发体验。

### 移除

- 移除旧版 24/30 条硬消息窗口、1 小时空闲自动压缩及旧双阶段路由改写；合并旧 `research.dig` / `research.web` 为统一 `research.agent`。

## [v0.2.1] - 2026-12-16

### 新增

- 新增平台控制工具（上下文状态查询、手动压缩等）与自动更新群聊预告/升级成功报到通知。

## [v0.2.0] - 2026-12-16

### 新增

- **公开仓库免 Token 托管更新**：发布签名清单 `latest.json`，支持镜像加速、SHA-256 校验与断点续传自动更新。
- **内置本地 Mock 连接器**：支持外部连接器与内置 Mock 连接器并行调试，调试台展示前后端构建版本信息。
- **资讯与新闻检索增强**：新增 Google News RSS、深度检索、国际资讯源与按日期过滤的归档检索。

### 修复与优化

- 修复本地 Mock 连接器重启后按持久化 ack 水位续接消息的问题。
- 收紧后台记忆整理员信号过滤，减少低价值碎片记忆写入。

## [v0.1.0] - 2026-12-15

### 新增

- **核心多人群聊智能体平台**：提供连接器 WebSocket 协议、ShiroBot QQ 连接器插件、Fastify 后端、React 调试台、SQLite WAL 持久化与身份角色权限控制。
- **多供应商模型路由**：支持 OpenAI、Anthropic、Google、DeepSeek 与兼容网关，支持流式回答、推理强度（`reasoningEffort`）、Prompt Cache 统计与模型回退。
- **内置 MCP 与安全沙箱**：内置混合联网搜索（Exa + Tavily）、GitHub 只读 MCP、`web_fetch`（含 CloakBrowser 无头浏览器回退）、资讯与 CVE 安全情报源、1C1G Alpine Docker 沙箱及工具大结果落盘检索。
- **分层记忆与语义路由**：支持跨会话个人长期记忆与群聊短期记忆、LLM 语义档位路由与多场景真实模型回归测试套件。
- **生产发行包**：提供首批 Intel Mac 生产发行包与标准化 Release 资产命名。
