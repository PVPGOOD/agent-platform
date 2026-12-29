# 待实现规划（Roadmap）

> 本目录只记录**尚未实现**的功能方向与待办。现行架构见 [`docs/00-总览.md`](../00-总览.md)。

## 已落地（详见对应架构文档）

- **Agent ↔ Subagent 联动、工作区与沙箱**：宿主受控目录 / 1C1G Alpine 容器、`ToolHub` / `tool_exec`、`SteeringChannel`、`sandbox_render_diagram`（详见 [01-Agent与Subagent联动](../01-Agent与Subagent联动.md)）。
- **扩展生态与精选订阅**：`agent-platform-extensions` 独立仓库、验签热重载、声明式 `McpUiRenderer`、`autoServers` 默认同步（详见 [01-Agent与Subagent联动](../01-Agent与Subagent联动.md)）。
- **记忆、压缩与缓存引擎**：封闭物理轴、`canReadMemory()` 防火墙、单行 JSONL、预清洗、`session_digests`、混合检索与 `playbook-distiller`（详见 [02-上下文与记忆](../02-上下文与记忆.md)）。
- **安全、运维与数据生命周期**：Better Auth 登录、安全审计、Webhook 告警、7 大逻辑域在线快照、`.jsonl.br` 冷盘归档、gzip 压缩导入导出与 `#ops` 磁盘页（详见 [04-安全与部署](../04-安全与部署.md)、[05-项目结构与技术栈](../05-项目结构与技术栈.md)）。

## 近期候选与优化

1. **阶段决策噪音与异步 Subagent 回归待跟进**
   - **清理 `subagent.progress_check` 噪音与未核实抢答**：6 并发回归中 17 次 `subagent.progress_check` 触发了 **16 次 `reply` / 1 次 `silent`**（累计消耗 **11,305 output tokens**，单次最高 1,334 tokens）：`SupervisorDeliveryBridge.handleProgress` 调用 `runner.run` 时未收紧 `maxOutputTokens`，且提示词触发了「诚实报告超时 / 凭已有了解先给结论」行为，导致后台任务尚未完成时反复误报「跑到时间上限 / 没能回来」并倾倒未核实结论；此外 `NO_REPLY` 沉默判断仍消耗思考 token（约 277 out tokens / 2.8s）。需收紧 `progress_check` 提示词与输出上限、禁用未完成抢答、默认沉默或仅允许一句进度提示，并收敛触发冷却与控制台展示噪音。
   - **6 并发回归复盘（`2026-12-29T12-38-33-153Z-c8eac87e.json`：2 PASS / 4 FAIL，总耗时 5m32s，较此前 ~14m05s 提速 ~2.5×，0 条 `critical` 缓存预警）**：
     - 缓存已显著改善：`subagent.async_complete` 由 `0%` 提升至 `59.6%`（9 次中 4 次达 `82%–85.5%`）；`system.router` 均值压至 `~725` input tokens（零 `critical` 告警）；`chat.main` `80.3%` / `worker.fast` `86.2%` / `worker.heavy` `88.5%`。
     - `system.router`：14 次调用中有 6 次失败（疑为短超时），需核查超时阈值与失败分布。
     - `gh-user-activity-and-cadence`：R2 `chat.main` 用 `subagent_control` 追加进运行中 `worker.heavy` 后未等结果即结束当前轮（且 R1 缺少主页/仓库链接）。
     - `gh-compare-repos-impl`：核查 `worker.fast` 慢步骤（`107.8s` / `102.8s`）与 `warning` 级 `cache_bust` / `uncached_input_heavy`（最高 29,579 tokens），补齐双仓链接与对比覆盖及角色语感。
     - `dom-ai-models-and-cache-followup`：核查 `worker.fast` 慢步骤（`170.3s`）、三家模型覆盖率与角色语感。
     - `dom-news-tech-digest-deepdive`：核查 `worker.fast` 慢步骤（`99.5s`）、R2 出处链接与角色语感及 `uncached_input_heavy`（最高 16,705 tokens）。
2. **Agentic 与沙箱回归持续优化**
   - 持续提升工作区任务的主动委派率、首次补丁成功率与工具复用率（减少重复调用）。
   - 将沙箱探测用例（列工作区、修复单测、本地 HTTP 下载、缓存仓复用）固化进 `tests/regression/` 并对齐内部工具名保密断言。
2. **记忆与检索引擎可选增强**
   - 在控制台/配置中开放 Embedding 模型绑定入口，将 `createOpenAiEmbeddingClient` 自动注入 `MemoryService`。
   - 视真实对话体感按需灰度 `verify_async`（仅易变事实、单轮最多一次、用户进入下轮即取消）。
   - 未来大版本可选将 `memory_items` 主键归一化为 `(owner_kind, owner_id)`，消除用户合并时的槽位后缀兼容。
3. **多平台信息源适配器**
   - 在现有扩展插件机制上按需接入非 RSS 平台适配器（如 Bilibili 动态等）。

## 远期方向

- **周期与条件调度**：定时任务、webhook 唤醒与条件台账持久化恢复。
- **代码执行器强化与 LSP 校验**：更深度的沙盒隔离与按需语言服务器校验。
- **本地模型与本地语义召回**：接入本地推理与本地 Embedding 端点。
