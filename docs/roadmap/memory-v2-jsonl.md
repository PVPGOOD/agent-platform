# Memory v2 + Compact v2 + JSONL + SteeringChannel 重构路线图

## 目标

将记忆、会话压缩、长任务协作与运行中路由收敛为同一套**倒金字塔 + 严格 JSONL**架构：

- **薄宿主内核**只维护永恒的物理边界（`scope` / `tier` / `sensitive`、FTS5、字数与噪声硬限、事件总线、后台调度）。
- **开放语义与快迭代策略**交给模型自由生长（`topic` / `slot` / `aliases` / `tags`）和可热更新的 Skills（`natural-reply` / `asking-questions` / `task-supervision` / `emotional-support`）。
- **全链路强 JSONL**：每行一个独立单行 JSON 对象，废除 `{"items":[...]}` 包裹与宽松修复胶水。

## PR 分层

1. **PR 1（本阶段 · 零 Breaking 底座）**
   - `packages/domains/src/memory/contract.ts`：3 封闭物理轴（`user | private | group`、`core | index | ephemeral`、`sensitive`）、唯一防泄漏守卫 `canReadMemory()`、低敏 `extractDomainHints()`、昵称前缀剥离、原子字数/多时间戳校验。
   - `packages/core/src/agents/jsonl.ts`：严格单行 JSONL 解析与序列化（支持 `action: "skip"`，拒绝旧 `{"items":[...]}`）。
   - `packages/core/src/agents/chat-sanitize.ts`：0-Token 预清洗（哈希媒体占位、短链去参数、探针/堆栈剥离、30s 短连发合并、静默缺口切段）。
   - `packages/core/src/runs/steering.ts`：统一强类型运行中事件总线（`user_steer` / `worker_milestone` / `worker_done` / `verify_diff`，支持 `info | interrupt`）。

## 已完成状态（本地分支 `feat/memory-v2-foundation`）

- 严格单行 JSONL 解析与规则（已删除旧 `packages/core/src/agents/memory.ts` 869 行单体及 `parseMemoryJson` / `repairLooseJson` / `{"items":[...]}` 兼容）。
- 0-Token 预清洗 `chat-sanitize.ts` + 静默切段 `segmentBySilence` + Compact v2 `SKIP` 推进游标（在真实 4,877 条群消息样本上：**行数 -31.9%、字符数 -35.7%、24+ 位媒体哈希文件名 829 → 0**）。
- 独立 `session_digests` 表与 `GET/DELETE /conversations/:id/digests` 接口，控制台展示 Compact v2 滚动摘要并精简卡片徽章。
- `sqlite-vec` + `graphology` + `fuseRrf` + SQLite `trigram` FTS5 混合检索原语（无 Embedding 配置时自动退化为 `FTS5 + graphology`）。
- 可选 OpenAI 兼容 `/embeddings` 客户端（中性 `User-Agent`、超时 fail-open）。
- `SteeringChannel` 接入 `LiveRun` / `WorkerControl`（`research_checkpoint(handoff=true)` 可发 `interrupt` 立即唤醒主 Agent）。
- `activeMemoryHits` 动态多轮指数衰减打分（覆盖任意 `A→B→D→E→F…` 长对话链，不破坏前缀 KV Cache）。
- 清理 `dispatch.ts` 硬编码解压正则与 `model-benchmark` 重复提示词块。
- 复用 `systemEvents` 通道接入 `context.compacted`、`skills.changed` 与既有 `mcp.changed`。
- ACE 经验归纳器 `playbook-distiller.ts`（严格 JSONL 增量 delta，已挂入非模拟模型 Run 结束后的后台异步任务）。

## 后续可选（按需推进）

- 在控制台/配置中开放 Embedding 模型绑定入口，将 `createOpenAiEmbeddingClient` 自动注入 `MemoryService`。
- 视真实对话体感按需灰度 `verify_async`（仅易变事实、单轮上限 1 次、一致静默、用户进入 B 轮即取消）。
- 若未来需要彻底消除 `users.ts` 碰撞时的 `(合并)` 后缀，可在下一次 breaking 基线中将 `memory_items` 归一化为 `(owner_kind, owner_id)`。

2. **PR 2（Breaking · 存储与 Compact v2）**
   - `packages/store`：`memory_entries` / `memory_revisions` / `memory_evidence` / `session_digests` / `memory_fts`（FTS5）。
   - 个人记忆按 `user_id` 归一化，移除 `users.ts` 的 `(合并)` 槽位后缀逻辑。
   - 拆分 `core/agents/memory.ts` 与 `decay.ts`，接入 `chat-sanitize.ts` + `parseJsonl()` + 静默切段 + `SKIP` + 滚动 `session_digests`。

3. **PR 3（整理规则 + `A → B → D` 动态唤醒 + 长任务中断）**
   - 重写 `rules.ts`：宽进严压快汰、复用已有 `topic` 列表防分裂、`core` 保留低频高交互身份锚点、私聊 `private` 主动收录隔离。
   - `volatileTail` 每轮 FTS5 `< 2ms` 动态唤醒（支持长对话情绪/创伤/契约重组织，不击穿前缀 KV Cache）。
   - 未知概念消解链：`aliases` / FTS5 → 非敏感 `domainHints` 并发 `research.agent` → 交叉判断 → 回写 `aliases`。
   - 将 `LiveRun` / `RunCoordinator` 迁移至 `SteeringChannel` 与 `BackgroundTaskRunner`，支持子 Agent `interrupt` 级里程碑唤醒与阶段性回复。

4. **PR 4（API + 控制台 UI + `turn-intent` 瘦身）**
   - 按模型自然生成的 `topic` 自动聚类，`core` 置顶，`private` 默认折叠，独立 `session_digests` 滚动区。
   - `turn-intent` 瘦身去除 `memorySlots`/`suggestedSkills` 预选胶水；按需灰度 `verify_async`（仅易变事实、单轮上限 1 次、一致静默、用户进入 B 轮即取消）。
