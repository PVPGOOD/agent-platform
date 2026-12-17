# MCP 管理、版本更新与系统公告广播

通过 `tool_discover(group="platform")` 确认参数后，用 `tool_call` 按需调用：

- **MCP 服务与子 Agent 工具分配**：
  - `platform_mcp_status`：查看全部内置与外部 MCP 开关及工具集（不含密钥）。
  - `platform_mcp_switch`：提议开关 MCP 服务或调整 `toolsets`（需确认）。
  - `platform_mcp_check`：对指定 MCP 执行连通性自检或刷新远端工具列表。
  - `platform_agent_mcp_status` / `platform_agent_mcp_assign`：查看或提议调整指定子 Agent 的 MCP 工具分配（改分配需确认）。
- **版本检查与更新评估**：
  - `platform_version` / `platform_check_update`：只读查询当前构建与最新正式版（成员可用）；请求更新前先只读核实，无新版或未托管时直接简短说明，不建确认。
  - `platform_update`：核实有可更新版本且用户要求升级时发起确认。
  - `platform_evaluate_update`：自主检查并评估版本更新（跨大版本建议更新并通知，小补丁可自主跳过）。
  - `platform_update_notices`：查询、订阅或取消当前群的更新广播（仅 `admin/owner`）。
- **系统公告广播**：
  - `platform_broadcast`：提议向目标群聊发送系统公告（需确认）。
  - `platform_broadcast_history`：查询近期系统广播与事件记录。
