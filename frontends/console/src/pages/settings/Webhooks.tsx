import { useCallback, useState } from "react";
import {
  ApiError,
  type ApiClient,
  type SecurityEventType,
  type WebhookEndpointView,
  type WebhookFormat,
} from "@agent-platform/api-contracts";
import { Plus, Send, Trash2 } from "lucide-react";
import { ActionFeedback, Section } from "../../components/Layout.js";
import { Button } from "../../components/ui/Button.js";
import { Input, PasswordField } from "../../components/ui/Fields.js";
import { useAction } from "../../hooks/useAction.js";
import { useResource } from "../../hooks/useResource.js";

const ALL_EVENTS: Array<{ id: SecurityEventType; label: string }> = [
  { id: "login.success", label: "登录成功" },
  { id: "login.failure", label: "登录失败" },
  { id: "brute_force.detected", label: "爆破告警" },
  { id: "owner.initialized", label: "管理员初始化" },
  { id: "password.changed", label: "密码修改" },
  { id: "logout", label: "退出登录" },
  { id: "api.unauthorized", label: "未授权 API 访问" },
];

const FORMAT_LABELS: Record<WebhookFormat, string> = {
  generic: "通用 JSON（HMAC 签名）",
  shirobot: "ShiroBot Webhook 插件",
  feishu: "飞书机器人",
  dingtalk: "钉钉机器人",
  wecom: "企业微信机器人",
};

export function WebhooksSettings({ api }: { api: ApiClient }) {
  const list = useResource(
    useCallback(() => api.webhooks(), [api]),
    10_000,
  );
  const deliveries = useResource(
    useCallback(() => api.webhookDeliveries(30), [api]),
    10_000,
  );
  const action = useAction();

  const [name, setName] = useState("");
  const [url, setUrl] = useState("");
  const [format, setFormat] = useState<WebhookFormat>("generic");
  const [secret, setSecret] = useState("");
  const [events, setEvents] = useState<SecurityEventType[]>([
    "login.success",
    "login.failure",
    "brute_force.detected",
  ]);
  const [threshold, setThreshold] = useState("5");
  const [windowSec, setWindowSec] = useState("300");

  function toggleEvent(ev: SecurityEventType) {
    setEvents((prev) => (prev.includes(ev) ? prev.filter((item) => item !== ev) : [...prev, ev]));
  }

  async function handleCreate(e: React.FormEvent) {
    e.preventDefault();
    await action.execute(async () => {
      await api.createWebhook({
        name: name.trim(),
        url: url.trim(),
        format,
        ...(secret.trim() ? { secret: secret.trim() } : {}),
        enabled: true,
        events,
        bruteForceThreshold: Number(threshold) || 5,
        bruteForceWindowSec: Number(windowSec) || 300,
      });
      setName("");
      setUrl("");
      setSecret("");
      list.refresh();
    }, "Webhook 已添加。");
  }

  async function handleToggle(item: WebhookEndpointView) {
    await action.execute(async () => {
      await api.updateWebhook(item.id, { enabled: !item.enabled });
      list.refresh();
    }, item.enabled ? "Webhook 已停用。" : "Webhook 已启用。");
  }

  async function handleTestDraft() {
    await action.execute(async () => {
      const res = await api.testWebhookDraft({
        name: name.trim() || "测试 Webhook",
        url: url.trim(),
        format,
        ...(secret.trim() ? { secret: secret.trim() } : {}),
      });
      if (res.status === "failed") {
        throw new ApiError(
          res.httpStatus ?? 502,
          "WEBHOOK_TEST_FAILED",
          `测试发送失败：${res.error || `HTTP ${res.httpStatus}`}`,
        );
      }
    }, "测试消息已真实发送成功。");
  }

  async function handleTest(item: WebhookEndpointView) {
    await action.execute(async () => {
      const res = await api.testWebhook(item.id);
      deliveries.refresh();
      if (res.status === "failed") {
        throw new ApiError(
          res.httpStatus ?? 502,
          "WEBHOOK_TEST_FAILED",
          `测试推送失败：${res.error || `HTTP ${res.httpStatus}`}`,
        );
      }
    }, "测试消息已发送。");
  }

  async function handleDelete(item: WebhookEndpointView) {
    await action.execute(async () => {
      await api.deleteWebhook(item.id);
      list.refresh();
      deliveries.refresh();
    }, "Webhook 已删除。");
  }

  return (
    <div className="compact-stack">
      <Section
        title="新增 Webhook 通知"
        description="在登录成功、连续登录失败或触发爆破阈值时自动推送告警。"
      >
        <form className="surface-body compact-stack" onSubmit={(e) => void handleCreate(e)}>
          <div className="audit-form-grid">
            <Input
              label="名称"
              value={name}
              onChange={(e) => setName(e.target.value)}
              required
              placeholder="例如：运维告警群"
            />
            <label className="ui-field">
              <span className="ui-field-label">消息格式</span>
              <select
                className="ui-input"
                value={format}
                onChange={(e) => setFormat(e.target.value as WebhookFormat)}
              >
                {(Object.keys(FORMAT_LABELS) as WebhookFormat[]).map((key) => (
                  <option key={key} value={key}>
                    {FORMAT_LABELS[key]}
                  </option>
                ))}
              </select>
            </label>
          </div>
          <Input
            label="Webhook URL"
            type="url"
            value={url}
            onChange={(e) => setUrl(e.target.value)}
            required
            placeholder={
              format === "shirobot"
                ? "http://127.0.0.1:7001/plugin/Webhook/push"
                : "https://..."
            }
          />
          <div className="audit-form-grid">
            <PasswordField
              label={format === "shirobot" ? "调用令牌 (Token)" : "签名密钥（可选）"}
              value={secret}
              onChange={(e) => setSecret(e.target.value)}
              autoComplete="new-password"
              description={
                format === "shirobot"
                  ? "填写 ShiroBot.Plugin.Webhook 的 token，将同时发送 Authorization: Bearer 和 X-Webhook-Token。"
                  : "配置后将附带 X-Agent-Platform-Signature (HMAC-SHA256)。"
              }
            />
            <div className="audit-form-grid">
              <Input
                label="爆破阈值（次）"
                type="number"
                min={2}
                max={100}
                value={threshold}
                onChange={(e) => setThreshold(e.target.value)}
              />
              <Input
                label="时间窗口（秒）"
                type="number"
                min={30}
                max={3600}
                value={windowSec}
                onChange={(e) => setWindowSec(e.target.value)}
              />
            </div>
          </div>
          <div>
            <span className="ui-field-label" style={{ display: "block", marginBottom: 8 }}>
              订阅事件
            </span>
            <div className="audit-checks">
              {ALL_EVENTS.map((ev) => (
                <label key={ev.id} className="audit-check">
                  <input
                    type="checkbox"
                    checked={events.includes(ev.id)}
                    onChange={() => toggleEvent(ev.id)}
                  />
                  <span>{ev.label}</span>
                </label>
              ))}
            </div>
          </div>
          <ActionFeedback error={action.error} success={action.success} />
          <div className="form-actions">
            <Button
              type="button"
              loading={action.pending}
              disabled={!url.trim()}
              onClick={() => void handleTestDraft()}
            >
              <Send size={14} strokeWidth={1.75} aria-hidden="true" />
              测试发送
            </Button>
            <Button
              type="submit"
              variant="primary"
              loading={action.pending}
              disabled={events.length === 0}
            >
              <Plus size={15} strokeWidth={1.75} aria-hidden="true" />
              添加 Webhook
            </Button>
          </div>
        </form>
      </Section>

      <Section title="已配置的 Webhook" description="支持一键测试连通性与快速启停。">
        <div className="audit-table-wrap">
          <table className="audit-table">
            <thead>
              <tr>
                <th>名称</th>
                <th>格式</th>
                <th>地址</th>
                <th>爆破规则</th>
                <th>状态</th>
                <th>操作</th>
              </tr>
            </thead>
            <tbody>
              {(list.data ?? []).map((item) => (
                <tr key={item.id}>
                  <td>{item.name}</td>
                  <td>{FORMAT_LABELS[item.format]}</td>
                  <td className="audit-mono">{item.url}</td>
                  <td>
                    {item.bruteForceWindowSec}s / {item.bruteForceThreshold}次
                  </td>
                  <td>
                    <span
                      className={`audit-badge ${
                        item.enabled ? "audit-badge--ok" : "audit-badge--warning"
                      }`}
                    >
                      {item.enabled ? "启用" : "停用"}
                    </span>
                  </td>
                  <td>
                    <div className="row" style={{ gap: 6 }}>
                      <Button onClick={() => void handleTest(item)}>
                        <Send size={13} strokeWidth={1.75} aria-hidden="true" />
                        测试
                      </Button>
                      <Button onClick={() => void handleToggle(item)}>
                        {item.enabled ? "停用" : "启用"}
                      </Button>
                      <Button variant="danger" iconOnly onClick={() => void handleDelete(item)}>
                        <Trash2 size={14} strokeWidth={1.75} aria-hidden="true" />
                      </Button>
                    </div>
                  </td>
                </tr>
              ))}
              {!list.data?.length && (
                <tr>
                  <td colSpan={6} className="audit-empty">
                    尚未配置 Webhook 通知
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </Section>

      <Section title="最近投递记录" description="最近 30 条 Webhook 推送结果。">
        <div className="audit-table-wrap">
          <table className="audit-table">
            <thead>
              <tr>
                <th>时间</th>
                <th>事件</th>
                <th>状态</th>
                <th>HTTP</th>
                <th>错误</th>
              </tr>
            </thead>
            <tbody>
              {(deliveries.data ?? []).map((d) => (
                <tr key={d.id}>
                  <td className="audit-mono">{new Date(d.createdAt).toLocaleString()}</td>
                  <td>{d.eventType}</td>
                  <td>
                    <span
                      className={`audit-badge ${
                        d.status === "sent" ? "audit-badge--ok" : "audit-badge--danger"
                      }`}
                    >
                      {d.status === "sent" ? "成功" : "失败"}
                    </span>
                  </td>
                  <td>{d.httpStatus ?? "—"}</td>
                  <td>{d.error || "—"}</td>
                </tr>
              ))}
              {!deliveries.data?.length && (
                <tr>
                  <td colSpan={5} className="audit-empty">
                    暂无投递记录
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </Section>
    </div>
  );
}
