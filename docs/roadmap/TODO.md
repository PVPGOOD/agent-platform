# 待实现规划（Roadmap）

> 本目录只记录**尚未实现**的功能方向与待办。现行架构见 [`docs/00-总览.md`](../00-总览.md)。

## 已落地（详见对应架构文档）

- **Agent ↔ Subagent 联动、工作区与沙箱**：宿主受控目录 / 1C1G Alpine 容器、`ToolHub` / `tool_exec`、`SteeringChannel`、`sandbox_render_diagram`（详见 [01-Agent与Subagent联动](../01-Agent与Subagent联动.md)）。
- **扩展生态与精选订阅**：`agent-platform-extensions` 独立仓库、验签热重载、声明式 `McpUiRenderer`、`autoServers` 默认同步（详见 [01-Agent与Subagent联动](../01-Agent与Subagent联动.md)）。
- **记忆、压缩与缓存引擎**：封闭物理轴、`canReadMemory()` 防火墙、单行 JSONL、预清洗、`session_digests`、混合检索与 `playbook-distiller`（详见 [02-上下文与记忆](../02-上下文与记忆.md)）。
- **安全、运维与数据生命周期**：Better Auth 登录、安全审计、Webhook 告警、7 大逻辑域在线快照、`.jsonl.br` 冷盘归档、gzip 压缩导入导出与 `#ops` 磁盘页（详见 [04-安全与部署](../04-安全与部署.md)、[05-项目结构与技术栈](../05-项目结构与技术栈.md)）。

## 近期候选与优化

1. **Agentic 与沙箱回归持续优化**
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
