import { useCallback, useState } from "react";
import type { ApiClient, AuditRange } from "@agent-platform/api-contracts";
import { RefreshCw, ShieldAlert } from "lucide-react";
import { PageHeader, Section } from "../components/Layout.js";
import { Button } from "../components/ui/Button.js";
import { Input } from "../components/ui/Fields.js";
import { useResource } from "../hooks/useResource.js";

const RANGE_OPTIONS: Array<{ value: AuditRange; label: string }> = [
  { value: "1h", label: "近 1 小时" },
  { value: "24h", label: "近 24 小时" },
  { value: "7d", label: "近 7 天" },
  { value: "30d", label: "近 30 天" },
];

const EVENT_LABELS: Record<string, string> = {
  "owner.initialized": "初始化管理员",
  "login.success": "登录成功",
  "login.failure": "登录失败",
  "brute_force.detected": "爆破告警",
  "password.changed": "密码修改",
  logout: "退出登录",
  "api.unauthorized": "未授权访问",
};

export function Audit({ api }: { api: ApiClient }) {
  const [range, setRange] = useState<AuditRange>("24h");
  const [tab, setTab] = useState<"overview" | "clients" | "requests" | "security">("overview");
  const [statusGroup, setStatusGroup] = useState<"all" | "2xx" | "4xx" | "5xx" | "401">("all");
  const [search, setSearch] = useState("");

  const stats = useResource(
    useCallback(() => api.auditStats(range), [api, range]),
    10_000,
  );
  const requests = useResource(
    useCallback(
      () => api.auditRequests({ limit: 100, statusGroup, search }),
      [api, statusGroup, search],
    ),
    tab === "requests" ? 10_000 : undefined,
  );
  const security = useResource(
    useCallback(() => api.securityEvents({ limit: 100 }), [api]),
    tab === "security" ? 10_000 : undefined,
  );

  const s = stats.data;
  const successRate =
    s && s.totalRequests > 0 ? `${((s.okCount / s.totalRequests) * 100).toFixed(1)}%` : "—";

  return (
    <>
      <PageHeader
        title="安全审计"
        description="统一查看所有 API 请求统计、鉴权拦截与登录爆破安全事件。"
        action={
          <div className="row" style={{ gap: 8 }}>
            <div className="audit-seg" role="group" aria-label="时间范围">
              {RANGE_OPTIONS.map((opt) => (
                <button
                  key={opt.value}
                  type="button"
                  className={range === opt.value ? "is-active" : ""}
                  onClick={() => setRange(opt.value)}
                >
                  {opt.label}
                </button>
              ))}
            </div>
            <Button
              onClick={() => {
                stats.refresh();
                requests.refresh();
                security.refresh();
              }}
            >
              <RefreshCw size={14} strokeWidth={1.75} aria-hidden="true" />
              刷新
            </Button>
          </div>
        }
      />

      <div className="audit-kpis">
        <div className="surface audit-kpi">
          <span className="audit-kpi-label">API 请求总数</span>
          <strong>{s ? s.totalRequests.toLocaleString() : "—"}</strong>
          <span className="audit-kpi-sub">成功率 {successRate}</span>
        </div>
        <div className="surface audit-kpi">
          <span className="audit-kpi-label">未授权 / 拒绝</span>
          <strong>{s ? (s.unauthorizedCount + s.forbiddenCount).toLocaleString() : "—"}</strong>
          <span className="audit-kpi-sub">
            401: {s?.unauthorizedCount ?? 0} · 403: {s?.forbiddenCount ?? 0}
          </span>
        </div>
        <div className="surface audit-kpi">
          <span className="audit-kpi-label">服务端错误 (5xx)</span>
          <strong>{s ? s.serverErrorCount.toLocaleString() : "—"}</strong>
          <span className="audit-kpi-sub">4xx 合计: {s?.clientErrorCount ?? 0}</span>
        </div>
        <div className="surface audit-kpi">
          <span className="audit-kpi-label">响应耗时 (AVG / P95)</span>
          <strong>{s ? `${s.avgDurationMs} ms` : "—"}</strong>
          <span className="audit-kpi-sub">P95: {s ? `${s.p95DurationMs} ms` : "—"}</span>
        </div>
        <div className="surface audit-kpi">
          <span className="audit-kpi-label">登录与爆破事件</span>
          <strong>{s ? `${s.loginSuccessCount} / ${s.loginFailureCount}` : "—"}</strong>
          <span className="audit-kpi-sub">爆破告警: {s?.bruteForceCount ?? 0}</span>
        </div>
      </div>

      <div className="console-settings-layout">
        <nav className="surface console-settings-nav model-group-nav" aria-label="安全审计分类">
          {(
            [
              { id: "overview", label: "接口与状态分布" },
              { id: "clients", label: "来源 IP 与 UA" },
              { id: "requests", label: "请求明细" },
              { id: "security", label: "安全事件" },
            ] as const
          ).map((item) => (
            <button
              key={item.id}
              type="button"
              className="ui-button ui-button--ghost ui-button--rounded"
              aria-current={tab === item.id ? "page" : undefined}
              onClick={() => setTab(item.id)}
            >
              <span className="model-group-brand">
                {item.id === "security" && (
                  <ShieldAlert size={14} strokeWidth={1.75} aria-hidden="true" />
                )}
                <span>{item.label}</span>
              </span>
            </button>
          ))}
        </nav>

        <div className="compact-stack" style={{ minWidth: 0 }}>
          {tab === "overview" && (
            <div className="audit-grid">
              <Section title="Top 接口排行" description="按请求量排序，便于日常巡检与性能排查。">
                <div className="audit-table-wrap">
                  <table className="audit-table">
                    <thead>
                      <tr>
                        <th>方法</th>
                        <th>路由</th>
                        <th>次数</th>
                        <th>错误</th>
                        <th>平均耗时</th>
                      </tr>
                    </thead>
                    <tbody>
                      {(s?.topRoutes ?? []).map((row) => (
                        <tr key={`${row.method}-${row.route}`}>
                          <td>
                            <span className="audit-badge">{row.method}</span>
                          </td>
                          <td className="audit-mono">{row.route}</td>
                          <td>{row.count}</td>
                          <td className={row.errorCount > 0 ? "audit-text-danger" : ""}>
                            {row.errorCount}
                          </td>
                          <td>{row.avgDurationMs} ms</td>
                        </tr>
                      ))}
                      {!s?.topRoutes.length && (
                        <tr>
                          <td colSpan={5} className="audit-empty">
                            暂无统计数据
                          </td>
                        </tr>
                      )}
                    </tbody>
                  </table>
                </div>
              </Section>

              <Section title="状态码分布" description="所选时间窗口内 HTTP 响应码聚合。">
                <div className="audit-table-wrap">
                  <table className="audit-table">
                    <thead>
                      <tr>
                        <th>状态码</th>
                        <th>请求数</th>
                        <th>占比</th>
                      </tr>
                    </thead>
                    <tbody>
                      {(s?.statusBuckets ?? []).map((b) => (
                        <tr key={b.statusCode}>
                          <td>
                            <span
                              className={`audit-badge ${
                                b.statusCode >= 500
                                  ? "audit-badge--danger"
                                  : b.statusCode >= 400
                                    ? "audit-badge--warning"
                                    : "audit-badge--ok"
                              }`}
                            >
                              {b.statusCode}
                            </span>
                          </td>
                          <td>{b.count}</td>
                          <td>
                            {s && s.totalRequests > 0
                              ? `${((b.count / s.totalRequests) * 100).toFixed(1)}%`
                              : "—"}
                          </td>
                        </tr>
                      ))}
                      {!s?.statusBuckets.length && (
                        <tr>
                          <td colSpan={3} className="audit-empty">
                            暂无数据
                          </td>
                        </tr>
                      )}
                    </tbody>
                  </table>
                </div>
              </Section>
            </div>
          )}

          {tab === "clients" && (
            <div className="compact-stack">
              <Section
                title="来源 IP 请求统计"
                description="按请求次数排序，便于识别高频或异常来源。"
              >
                <div className="audit-table-wrap">
                  <table className="audit-table">
                    <thead>
                      <tr>
                        <th>IP</th>
                        <th>请求数</th>
                        <th>错误</th>
                        <th>401/403</th>
                      </tr>
                    </thead>
                    <tbody>
                      {(s?.topIps ?? []).map((row) => (
                        <tr key={row.ip}>
                          <td className="audit-mono">{row.ip}</td>
                          <td>{row.count}</td>
                          <td className={row.errorCount > 0 ? "audit-text-danger" : ""}>
                            {row.errorCount}
                          </td>
                          <td className={row.unauthorizedCount > 0 ? "audit-text-danger" : ""}>
                            {row.unauthorizedCount}
                          </td>
                        </tr>
                      ))}
                      {!s?.topIps.length && (
                        <tr>
                          <td colSpan={4} className="audit-empty">
                            暂无数据
                          </td>
                        </tr>
                      )}
                    </tbody>
                  </table>
                </div>
              </Section>

              <Section title="User-Agent 请求统计" description="按客户端标识聚合请求次数。">
                <div className="audit-table-wrap">
                  <table className="audit-table">
                    <thead>
                      <tr>
                        <th>User-Agent</th>
                        <th>请求数</th>
                        <th>错误</th>
                      </tr>
                    </thead>
                    <tbody>
                      {(s?.topUserAgents ?? []).map((row) => (
                        <tr key={row.userAgent}>
                          <td className="audit-mono" title={row.userAgent}>
                            {row.userAgent.length > 64
                              ? `${row.userAgent.slice(0, 64)}…`
                              : row.userAgent}
                          </td>
                          <td>{row.count}</td>
                          <td className={row.errorCount > 0 ? "audit-text-danger" : ""}>
                            {row.errorCount}
                          </td>
                        </tr>
                      ))}
                      {!s?.topUserAgents.length && (
                        <tr>
                          <td colSpan={3} className="audit-empty">
                            暂无数据
                          </td>
                        </tr>
                      )}
                    </tbody>
                  </table>
                </div>
              </Section>
            </div>
          )}

          {tab === "requests" && (
            <Section title="最近 API 请求明细" description="最多展示最新 100 条请求记录。">
              <div className="audit-filters">
                <div className="audit-seg">
                  {(["all", "2xx", "401", "4xx", "5xx"] as const).map((g) => (
                    <button
                      key={g}
                      type="button"
                      className={statusGroup === g ? "is-active" : ""}
                      onClick={() => setStatusGroup(g)}
                    >
                      {g === "all" ? "全部" : g === "401" ? "401/403" : g}
                    </button>
                  ))}
                </div>
                <div style={{ minWidth: 240 }}>
                  <Input
                    label=""
                    aria-label="筛选路径、IP 或账号"
                    placeholder="筛选路径、IP 或账号…"
                    value={search}
                    onChange={(e) => setSearch(e.target.value)}
                  />
                </div>
              </div>
              <div className="audit-table-wrap">
                <table className="audit-table">
                  <thead>
                    <tr>
                      <th>时间</th>
                      <th>方法</th>
                      <th>路径</th>
                      <th>状态</th>
                      <th>耗时</th>
                      <th>来源 IP</th>
                      <th>身份</th>
                    </tr>
                  </thead>
                  <tbody>
                    {(requests.data ?? []).map((row) => (
                      <tr key={row.id}>
                        <td className="audit-mono">{new Date(row.ts).toLocaleString()}</td>
                        <td>
                          <span className="audit-badge">{row.method}</span>
                        </td>
                        <td className="audit-mono">{row.path}</td>
                        <td>
                          <span
                            className={`audit-badge ${
                              row.statusCode >= 500
                                ? "audit-badge--danger"
                                : row.statusCode >= 400
                                  ? "audit-badge--warning"
                                  : "audit-badge--ok"
                            }`}
                          >
                            {row.statusCode}
                          </span>
                        </td>
                        <td>{row.durationMs} ms</td>
                        <td className="audit-mono">{row.ip || "—"}</td>
                        <td>{row.actor || row.authMethod}</td>
                      </tr>
                    ))}
                    {!requests.data?.length && (
                      <tr>
                        <td colSpan={7} className="audit-empty">
                          暂无请求记录
                        </td>
                      </tr>
                    )}
                  </tbody>
                </table>
              </div>
            </Section>
          )}

          {tab === "security" && (
            <Section
              title="安全与登录事件"
              description="记录初始化、登录成功/失败、爆破告警与未授权访问。"
            >
              <div className="audit-table-wrap">
                <table className="audit-table">
                  <thead>
                    <tr>
                      <th>时间</th>
                      <th>类型</th>
                      <th>级别</th>
                      <th>账号</th>
                      <th>来源 IP</th>
                      <th>详情</th>
                    </tr>
                  </thead>
                  <tbody>
                    {(security.data ?? []).map((ev) => (
                      <tr key={ev.id}>
                        <td className="audit-mono">{new Date(ev.ts).toLocaleString()}</td>
                        <td>{EVENT_LABELS[ev.eventType] ?? ev.eventType}</td>
                        <td>
                          <span
                            className={`audit-badge ${
                              ev.severity === "critical"
                                ? "audit-badge--danger"
                                : ev.severity === "warning"
                                  ? "audit-badge--warning"
                                  : "audit-badge--ok"
                            }`}
                          >
                            {ev.severity}
                          </span>
                        </td>
                        <td className="audit-mono">{ev.actor || "—"}</td>
                        <td className="audit-mono">{ev.ip || "—"}</td>
                        <td>{ev.detail}</td>
                      </tr>
                    ))}
                    {!security.data?.length && (
                      <tr>
                        <td colSpan={6} className="audit-empty">
                          暂无安全事件
                        </td>
                      </tr>
                    )}
                  </tbody>
                </table>
              </div>
            </Section>
          )}
        </div>
      </div>
    </>
  );
}
