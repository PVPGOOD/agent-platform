# Moshiro 系统流量、审计、通知与版本更新

调用前先通过 `tool_discover` 确认当前可见工具与参数签名；未授相应 scope 时如实告知缺少权限。

## 系统与流量监控（只读）

- `system_status`：查看健康状态、版本、构建时间与运行环境。
- `traffic_summary`：全站流量统计、状态分布、敏感请求计数与异常告警总览。
- `traffic_alerts`：排查敏感接口高频或连续失败（疑似爆破）告警。
- `traffic_paths`：API / 页面路径请求量排行（含错误率、耗时与敏感标签）。
- `traffic_clients`：来源 IP（含 CF 国家/地区）与 User-Agent 排行。
- `traffic_logs`：按 IP、路径、状态码或敏感标记检索最近请求明细。

## 安全审计（只读）

- `audit_summary`：按动作、来源 IP、失败账户汇总审计风险画像。
- `audit_list`：按分类（`sensitive` / `members` / `system`）、IP、操作者与时间筛选审计记录。

## 版本更新与回滚

- **只读检查**：`update_status`（当前状态、运行模式、下载进度、回滚备份与 Agent 建议开关）、`update_check`（查询 GitHub Releases 最新版本与更新说明）。请求升级前务必先做只读检查，若无新版本直接告知，不发起更新。
- **高风险变更（需明确确认）**：
  - `update_download`：后台下载并校验目标版本发行包（仅原生模式或纯前端热更新；**完整容器镜像升级跳过此步，直接调 `update_apply`**）。
  - `update_apply`：立即触发版本更新（原生模式安装并重启；容器模式直接写入触发器由宿主机拉取新镜像并重启，会导致短暂中断）。
  - `update_cancel`：取消正在进行的下载或已触发的容器更新。
  - `update_rollback`：回滚到上一版本（原生模式恢复二进制与数据库快照；容器模式触发宿主机恢复上一版本镜像）。
  - `update_agents_pause`：暂停或恢复向在线 Agent 推送更新建议。

## Webhook 通知

- **只读查看**：`notify_status`（启用状态、订阅事件与防刷合并队列，不含明文密钥）。
- **变更与测试（需确认）**：`notify_update`（改启用状态、渠道、地址、密钥或订阅事件，未传字段保持不变）、`notify_subscriptions`（仅改订阅事件）、`notify_test`（发送测试通知）、`notify_clear_pending`（清空防刷合并与 5 分钟累计队列）。

## 汇报要点

- 涉及疑似爆破或异常流量时，给出时间范围、主要来源 IP/地区、受影响路径与状态码分布，提醒密钥与凭据不外泄。
- 涉及更新/回滚时，先说明当前版本、目标版本和是否会触发重启中断；执行完成后再复查 `update_status` 与 `system_status`。
