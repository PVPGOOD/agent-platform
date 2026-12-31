# 01 · Agent 与 Subagent 联动

> 本篇是平台架构的核心：说明 **微内核分层边界、主 Agent 与双档位执行器（`worker.fast` / `worker.heavy`）的分工、动态工具组裁剪、双维并发与安全隔离**。具体工具清单、超时与预算参数以 `packages/domains/src/` 与 `packages/core/src/agents/` 为准。

## 微内核边界与角色拓扑（6 个注册 Agent）

宿主（`agent-platform`）只保留**零业务语义的稳定原语**（模型缓存、工具注册与并发执行、沙箱工作区、子任务编排与权限防火墙）；一切可变领域策略（联网 L0–L3、GitHub 广深评估、运维排障、横评模板、外部插件）收束于上层 `agent-platform-extensions`。

```text
                        ┌──────────────────────────┐
                        │      system.router       │  (内部/轻量)
                        │ 运行中插话/连发路由(midrun)│
                        └────────────┬─────────────┘
                                     │ 运行中合并/分流事件
                                     v
┌──────────────────────────────────────────────────────────────────────┐
│                         chat.main (主 Agent)                         │
│  · 维护完整语境与全局评价权，单阶段带人设流式直出与体验优先决策        │
│  · 持有毫秒级核心原语（记忆/研究库回查、Skills、Artifact、platform、   │
│    send_message、ask_question、子任务派发与控制）                      │
└──────┬──────────────────────────┬──────────────────────────┬─────────┘
       │ fast (低温度纯事实采集)   │ heavy (重推理层)          │ 后台非阻塞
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

- **零业务硬编码派单与 Map-Reduce 分工**：宿主不内置业务 `workPlan` 枚举、`planGuides` 技能映射、硬编码 Token 配额或 `depth` 枚举；统一通过 `subagent_spawn`（`tier: "fast" | "heavy"`、`mode: "sync" | "async" | "verify_silent"`、`toolGroups`、`skills`、`handoffFrom`、`dependsOn`、`pipeline`、`budget`）与 `subagent_control`（`list / inspect / steer / pause / resume / finalize / cancel`）动态编排。`worker.fast` 配置为低温度纯事实执行器（不代主代理打分/写长评），多目标 `tasks.length > 1` 并发扇出时自动忽略每路重复 `pipeline` 升级，由 `chat.main` 统一集中评价。
- **单一会话级 `SubagentSupervisor`、软同步升级、热 `resume` 与并发汇合**：所有 `subagent_spawn`（`sync` / `async` / `verify_silent`）与 `subagent_control` 全部收敛至单一 `SubagentSupervisor` 并持久化至 SQLite `subagent_tasks`（单会话活跃异步并发上限 3，重启孤儿自动标为 `interrupted`；旧 `subagent_sessions` 仅保留历史库只读回查与生命周期兼容，不再双轨派发）。`mode="sync"` 走软同步 `spawnSoftSync`：在宽限窗口内完成（或中途暂停/提前收尾）直接内联返回零额外往返；超时未完原地无缝升级为 `async`（返回 `promoted_async`）释放主对话，不丢弃在途工作。同批 `subagent_spawn(tasks=[...])` 或并发/异常恢复 `subagent_control(action="resume")` 的多个 Worker 自动归入共享 `batchId`（局部失败续跑时保留同批已成功兄弟结果，全部收齐后一次汇总交付）。`resume` 时重绑当前轮 `run_id` / `started_at` / `task` 并从内存 `warmTranscripts` LRU 复用上一轮编译后的线缆 `cacheFrame.messages`，保持 `messages[0..N-1]` 字节级一致吃满 KV Cache。`member` 仅可管理自身任务、`admin/owner` 可跨成员查看/中止且永不提权。
- **主回合与异步回流上下文统一、自适应进度门禁**：主回合长等待与后台 Worker 共享会话级进度冷却与 `ProgressDecisionStateMachine`；`progress_check` 严格单次尝试、fail-open，遇到 429/5xx/超时立即进入退避冷却不重入抢配额。异步完成回流（`handleComplete`）与正常用户回合共享 `prepareTurnHistory` 完整对话历史与 `fullContext`（吃满整段多轮对话 KV Cache 前缀、保留发言人/引用焦点、渠道 `outputFormat` 与本轮已读 `guideReads`），交付后同步写回 `run.output` 并标记联网污染回合（`markTaintedTurn`）；正常完成沿用 `maxToolRounds=0` + `frozenTools` 保缓存，遇到可恢复瞬态失败（如 402/429/5xx）时开放极简 `subagent_control(resume)` 供 `chat.main` 自主断点续跑（每任务最多 3 次，续跑挂起期不倾倒残缺半表）。
- **双向传递保真（反传话筒失真）**：下行派发在 Worker 上下文透传只读 `originUserMessage`（用户本轮原话，`untrusted: true`），避免主代理转述丢条件；上行回流（`handleComplete`）与跨层接力（`buildWorkerHandoffPayload`）采用 `clipHeadTail` 头尾保留（不再裸 `.slice()` 砍掉末尾来源链接与 `file:line`）并附显式 `outputTruncated` 标记，同时回传 `workerId` 与精简 `evidence`（`recordIds` / 一手 `urls` / `fetchedPages` / `readSourceFiles`）。
- **统一物理护栏与流式自愈**：所有同步与异步执行器共用单一护栏内核（`execution-guardrails.ts`），按模型原生 `contextWindow`（75%）原地折叠早期冗长工具返回；仅保留独立 `wallMs`（临近剩余 15%/20s 优雅转入收束交付证据）、父取消级联透传与重复调用熔断。流式层仅在 `deliveredSegments > 0`（已向用户吐段）时才禁止自动回退，未吐段前与非流式 Worker 的中途断连自动透明重试。
- **异步唤醒总线（`SteeringChannel`）**：运行中统一传递 `user_steer`、`worker_milestone`、`worker_done`、`verify_diff` 四类强类型事件，区分 `info`（被动吸收）与 `interrupt`（立即唤醒主 Agent）。
- **追问与取证分离**：优先复用已有对话、热 `resume` 与 `.data/research/` 本地证据回查；仅在缺失关键证据、需重新验证或需实时数据时再派新 Worker。
- **多 Agent 执行链路视图**：控制台「调试工作台」、「执行记录」与「回归评测」复用同一套 `ExecutionInspector`（顶部 `Skills` / `Tools` 快捷药丸条 + `Chat Main` 派发 `SubagentJourneyStrip` 泳道卡含 `mode` 与动态预算 + `TraceTimeline` 决策与步骤详情）。

### Subagent 生命周期状态机

```mermaid
stateDiagram-v2
    [*] --> queued: "subagent_spawn(dependsOn 非空)"
    [*] --> running: "subagent_spawn(async / verify_silent)"

    queued --> running: "上游 dependsOn 完成并注入 upstreamHandoff"
    queued --> failed: "上游依赖全失败"
    queued --> cancelled: "subagent_control(cancel) / 上游全取消"

    running --> paused: "subagent_control(pause) 保存 checkpoints"
    running --> done: "正常完成 / subagent_control(finalize) 提前收尾"
    running --> failed: "预算耗尽或不可重试异常"
    running --> cancelled: "subagent_control(cancel) 级联 AbortSignal"
    running --> interrupted: "服务重启清理孤儿任务"

    paused --> running: "subagent_control(resume)"
    done --> running: "subagent_control(resume) 追问续接热上下文"
    failed --> running: "subagent_control(resume) 异常断点续跑 (<=3次)"
    interrupted --> running: "subagent_control(resume)"
```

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
             ToolArtifactStore (动态内联 ≤32KB；超限落盘 + artifact_grep / read)
             .data/research/   (跨轮研究库 + research_search / read)
```

- **权限不降级与安全取消**：`tool_call`（含参数别名归一化）与 `tool_exec`（退出置 `scriptSettled` 防止悬空 Promise 触发 `unhandledRejection`）内的每次调用依然完整经过角色、Schema、守卫、预算与审计校验。
- **动态内联阈值**：紧凑的结构化结果与源码切片在动态阈值（`EXECUTION_GUARDRAILS.maxToolResultCharacters * 0.5`，当前 32KB）内直接内联给 Worker 避免无意义 `artifact_read` 空转；超出阈值的大正文与大集合按数据结构自动落盘并附带去噪预览，零工具名硬编码。

## 工作区与沙箱边界

| 模式 | 环境 | 隔离与权限边界 |
| --- | --- | --- |
| **宿主机模式（`host`，默认）** | 本机 `git` / `node` + 受控工作目录 | 免 Docker；`realpath` 防越界/符号链接逃逸；自由命令 `sandbox_host_exec` 仅限 `owner` |
| **容器模式（`docker`）** | 1C1G 非 root Alpine 容器 + 持久化卷 | `sandbox_exec` 严格只在容器内运行、绝不降级宿主机，仅限 `owner` |

- **结构化高带宽优先**：拉仓（默认浅克隆）、全仓高速检索（`sandbox_grep`，优先 `git grep` 且返回可直接精读的工作区相对路径，支持单文件检索）、批量切片精读（`sandbox_read_files`，单次并发读 1–10 文件切片）、目录拓扑、调用链、Git 洞察、文件读写补丁、安全解压（`sandbox_extract_archive`）与架构图渲染（`sandbox_render_diagram`）在两种模式下均提供无 Shell 的结构化实现。
- **开 PR 边界**：`sandbox_git_pr` 仅开放给 `admin / owner`，禁止直推 `main`/`master`；服务端加密 GitHub Token 仅瞬态注入。
- **附件与工作台**：非图片附件与超大图片存入工作区，只把元信息与相对路径交给主模型并由 Worker 处理；控制台提供目录浏览、安全预览与交互式终端。

## 扩展与平台管理边界

- **扩展生态（单一事实源）**：全部可插拔外部工具（`search`、`web-fetch`、`github`、`info-feeds`、`moshiro`）与按需/系统 Skills 托管于独立仓库 `agent-platform-extensions`，经 `ExtensionManager` 验签热重载与回滚；上游契约变更时撤销授权重审，插件自定义界面由宿主 `McpUiRenderer` 声明式承载。
- **平台管理（`platform` 组）**：仅向 `chat.main` 按需暴露（子 Agent 不继承）；高风险变更只生成服务端提案，需原发起人一次性确认码执行。
