import { createHmac } from "node:crypto";
import type {
  PlatformStore,
  SecurityEventInput,
  SecurityEventRecord,
  WebhookDeliveryRecord,
  WebhookEndpointRecord,
  WebhookFormat,
} from "@agent-platform/store";

const EVENT_LABELS: Record<string, string> = {
  "owner.initialized": "管理员账号初始化",
  "login.success": "登录成功",
  "login.failure": "登录失败",
  "brute_force.detected": "检测到暴力破解风险",
  "password.changed": "管理员密码已修改",
  logout: "退出登录",
  "api.unauthorized": "未授权 API 访问",
  "webhook.test": "Webhook 测试消息",
};

function formatPayload(
  format: WebhookFormat,
  event: {
    eventType: string;
    severity: string;
    ip: string;
    actor: string;
    detail: string;
    ts: string;
  },
): string {
  const title = EVENT_LABELS[event.eventType] ?? event.eventType;
  const text = [
    `[Agent Platform] ${title} (${event.severity.toUpperCase()})`,
    event.actor ? `账号: ${event.actor}` : null,
    event.ip ? `来源 IP: ${event.ip}` : null,
    `详情: ${event.detail}`,
    `时间: ${event.ts}`,
  ]
    .filter(Boolean)
    .join("\n");

  if (format === "shirobot") {
    return JSON.stringify({ text });
  }
  if (format === "feishu") {
    return JSON.stringify({ msg_type: "text", content: { text } });
  }
  if (format === "dingtalk") {
    return JSON.stringify({ msgtype: "text", text: { content: text } });
  }
  if (format === "wecom") {
    return JSON.stringify({ msgtype: "text", text: { content: text } });
  }
  return JSON.stringify({
    source: "agent-platform",
    event: event.eventType,
    severity: event.severity,
    title,
    actor: event.actor,
    ip: event.ip,
    detail: event.detail,
    ts: event.ts,
  });
}

function buildHeaders(format: WebhookFormat, secret: string, body: string): Record<string, string> {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    "User-Agent":
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
  };
  if (secret) {
    if (format === "shirobot") {
      headers.Authorization = `Bearer ${secret}`;
      headers["X-Webhook-Token"] = secret;
    } else {
      const signature = createHmac("sha256", secret).update(body, "utf8").digest("hex");
      headers["X-Agent-Platform-Signature"] = `sha256=${signature}`;
      if (format === "generic") {
        headers["X-Agent-Platform-Timestamp"] = new Date().toISOString();
      }
    }
  }
  return headers;
}

export function assertSafeWebhookUrl(rawUrl: string, format?: WebhookFormat): void {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error("Webhook URL 格式不合法");
  }
  if (!["http:", "https:"].includes(parsed.protocol)) {
    throw new Error("Webhook URL 仅支持 http/https 协议");
  }
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  // Always block cloud metadata & link-local addresses.
  if (host === "169.254.169.254" || /^169\.254\./.test(host) || /^fe80:/i.test(host)) {
    throw new Error("出于安全考虑，Webhook URL 不允许指向元数据或链路本地地址");
  }
  // ShiroBot.Plugin.Webhook commonly runs on localhost / LAN alongside the platform.
  if (format === "shirobot") {
    return;
  }
  if (
    host === "localhost" ||
    host === "0.0.0.0" ||
    host === "::1" ||
    host === "::" ||
    host.endsWith(".local") ||
    /^127\./.test(host) ||
    /^10\./.test(host) ||
    /^192\.168\./.test(host) ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(host) ||
    /^0\./.test(host) ||
    /^f[cd][0-9a-f]{2}:/i.test(host)
  ) {
    throw new Error("出于安全考虑，Webhook URL 不允许指向内网、回环或元数据地址");
  }
}

async function readFailureDetail(response: Response): Promise<string> {
  try {
    const raw = (await response.text()).trim();
    if (!raw) return `HTTP ${response.status}`;
    try {
      const json = JSON.parse(raw) as { message?: string; error?: string };
      const msg = json.message || json.error;
      if (typeof msg === "string" && msg.trim()) {
        return `HTTP ${response.status}：${msg.trim().slice(0, 200)}`;
      }
    } catch {
      // Plain text error body.
    }
    return `HTTP ${response.status}：${raw.slice(0, 200)}`;
  } catch {
    return `HTTP ${response.status}`;
  }
}

export class SecurityWebhookService {
  private readonly fetchImpl: typeof fetch;
  private readonly pending = new Set<Promise<void>>();
  private readonly unauthCooldown = new Map<string, number>();

  constructor(
    private readonly store: PlatformStore,
    options?: { fetchImpl?: typeof fetch },
  ) {
    this.fetchImpl = options?.fetchImpl ?? fetch;
  }

  emit(input: SecurityEventInput): SecurityEventRecord {
    const event = this.store.audit.recordSecurityEvent(input);
    const targets = this.store.webhooks
      .list()
      .filter((w) => w.enabled && w.events.includes(input.eventType));
    for (const target of targets) {
      const task = this.deliver(target, {
        eventType: event.eventType,
        severity: event.severity,
        ip: event.ip,
        actor: event.actor,
        detail: event.detail,
        ts: event.ts,
      })
        .then(() => undefined)
        .finally(() => {
          this.pending.delete(task);
        });
      this.pending.add(task);
    }
    return event;
  }

  recordUnauthorizedAccess(input: {
    ip: string;
    userAgent: string;
    method: string;
    path: string;
  }): void {
    const key = input.ip || "unknown";
    const now = Date.now();
    const last = this.unauthCooldown.get(key) ?? 0;
    // Deduplicate unauthorized access alerts per IP (at most 1 event per 60s) to prevent log/webhook flooding.
    if (now - last < 60_000) return;
    if (this.unauthCooldown.size > 2000) this.unauthCooldown.clear();
    this.unauthCooldown.set(key, now);
    this.emit({
      eventType: "api.unauthorized",
      severity: "warning",
      ip: input.ip,
      actor: "",
      userAgent: input.userAgent,
      detail: `未授权访问 ${input.method} ${input.path}`,
    });
  }

  recordLoginFailure(input: {
    ip: string;
    actor: string;
    userAgent: string;
    reason: string;
  }): void {
    this.emit({
      eventType: "login.failure",
      severity: "warning",
      ip: input.ip,
      actor: input.actor,
      userAgent: input.userAgent,
      detail: input.reason,
    });

    const webhooks = this.store.webhooks
      .list()
      .filter((w) => w.enabled && w.events.includes("brute_force.detected"));
    const threshold = webhooks.length ? Math.min(...webhooks.map((w) => w.bruteForceThreshold)) : 5;
    const windowSec = webhooks.length
      ? Math.max(...webhooks.map((w) => w.bruteForceWindowSec))
      : 300;
    const failures = this.store.audit.countRecentFailedLogins(input.ip, windowSec);
    if (failures >= threshold && !this.store.audit.hasRecentBruteForceAlert(input.ip, windowSec)) {
      this.emit({
        eventType: "brute_force.detected",
        severity: "critical",
        ip: input.ip,
        actor: input.actor,
        userAgent: input.userAgent,
        detail: `来源 IP ${input.ip || "未知"} 在 ${Math.round(windowSec / 60)} 分钟内连续登录失败 ${failures} 次`,
        meta: { failures, windowSec, threshold },
      });
    }
  }

  async sendTest(webhook: WebhookEndpointRecord): Promise<WebhookDeliveryRecord> {
    return this.deliver(webhook, {
      eventType: "webhook.test",
      severity: "info",
      ip: "127.0.0.1",
      actor: "system",
      detail: `测试 Webhook「${webhook.name}」连通性正常`,
      ts: new Date().toISOString(),
    });
  }

  async sendAdHocTest(input: {
    name: string;
    url: string;
    format: WebhookFormat;
    secret?: string;
  }): Promise<WebhookDeliveryRecord> {
    const event = {
      eventType: "webhook.test",
      severity: "info",
      ip: "127.0.0.1",
      actor: "system",
      detail: `测试 Webhook「${input.name || "未命名"}」连通性正常`,
      ts: new Date().toISOString(),
    };
    const body = formatPayload(input.format, event);
    const headers = buildHeaders(input.format, input.secret ?? "", body);
    const createdAt = new Date().toISOString();
    try {
      const response = await this.fetchImpl(input.url, {
        method: "POST",
        headers,
        body,
        redirect: "error",
        signal: AbortSignal.timeout(8_000),
      });
      if (!response.ok) {
        return {
          id: "draft-test",
          webhookId: "draft",
          eventType: event.eventType,
          status: "failed",
          httpStatus: response.status,
          error: await readFailureDetail(response),
          createdAt,
        };
      }
      return {
        id: "draft-test",
        webhookId: "draft",
        eventType: event.eventType,
        status: "sent",
        httpStatus: response.status,
        error: "",
        createdAt,
      };
    } catch (error) {
      return {
        id: "draft-test",
        webhookId: "draft",
        eventType: event.eventType,
        status: "failed",
        httpStatus: null,
        error: error instanceof Error ? error.message : "网络请求失败",
        createdAt,
      };
    }
  }

  async flush(): Promise<void> {
    if (this.pending.size === 0) return;
    await Promise.allSettled([...this.pending]);
  }

  private async deliver(
    webhook: WebhookEndpointRecord,
    event: {
      eventType: string;
      severity: string;
      ip: string;
      actor: string;
      detail: string;
      ts: string;
    },
  ): Promise<WebhookDeliveryRecord> {
    const body = formatPayload(webhook.format, event);
    const headers = buildHeaders(webhook.format, webhook.secret, body);
    try {
      const response = await this.fetchImpl(webhook.url, {
        method: "POST",
        headers,
        body,
        redirect: "error",
        signal: AbortSignal.timeout(8_000),
      });
      if (!response.ok) {
        return this.store.webhooks.recordDelivery({
          webhookId: webhook.id,
          eventType: event.eventType,
          status: "failed",
          httpStatus: response.status,
          error: await readFailureDetail(response),
        });
      }
      return this.store.webhooks.recordDelivery({
        webhookId: webhook.id,
        eventType: event.eventType,
        status: "sent",
        httpStatus: response.status,
      });
    } catch (error) {
      return this.store.webhooks.recordDelivery({
        webhookId: webhook.id,
        eventType: event.eventType,
        status: "failed",
        httpStatus: null,
        error: error instanceof Error ? error.message : "网络请求失败",
      });
    }
  }
}
