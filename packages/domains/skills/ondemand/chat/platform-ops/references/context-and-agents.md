# 上下文、Agent 配置、诊断与管理员操作

通过 `tool_discover(group="platform")` 确认参数后，用 `tool_call` 按需调用：

- **身份与上下文**：
  - `platform_whoami`：仅需重新核实当前发言人最新平台角色与消息来源时调用（不可查他人）。
  - `platform_context_status`：查询当前会话上下文 Token、预算占比、缓存命中与未压缩消息数（成员可用）。
  - `platform_compact_context`：压缩当前会话活跃历史为摘要（仅 `admin/owner` 可见可用，免确认，不删归档原文）。
  - `platform_adjust_context`：提议调整全局主上下文上限（需确认）。
- **Agent 模型与守卫**：
  - `agent_get_settings` / `agent_list_models`：查询主/子 Agent 的模型、思考强度、温度、守卫状态与 `revision`。
  - `agent_configure`：支持指定 `agentId` 提议修改模型、思考强度、温度或守卫开关（先查 `revision`，需确认）。
- **统计、诊断与目录**：
  - `platform_status`：查看运行时长、连接器与更新状态。
  - `platform_usage_summary`：查询全局 Token 统计、缓存命中、TTFT 与明细。
  - `platform_diagnostics` / `platform_directory`：查询脱敏后的近期失败 Run 摘要，或平台群聊与身份组目录。
- **管理员授权（仅 `owner`）**：
  - `platform_manage_admin`：仅当平台 `owner` 明确要求给当前会话的已识别用户授予或撤销管理员时发起确认，严格使用已识别的精确用户 ID。
