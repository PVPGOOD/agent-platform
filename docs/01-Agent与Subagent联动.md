# 01 · Agent 与 Subagent 联动

> 本篇是平台架构的核心：说明 **微内核分层边界、主 Agent 与双档位执行器（`worker.fast` / `worker.heavy`）的分工、动态工具组裁剪、双维并发与安全隔离**。具体工具清单、超时与预算参数以 `packages/domains/src/` 与 `packages/core/src/agents/` 为准。

## 微内核边界与角色拓扑（6 个注册 Agent）

宿主（`agent-platform`）只保留**零业务语义的稳定原语**（模型缓存、工具注册与并发执行、沙箱工作区、子任务编排与权限防火墙）；一切可变领域策略（联网 L0–L3、GitHub 广深评估、运维排障、横评模板、外部插件）收束于上层 `agent-platform-extensions`。

```text
                        ┌──────────────────────┐
                        │    system.router     │  (内部/轻量)
                        │ 意图/话题/场景页路由  │
                        └──────────┬───────────┘
                                   │ 路由提示 (动态尾部)
                                   v
┌──────────────────────────────────────────────────────────────────────┐
│                         chat.main (主 Agent)                         │
│  · 维护连续语境, 单阶段带人设流式直出与体验优先决策                    │
│  · 持有毫秒级核心原语（记忆/研究库回查、Skills、Artifact、platform、   │
│    send_message、ask_question、子任务派发与控制）                      │
└──────┬──────────────────────────┬──────────────────────────┬─────────┘
       │ fast (快工具层)           │ heavy (重推理层)          │ 后台非阻塞
       │ 按 toolGroups 动态裁剪    │ 承接 handoffFrom 证据包   │ (不阻断对话)
       v                          v                          v
┌──────────────────┐     ┌────────────────────┐     ┌──────────────────┐
│   worker.fast    │────▶│    worker.heavy    │     │  system.memory   │
│  (轻量高速模型)   │ 接力 │    (强推理模型)     │     │ (记忆/压缩/归纳)  │
│ · 并发只读采集    │     │ · 消费结构化证据包  │     │ · 严格单行 JSONL │
│ · 轻量单步调用    │     │ · 深度分析与综合    │     │ · session_digests│
│ · 去噪提纯证据    │     │ · 受控变更与验证    │     │ · Playbook 经验  │
└────────┬─────────┘     └─────────┬──────────┘     └──────────────────┘
         │                         │
         └────────────┬────────────┘
                      │ member 发起的工具调用 (按提出者角色判定)
                      v
             ┌─────────────────┐
             │  system.guard   │  (内部/安全, fail-closed)
             │ 仅看契约与参数   │
             └─────────────────┘
```

- **旧角色迁移**：旧 `research.agent` / `coding.specialist` 已从注册表移除；启动迁移自动清理历史 `specialistBindings` 回到默认模型路由，仅保留历史统计与旧扩展元数据别名兼容。

## 联动时序（动态派发 → 并发协作 → 接力收尾）

```text
用户 ──▶ chat.main ──(1. 可选阶段回复 / 初步印象)──▶ 用户
            │
            ├──(2. 派发 worker.fast / worker.heavy，指定 toolGroups / skills / handoffFrom)
            │                                            │
            │    ┌──(3. 执行期: 读写分桶并发 + ToolHub)───┤
            │    │   · 只读工具同轮并发 + Promise Singleflight
            │    │   · 写操作自动写屏障串行并失效读缓存
            │    │   · 紧凑结果内联直出，超大体才落盘 ToolArtifactStore
            │    │   · 联网原文永久落盘 .data/research/
            │    │                                       │
            │    ▼ (SteeringChannel: info / interrupt)   │
            │   主 Agent 接收:                            │
            │   · worker_milestone (里程碑/卡点/成本压力)  │
            │   · user_steer       (同用户运行中补充)      │
            │   · worker_done      (完成交付 / 证据快照)   │
            │                                            │
            ├──(4. 调度控制)─▶ subagent_spawn / subagent_control
            │                  (list / inspect / steer / pause / resume / finalize / cancel)
            │                  + 会话级 SubagentSupervisor (跨 Run 持久化 + volatileTail 快照)
            │
            └──(5. 汇总回答)──▶ 用户 (必要时直接 research_read / artifact_read 回查)
```

### 核心联动规则

- **零业务硬编码派单与统一控制面**：宿主不内置业务 `workPlan` 枚举、`planGuides` 技能映射、硬编码 Token 配额或 `depth` / `maxToolCalls` / `maxToolRounds` 拍脑袋数字上限；统一通过 `subagent_spawn`（`tier: "fast" | "heavy"`、`mode: "sync" | "async" | "verify_silent"`、`toolGroups`、`skills`、`handoffFrom`、`dependsOn`、`pipeline`、`budget`）与 `subagent_control`（`list / inspect / steer / pause / resume / finalize / cancel`）动态编排，任务广度与深度由 `chat.main` 在 `task` 目标与验收标准中自然表达，并可按领域与具体场景通过可选 `budget: { wallMs?, maxOutputTokens?, reasoningEffort? }` 在平台安全上限内动态微调。
- **会话级 `SubagentSupervisor`（跨 Run 存活）**：`async` 子任务脱离单次 Run 生命周期持久化至 SQLite `subagent_tasks`，单会话并发上限 3；重启时在途任务自动标为 `interrupted`；主 Agent 每次唤醒仅在 `volatileTail` 注入极简活跃快照（零 KV Cache 前缀击穿）；里程碑按 10s 短任务静默 + 15s 节流播报，`interrupt` 即时直达；`member` 仅可管理自身任务、`admin/owner` 可跨成员查看/中止且永不提权。
- **统一物理护栏与跨轮接力**：所有同步与异步执行器共用单一护栏内核（`execution-guardrails.ts`）——移除累计 Token 软硬截断与父夹逼子限制，按模型真实 `contextWindow`（75%）自动原地折叠早期冗长工具返回；仅保留各 Agent 独立 `wallMs`（临近剩余 15%/20s 优雅转入收束交付证据）、父取消级联透传、重复调用熔断与统一宽松防死循环安全阀。异步回流汇总（`subagent.async_complete`）透传 `chat.main` 同款 `frozenTools` 与会话键以复用主对话暖 KV Cache，且 Worker 运行期内冻结初始 `savedFindings` 避免 `research_checkpoint` 破坏前缀缓存。通过 `handoffFrom` 或 `subagent_control(resume)` 直接承接前序结构化证据包（支持 `worker.fast → worker.heavy` 接力）。
- **异步唤醒总线（`SteeringChannel`）**：运行中统一传递 `user_steer`、`worker_milestone`、`worker_done`、`verify_diff` 四类强类型事件，区分 `info`（被动吸收）与 `interrupt`（立即唤醒主 Agent）。
- **追问与取证分离**：优先复用已有对话与 `.data/research/` 本地证据回查；仅在缺失关键证据、需重新验证或需实时数据时再派 Worker。
- **多 Agent 执行链路视图**：控制台「调试工作台」、「执行记录」与「回归评测」复用同一套 `ExecutionInspector`（顶部 `Skills` / `Tools` 快捷药丸条 + `Chat Main` 派发 `SubagentJourneyStrip` 泳道卡含 `mode` 与动态预算 + `TraceTimeline` 决策与步骤详情）。

## `ToolHub` 与工具级并发调度

所有工具（进程内工具、内置 `sandbox`、扩展与外部已审核 MCP）统一收敛至 `ToolRegistry` 与 `ToolHub`，保持模型 `tools[]` 前缀固定不击穿缓存：

```text
进程内工具 ──────────────┐
内置 MCP (sandbox) ──────┼─▶ ToolRegistry (Schema / 角色 / Scope / 守卫 / 审计)
扩展与外部已审核 MCP ────┘           │
                                     ▼
                          ToolBatchScheduler (读写分桶)
                            ├── 连续只读调用 ──▶ 并行池 (≤6) + Promise Singleflight
                            └── 有副作用/写调用 ──▶ 写屏障串行 + 缓存失效
                                     │
                                     ▼
                          ToolHub 懒加载元工具 (按 toolGroups 最小裁剪)
                            ├── tool_discover  按需查签名
                            ├── tool_call      单次授权调用
                            └── tool_exec      受限 node:vm 脚本编排 (独立 AbortController)
                                     │
                                     ▼
             ToolArtifactStore (合理内联 ≤12KB；超限落盘 + artifact_grep / read)
             .data/research/   (跨轮研究库 + research_search / read)
```

- **权限不降级**：`tool_call` 与 `tool_exec` 内的每次调用依然完整经过角色、Schema、守卫、预算与审计校验。
- **合理内联阈值**：紧凑的结构化结果与切片（≤12KB）直接内联给 Worker 避免无意义 `artifact_read` 空转；超出阈值的大正文与大集合按数据结构自动落盘并附带去噪预览，零工具名硬编码。

## 工作区与沙箱边界

| 模式 | 环境 | 隔离与权限边界 |
| --- | --- | --- |
| **宿主机模式（`host`，默认）** | 本机 `git` / `node` + 受控工作目录 | 免 Docker；`realpath` 防越界/符号链接逃逸；自由命令 `sandbox_host_exec` 仅限 `owner` |
| **容器模式（`docker`）** | 1C1G 非 root Alpine 容器 + 持久化卷 | `sandbox_exec` 严格只在容器内运行、绝不降级宿主机，仅限 `owner` |

- **结构化优先**：拉仓、目录拓扑、调用链、Git 洞察、文件读写补丁、安全解压（`sandbox_extract_archive`）与架构图渲染（`sandbox_render_diagram`）在两种模式下均提供无 Shell 的结构化实现。
- **开 PR 边界**：`sandbox_git_pr` 仅开放给 `admin / owner`，禁止直推 `main`/`master`；服务端加密 GitHub Token 仅瞬态注入。
- **附件与工作台**：非图片附件与超大图片存入工作区，只把元信息与相对路径交给主模型并由 Worker 处理；控制台提供目录浏览、安全预览与交互式终端。

## 扩展与平台管理边界

- **扩展生态（单一事实源）**：全部可插拔外部工具（`search`、`web-fetch`、`github`、`info-feeds`、`moshiro`）与按需/系统 Skills 托管于独立仓库 `agent-platform-extensions`，经 `ExtensionManager` 验签热重载与回滚；上游契约变更时撤销授权重审，插件自定义界面由宿主 `McpUiRenderer` 声明式承载。
- **平台管理（`platform` 组）**：仅向 `chat.main` 按需暴露（子 Agent 不继承）；高风险变更只生成服务端提案，需原发起人一次性确认码执行。
