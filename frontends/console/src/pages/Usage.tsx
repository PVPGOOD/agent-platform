import { useCallback, useState } from "react";
import {
  AlertTriangle,
  BarChart3,
  Bot,
  Cpu,
  FlaskConical,
  LayoutGrid,
  MessageSquare,
  RefreshCw,
  Sparkles,
  Trash2,
} from "lucide-react";
import type {
  ApiClient,
  UsageDeleteRequest,
  UsageMetrics,
  UsageRange,
} from "@agent-platform/api-contracts";
import { ActionFeedback, PageHeader, Section } from "../components/Layout.js";
import { Button } from "../components/ui/Button.js";
import { Dialog } from "../components/ui/Dialog.js";
import { RadioGroup } from "../components/ui/Fields.js";
import { Badge, EmptyState, LoadError, Skeleton } from "../components/ui/Feedback.js";
import { useAction } from "../hooks/useAction.js";
import { useResource } from "../hooks/useResource.js";
import { dateTime, formatDuration, formatPercent, formatTokens, number } from "../lib/format.js";
import { agentDisplayName } from "./workbench/execution-tree.js";

type UsageCategory = "overview" | "models" | "agents" | "conversations" | "regression";

function computeCacheRate(metrics: UsageMetrics): number | null {
  if (
    metrics.cachedInputTokens == null ||
    metrics.cacheReportedInputTokens == null ||
    metrics.cacheReportedInputTokens <= 0
  ) {
    return null;
  }
  return metrics.cachedInputTokens / metrics.cacheReportedInputTokens;
}

function formatCacheCell(metrics: UsageMetrics): { text: string; title: string } {
  const rate = computeCacheRate(metrics);
  if (rate === null) {
    return {
      text: "未记录",
      title:
        metrics.missingCacheCalls > 0
          ? `共 ${number(metrics.missingCacheCalls)} 次调用未返回缓存字段，不作猜测。`
          : "仅依据模型 API 实际返回的缓存读取字段计算命中率。",
    };
  }
  const hit = metrics.cachedInputTokens ?? 0;
  const total = metrics.cacheReportedInputTokens ?? 0;
  const miss = Math.max(0, total - hit);
  return {
    text: formatPercent(rate),
    title: `API 返回：缓存命中 ${number(hit)} / 未命中 ${number(miss)} / 有效输入 ${number(total)} token${metrics.missingCacheCalls > 0 ? `；另有 ${number(metrics.missingCacheCalls)} 次已完成调用未返回缓存字段，未计入` : ""}`,
  };
}

function formatTokenValue(value: number | null, estimated = false): string {
  if (value === null) return "未记录";
  return `${estimated ? "约 " : ""}${formatTokens(value)}`;
}

function formatSpeed(value: number | null | undefined): string {
  return typeof value === "number" && Number.isFinite(value) ? `${value} tok/s` : "未记录";
}

function formatTtft(value: number | null | undefined): string {
  return typeof value === "number" && Number.isFinite(value) ? formatDuration(value) : "未记录";
}

function combineTestMetrics(a: UsageMetrics, b: UsageMetrics): UsageMetrics {
  const callCount = a.callCount + b.callCount;
  const hasTotal = a.totalTokens !== null || b.totalTokens !== null;
  const hasInput = a.inputTokens !== null || b.inputTokens !== null;
  const hasOutput = a.outputTokens !== null || b.outputTokens !== null;
  const hasCache = a.cachedInputTokens !== null || b.cachedInputTokens !== null;
  return {
    callCount,
    totalTokens: hasTotal ? (a.totalTokens ?? 0) + (b.totalTokens ?? 0) : null,
    inputTokens: hasInput ? (a.inputTokens ?? 0) + (b.inputTokens ?? 0) : null,
    outputTokens: hasOutput ? (a.outputTokens ?? 0) + (b.outputTokens ?? 0) : null,
    cachedInputTokens: hasCache ? (a.cachedInputTokens ?? 0) + (b.cachedInputTokens ?? 0) : null,
    cacheReportedInputTokens: hasCache
      ? (a.cacheReportedInputTokens ?? 0) + (b.cacheReportedInputTokens ?? 0)
      : null,
    missingCalls: a.missingCalls + b.missingCalls,
    missingCacheCalls: a.missingCacheCalls + b.missingCacheCalls,
    estimated: a.estimated || b.estimated,
    avgTtftMs: a.avgTtftMs ?? b.avgTtftMs ?? null,
    tokensPerSec: a.tokensPerSec ?? b.tokensPerSec ?? null,
  };
}

function shareRatio(part: number | null, whole: number | null): string {
  if (part === null || whole === null || whole <= 0) return "—";
  return formatPercent(part / whole);
}

type DeleteConfirmTarget = {
  title: string;
  description: string;
  confirmLabel: string;
  request: UsageDeleteRequest;
  successLabel: string;
};

const RANGE_LABELS: Record<UsageRange, string> = {
  all: "全部时间",
  "24h": "近 24 小时",
  "7d": "近 7 天",
  "30d": "近 30 天",
};

export function Usage({ api }: { api: ApiClient }) {
  const [range, setRange] = useState<UsageRange>("all");
  const [category, setCategory] = useState<UsageCategory>("overview");
  const [convScope, setConvScope] = useState<"all" | "production" | "test">("all");
  const [legacyOpen, setLegacyOpen] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState<DeleteConfirmTarget | null>(null);
  const cleanupAction = useAction();

  const resource = useResource(
    useCallback(() => api.usageSummary(range), [api, range]),
    undefined,
    { scope: api, key: `usage:${range}` },
  );
  const legacyResource = useResource(
    useCallback(() => api.legacyScan(), [api]),
    undefined,
    { scope: api, key: "maintenance:legacy" },
  );

  const data = resource.data;
  const legacy = legacyResource.data;

  const refreshAll = () => {
    resource.refresh();
    legacyResource.refresh();
  };

  const confirmDeleteUsage = async () => {
    if (!deleteTarget) return;
    const target = deleteTarget;
    const result = await cleanupAction.execute(async () => {
      const res = await api.deleteUsage(target.request);
      return res;
    }, target.successLabel);
    if (result.ok) {
      setDeleteTarget(null);
      refreshAll();
    }
  };

  const cleanupAllLegacy = async () => {
    const result = await cleanupAction.execute(
      () => api.cleanupLegacy({}),
      "已完成遗留数据迁移与清理。",
    );
    if (result.ok) {
      setLegacyOpen(false);
      refreshAll();
    }
  };

  const combinedTest = data ? combineTestMetrics(data.mockConversations, data.regression) : null;
  const overallTotal = data?.overall.totalTokens ?? null;
  const overallCache = data ? formatCacheCell(data.overall) : null;
  const prodCache = data ? formatCacheCell(data.production) : null;
  const mockCache = data ? formatCacheCell(data.mockConversations) : null;
  const regCache = data ? formatCacheCell(data.regression) : null;
  const testCache = combinedTest ? formatCacheCell(combinedTest) : null;

  const filteredConversations =
    data?.byConversation.filter((item) => {
      if (convScope === "production") return !item.isTest;
      if (convScope === "test") return item.isTest;
      return true;
    }) ?? [];

  const maxAgentTokens = Math.max(
    1,
    ...(data?.byAgent.map((item) => item.totalTokens ?? 0) ?? [1]),
  );
  const maxModelTokens = Math.max(
    1,
    ...(data?.byModel.map((item) => item.totalTokens ?? 0) ?? [1]),
  );

  const navItems: {
    id: UsageCategory;
    label: string;
    icon: typeof LayoutGrid;
    meta: string;
  }[] = [
    {
      id: "overview",
      label: "总览与来源",
      icon: LayoutGrid,
      meta: data ? formatTokenValue(data.overall.totalTokens, data.overall.estimated) : "—",
    },
    {
      id: "models",
      label: "按供应商 / 模型",
      icon: Cpu,
      meta: data ? `${number(data.byModel.length)} 个` : "—",
    },
    {
      id: "agents",
      label: "按 Agent",
      icon: Bot,
      meta: data ? `${number(data.byAgent.length)} 个` : "—",
    },
    {
      id: "conversations",
      label: "按会话",
      icon: MessageSquare,
      meta: data ? `${number(data.byConversation.length)} 个` : "—",
    },
    {
      id: "regression",
      label: "回归测试",
      icon: FlaskConical,
      meta: data ? `${number(data.regression.reportCount)} 份` : "—",
    },
  ];

  return (
    <>
      <PageHeader
        title="Token 统计"
        description="汇总全部出站模型调用（对话、子 Agent、记忆整理、压缩、路由与播报）的真实 Token、首字延迟、速率与缓存命中。"
        action={
          <div className="row wrap">
            <Button
              variant="ghost"
              disabled={cleanupAction.pending || !data || data.overall.callCount === 0}
              onClick={() => {
                cleanupAction.reset();
                setDeleteTarget({
                  title:
                    range === "all"
                      ? "清空全部 Token 统计"
                      : `清空${RANGE_LABELS[range]}的 Token 统计`,
                  description:
                    range === "all"
                      ? "将清空全部出站 Token 统计台账与本地回归测试报告。不会影响对话归档、记忆内容与执行追踪记录。"
                      : `将清空${RANGE_LABELS[range]}内的出站 Token 统计台账与回归测试报告。不会影响对话归档、记忆内容与执行追踪记录。`,
                  confirmLabel: range === "all" ? "确认清空全部" : `确认清空${RANGE_LABELS[range]}`,
                  request: { scope: "all", range },
                  successLabel:
                    range === "all"
                      ? "已清空全部 Token 统计与回归报告。"
                      : `已清空${RANGE_LABELS[range]}的 Token 统计与回归报告。`,
                });
              }}
            >
              <Trash2 size={16} strokeWidth={1.75} aria-hidden="true" />
              {range === "all" ? "清空全部" : `清空${RANGE_LABELS[range]}`}
            </Button>
            <Button
              variant="ghost"
              disabled={cleanupAction.pending}
              onClick={() => {
                cleanupAction.reset();
                legacyResource.refresh();
                setLegacyOpen(true);
              }}
            >
              <Sparkles size={16} strokeWidth={1.75} aria-hidden="true" />
              遗留扫描清理
              {legacy && legacy.items.length > 0 && (
                <Badge tone="warning">{legacy.items.length}</Badge>
              )}
            </Button>
            <Button onClick={refreshAll} disabled={resource.loading}>
              <RefreshCw size={16} strokeWidth={1.75} aria-hidden="true" />
              同步统计
            </Button>
          </div>
        }
      />

      {(cleanupAction.error || cleanupAction.success) && (
        <div className="usage-feedback">
          <ActionFeedback error={cleanupAction.error} success={cleanupAction.success} />
        </div>
      )}

      <div className="usage-toolbar">
        <RadioGroup
          label="统计范围"
          name="usage-range"
          value={range}
          onChange={(next) => setRange(next as UsageRange)}
          options={[
            { value: "all", label: "全部" },
            { value: "24h", label: "近 24 小时" },
            { value: "7d", label: "近 7 天" },
            { value: "30d", label: "近 30 天" },
          ]}
        />
        {data && (
          <span className="caption numeric">
            更新时间 {dateTime(data.generatedAt)} · 总调用 {number(data.overall.callCount)} 次
          </span>
        )}
      </div>

      {resource.error && (
        <div className="usage-feedback">
          <LoadError message={resource.error} retry={resource.refresh} />
        </div>
      )}

      {data && data.alerts.length > 0 && (
        <Section
          title={`缓存与 Token 消耗预警（${number(data.alerts.length)}）`}
          description="自动监测 KV Cache 击穿、低缓存命中率、后台组件思考输出膨胀与单次未缓存输入尖峰。"
        >
          <div className="toolset-list">
            {data.alerts.map((alert, idx) => (
              <div className="toolset-card" key={`${alert.code}:${alert.agentId ?? idx}:${idx}`}>
                <div className="toolset-card-bar">
                  <div className="compact-stack" style={{ gap: "4px", minWidth: 0 }}>
                    <div className="row wrap">
                      <AlertTriangle size={15} strokeWidth={1.75} aria-hidden="true" />
                      <strong>{alert.title}</strong>
                      <Badge tone={alert.severity === "critical" ? "danger" : "warning"}>
                        {alert.severity === "critical" ? "严重" : "预警"}
                      </Badge>
                      {alert.agentId && (
                        <Badge tone="neutral">{agentDisplayName(alert.agentId)}</Badge>
                      )}
                    </div>
                    <span className="caption word-wrap">{alert.detail}</span>
                    <span className="caption word-wrap">建议：{alert.suggestion}</span>
                  </div>
                </div>
              </div>
            ))}
          </div>
        </Section>
      )}

      {!data && resource.loading ? (
        <div className="surface surface-body">
          <Skeleton rows={6} />
        </div>
      ) : data && data.overall.callCount === 0 ? (
        <Section title="暂无用量记录">
          <EmptyState
            icon={BarChart3}
            title="该时间范围内没有模型调用"
            description="发起一次对话或运行回归测试后，模型返回的真实 token 与速度数据会统计在这里。"
          />
        </Section>
      ) : data ? (
        <div className="usage-layout">
          <nav className="surface usage-nav" aria-label="统计分类">
            <div className="model-group-nav" role="group" aria-label="选择统计维度">
              <p className="caption agent-nav-heading">统计分类</p>
              {navItems.map(({ id, label, icon: Icon, meta }) => (
                <Button
                  key={id}
                  variant="ghost"
                  shape="rounded"
                  aria-pressed={category === id}
                  onClick={() => setCategory(id)}
                >
                  <span className="usage-nav-item">
                    <span className="usage-nav-label">
                      <Icon size={15} strokeWidth={1.75} aria-hidden="true" />
                      <span>{label}</span>
                    </span>
                    <span className="caption numeric">{meta}</span>
                  </span>
                </Button>
              ))}
            </div>
            <dl className="usage-nav-summary">
              <div>
                <dt>平均输出速率</dt>
                <dd className="numeric">{formatSpeed(data.overall.tokensPerSec)}</dd>
              </div>
              <div>
                <dt>平均首 Token</dt>
                <dd className="numeric">{formatTtft(data.overall.avgTtftMs)}</dd>
              </div>
              <div>
                <dt>综合缓存命中</dt>
                <dd className="numeric" title={overallCache?.title}>
                  {overallCache?.text}
                </dd>
              </div>
              <div>
                <dt>正式会话占比</dt>
                <dd className="numeric">{shareRatio(data.production.totalTokens, overallTotal)}</dd>
              </div>
            </dl>
          </nav>

          <div className="usage-content compact-stack">
            {category === "overview" && (
              <>
                <section className="usage-kpi-grid" aria-label="核心用量指标">
                  <div className="surface usage-kpi">
                    <span className="usage-kpi-label">全部 Token 总量</span>
                    <strong className="usage-kpi-value numeric">
                      {formatTokenValue(data.overall.totalTokens, data.overall.estimated)}
                    </strong>
                    <span className="usage-kpi-sub numeric">
                      入 {formatTokenValue(data.overall.inputTokens)} · 出{" "}
                      {formatTokenValue(data.overall.outputTokens)}
                    </span>
                  </div>

                  <div className="surface usage-kpi">
                    <span className="usage-kpi-label">平均输出速率</span>
                    <strong className="usage-kpi-value numeric">
                      {formatSpeed(data.overall.tokensPerSec)}
                    </strong>
                    <span className="usage-kpi-sub numeric">
                      平均首字 {formatTtft(data.overall.avgTtftMs)}
                    </span>
                  </div>

                  <div className="surface usage-kpi" title={overallCache?.title}>
                    <span className="usage-kpi-label">综合缓存命中率</span>
                    <strong className="usage-kpi-value numeric">{overallCache?.text}</strong>
                    <span className="usage-kpi-sub numeric">
                      {data.overall.cachedInputTokens != null &&
                      data.overall.cacheReportedInputTokens != null
                        ? `命中 ${formatTokens(data.overall.cachedInputTokens)} / ${formatTokens(data.overall.cacheReportedInputTokens)}`
                        : "等待 API 返回缓存字段"}
                    </span>
                  </div>

                  <div className="surface usage-kpi">
                    <span className="usage-kpi-label">正式 / 测试分布</span>
                    <strong className="usage-kpi-value numeric">
                      {formatTokenValue(data.production.totalTokens, data.production.estimated)}
                    </strong>
                    <span className="usage-kpi-sub numeric">
                      正式 {shareRatio(data.production.totalTokens, overallTotal)} · 测试{" "}
                      {formatTokenValue(combinedTest?.totalTokens ?? null)}
                    </span>
                  </div>
                </section>

                {data.byModel.length > 0 && (
                  <Section
                    title="供应商与模型消耗速览"
                    description="按供应商与模型汇总消耗量、平均首字与输出速率。"
                    action={
                      <Button variant="ghost" onClick={() => setCategory("models")}>
                        查看全部模型
                      </Button>
                    }
                  >
                    <div className="usage-table-wrap">
                      <table className="usage-table">
                        <thead>
                          <tr>
                            <th>供应商 / 模型</th>
                            <th className="num-col">调用</th>
                            <th className="num-col">总计</th>
                            <th className="num-col">首 Token</th>
                            <th className="num-col">速率</th>
                            <th className="num-col">缓存命中</th>
                          </tr>
                        </thead>
                        <tbody>
                          {data.byModel.slice(0, 6).map((item) => {
                            const cache = formatCacheCell(item);
                            return (
                              <tr key={item.key}>
                                <td>
                                  <div className="usage-cell-main">
                                    <span className="usage-cell-title">{item.modelName}</span>
                                    <Badge tone={item.simulated ? "neutral" : "accent"}>
                                      {item.providerName}
                                    </Badge>
                                  </div>
                                  {item.remoteModelId !== item.modelName && (
                                    <code className="usage-code">{item.remoteModelId}</code>
                                  )}
                                </td>
                                <td className="num-col numeric">{number(item.callCount)}</td>
                                <td className="num-col numeric">
                                  {formatTokenValue(item.totalTokens, item.estimated)}
                                </td>
                                <td className="num-col numeric">{formatTtft(item.avgTtftMs)}</td>
                                <td className="num-col numeric">
                                  {formatSpeed(item.tokensPerSec)}
                                </td>
                                <td className="num-col numeric" title={cache.title}>
                                  {cache.text}
                                </td>
                              </tr>
                            );
                          })}
                        </tbody>
                      </table>
                    </div>
                  </Section>
                )}

                <Section
                  title="来源分布（正式 vs 测试）"
                  description="按运行来源拆分正式接入会话、调试工作台 Mock 会话与本地回归测试报告。"
                >
                  <div className="usage-table-wrap">
                    <table className="usage-table">
                      <thead>
                        <tr>
                          <th>来源</th>
                          <th className="num-col">调用</th>
                          <th className="num-col">输入</th>
                          <th className="num-col">输出</th>
                          <th className="num-col">总计</th>
                          <th className="num-col">速率</th>
                          <th className="num-col">缓存命中</th>
                        </tr>
                      </thead>
                      <tbody>
                        {[
                          {
                            key: "production",
                            name: "正式会话",
                            badge: "生产",
                            tone: "success" as const,
                            metrics: data.production,
                            cache: prodCache!,
                            extra: `${number(data.byConversation.filter((c) => !c.isTest).length)} 个会话`,
                          },
                          {
                            key: "mock",
                            name: "Mock 调试会话",
                            badge: "测试",
                            tone: "neutral" as const,
                            metrics: data.mockConversations,
                            cache: mockCache!,
                            extra: `${number(data.byConversation.filter((c) => c.isTest).length)} 个会话`,
                          },
                          {
                            key: "regression",
                            name: "回归测试报告",
                            badge: "测试",
                            tone: "neutral" as const,
                            metrics: data.regression,
                            cache: regCache!,
                            extra: `${number(data.regression.reportCount)} 份报告 · ${number(data.regression.passedCount)}/${number(data.regression.scenarioCount)} 通过`,
                          },
                        ].map((row) => (
                          <tr key={row.key}>
                            <td>
                              <div className="usage-cell-main">
                                <span className="usage-cell-title">{row.name}</span>
                                <Badge tone={row.tone}>{row.badge}</Badge>
                              </div>
                              <span className="caption">{row.extra}</span>
                            </td>
                            <td className="num-col numeric">{number(row.metrics.callCount)}</td>
                            <td className="num-col numeric">
                              {formatTokenValue(row.metrics.inputTokens)}
                            </td>
                            <td className="num-col numeric">
                              {formatTokenValue(row.metrics.outputTokens)}
                            </td>
                            <td className="num-col numeric">
                              {formatTokenValue(row.metrics.totalTokens, row.metrics.estimated)}
                            </td>
                            <td className="num-col numeric">
                              {formatSpeed(row.metrics.tokensPerSec)}
                            </td>
                            <td className="num-col numeric" title={row.cache.title}>
                              {row.cache.text}
                            </td>
                          </tr>
                        ))}
                        <tr className="usage-table-summary">
                          <td>
                            <span className="usage-cell-title">测试合计（调试 + 回归）</span>
                          </td>
                          <td className="num-col numeric">
                            {number(combinedTest?.callCount ?? 0)}
                          </td>
                          <td className="num-col numeric">
                            {formatTokenValue(combinedTest?.inputTokens ?? null)}
                          </td>
                          <td className="num-col numeric">
                            {formatTokenValue(combinedTest?.outputTokens ?? null)}
                          </td>
                          <td className="num-col numeric">
                            {formatTokenValue(combinedTest?.totalTokens ?? null)}
                          </td>
                          <td className="num-col numeric">
                            {formatSpeed(combinedTest?.tokensPerSec)}
                          </td>
                          <td className="num-col numeric" title={testCache?.title}>
                            {testCache?.text}
                          </td>
                        </tr>
                      </tbody>
                    </table>
                  </div>
                </Section>
              </>
            )}

            {category === "models" && (
              <Section
                title="按供应商与模型分布"
                description="精确区分每个供应商下的模型消耗量、首字延迟、输出速率（tok/s）与缓存命中率。"
              >
                {data.byModel.length > 0 ? (
                  <div className="usage-table-wrap">
                    <table className="usage-table">
                      <thead>
                        <tr>
                          <th>供应商 / 模型</th>
                          <th className="num-col">调用</th>
                          <th className="num-col">输入</th>
                          <th className="num-col">输出</th>
                          <th className="num-col">总计与占比</th>
                          <th className="num-col">首 Token</th>
                          <th className="num-col">速率</th>
                          <th className="num-col">缓存命中</th>
                          <th className="num-col">操作</th>
                        </tr>
                      </thead>
                      <tbody>
                        {data.byModel.map((item) => {
                          const cache = formatCacheCell(item);
                          const barWidth =
                            item.totalTokens != null
                              ? Math.max(2, Math.round((item.totalTokens / maxModelTokens) * 100))
                              : 0;
                          return (
                            <tr key={item.key}>
                              <td>
                                <div className="usage-cell-main">
                                  <span className="usage-cell-title">{item.modelName}</span>
                                  <Badge tone={item.simulated ? "neutral" : "accent"}>
                                    {item.providerName}
                                  </Badge>
                                </div>
                                <code className="usage-code">{item.remoteModelId}</code>
                              </td>
                              <td className="num-col numeric">{number(item.callCount)}</td>
                              <td className="num-col numeric">
                                {formatTokenValue(item.inputTokens)}
                              </td>
                              <td className="num-col numeric">
                                {formatTokenValue(item.outputTokens)}
                              </td>
                              <td className="num-col numeric">
                                <div className="usage-bar-cell">
                                  <span>
                                    {formatTokenValue(item.totalTokens, item.estimated)}{" "}
                                    <span className="caption">
                                      ({shareRatio(item.totalTokens, overallTotal)})
                                    </span>
                                  </span>
                                  <span className="usage-bar-track" aria-hidden="true">
                                    <span
                                      className="usage-bar-fill"
                                      style={{ width: `${barWidth}%` }}
                                    />
                                  </span>
                                </div>
                              </td>
                              <td className="num-col numeric">{formatTtft(item.avgTtftMs)}</td>
                              <td className="num-col numeric">{formatSpeed(item.tokensPerSec)}</td>
                              <td className="num-col numeric" title={cache.title}>
                                {cache.text}
                              </td>
                              <td className="num-col">
                                <Button
                                  variant="ghost"
                                  disabled={cleanupAction.pending}
                                  onClick={() => {
                                    cleanupAction.reset();
                                    setDeleteTarget({
                                      title: `删除模型「${item.modelName}」的统计`,
                                      description: `将删除 ${item.providerName} / ${item.remoteModelId} 在${RANGE_LABELS[range]}内的全部出站统计记录，不影响已保存的模型配置与对话记录。`,
                                      confirmLabel: "确认删除",
                                      request: {
                                        scope: "model",
                                        range,
                                        providerId: item.providerId,
                                        remoteModelId: item.remoteModelId,
                                      },
                                      successLabel: `已删除模型「${item.modelName}」的统计数据。`,
                                    });
                                  }}
                                >
                                  <Trash2 size={14} strokeWidth={1.75} aria-hidden="true" />
                                  删除
                                </Button>
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                ) : (
                  <EmptyState
                    icon={Cpu}
                    title="暂无模型维度数据"
                    description="产生模型调用后，这里会按供应商与模型展示统计与速率。"
                  />
                )}
              </Section>
            )}

            {category === "agents" && (
              <Section
                title="按 Agent 分布"
                description="展示主 Agent、子 Agent 与记忆整理、群聊路由、系统广播、连接探测等全部出站调用的用量，支持按项删除。"
              >
                <div className="usage-table-wrap">
                  <table className="usage-table">
                    <thead>
                      <tr>
                        <th>Agent</th>
                        <th className="num-col">调用</th>
                        <th className="num-col">输入</th>
                        <th className="num-col">输出</th>
                        <th className="num-col">总计与占比</th>
                        <th className="num-col">首 Token</th>
                        <th className="num-col">速率</th>
                        <th className="num-col">缓存命中</th>
                        <th className="num-col">操作</th>
                      </tr>
                    </thead>
                    <tbody>
                      {data.byAgent.map((item) => {
                        const cache = formatCacheCell(item);
                        const barWidth =
                          item.totalTokens != null
                            ? Math.max(2, Math.round((item.totalTokens / maxAgentTokens) * 100))
                            : 0;
                        const roleLabel = item.isLegacy
                          ? "遗留"
                          : item.agentId === "chat.main"
                            ? "主 Agent"
                            : item.isSubagent
                              ? "子 Agent"
                              : "系统";
                        return (
                          <tr key={item.agentId}>
                            <td>
                              <div className="usage-cell-main">
                                <span className="usage-cell-title">
                                  {agentDisplayName(item.agentId)}
                                </span>
                                <Badge
                                  tone={
                                    item.isLegacy
                                      ? "warning"
                                      : item.isSubagent
                                        ? "accent"
                                        : "neutral"
                                  }
                                >
                                  {roleLabel}
                                </Badge>
                              </div>
                              <code className="usage-code">{item.agentId}</code>
                            </td>
                            <td className="num-col numeric">{number(item.callCount)}</td>
                            <td className="num-col numeric">
                              {formatTokenValue(item.inputTokens)}
                            </td>
                            <td className="num-col numeric">
                              {formatTokenValue(item.outputTokens)}
                            </td>
                            <td className="num-col numeric">
                              <div className="usage-bar-cell">
                                <span>
                                  {formatTokenValue(item.totalTokens, item.estimated)}{" "}
                                  <span className="caption">
                                    ({shareRatio(item.totalTokens, overallTotal)})
                                  </span>
                                </span>
                                <span className="usage-bar-track" aria-hidden="true">
                                  <span
                                    className="usage-bar-fill"
                                    style={{ width: `${barWidth}%` }}
                                  />
                                </span>
                              </div>
                            </td>
                            <td className="num-col numeric">{formatTtft(item.avgTtftMs)}</td>
                            <td className="num-col numeric">{formatSpeed(item.tokensPerSec)}</td>
                            <td className="num-col numeric" title={cache.title}>
                              {cache.text}
                            </td>
                            <td className="num-col">
                              <Button
                                variant="ghost"
                                disabled={cleanupAction.pending}
                                onClick={() => {
                                  cleanupAction.reset();
                                  const label = agentDisplayName(item.agentId);
                                  setDeleteTarget({
                                    title: `删除「${label}」的统计`,
                                    description: `将删除 ${label}（${item.agentId}）在${RANGE_LABELS[range]}内的出站统计记录，不影响 Agent 配置、对话归档与记忆。`,
                                    confirmLabel: "确认删除",
                                    request: { scope: "agent", range, agentId: item.agentId },
                                    successLabel: `已删除「${label}」的统计数据。`,
                                  });
                                }}
                              >
                                <Trash2 size={14} strokeWidth={1.75} aria-hidden="true" />
                                删除
                              </Button>
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              </Section>
            )}

            {category === "conversations" && (
              <Section
                title="按会话明细"
                description={`共 ${number(filteredConversations.length)} 个有模型调用的会话。`}
                action={
                  <RadioGroup
                    label="会话筛选"
                    name="usage-conv-scope"
                    value={convScope}
                    onChange={(v) => setConvScope(v as "all" | "production" | "test")}
                    options={[
                      { value: "all", label: "全部" },
                      { value: "production", label: "正式" },
                      { value: "test", label: "调试" },
                    ]}
                  />
                }
              >
                {filteredConversations.length ? (
                  <div className="usage-table-wrap">
                    <table className="usage-table">
                      <thead>
                        <tr>
                          <th>会话</th>
                          <th className="num-col">调用</th>
                          <th className="num-col">总计</th>
                          <th className="num-col">主 / 子</th>
                          <th className="num-col">速率</th>
                          <th className="num-col">缓存命中</th>
                          <th className="num-col">最近活跃</th>
                          <th className="num-col">操作</th>
                        </tr>
                      </thead>
                      <tbody>
                        {filteredConversations.map((conv) => {
                          const cache = formatCacheCell(conv);
                          return (
                            <tr key={conv.id}>
                              <td>
                                <div className="usage-cell-main">
                                  <span className="usage-cell-title">{conv.name}</span>
                                  <Badge tone={conv.isTest ? "neutral" : "success"}>
                                    {conv.isTest ? "Mock" : "正式"}
                                  </Badge>
                                </div>
                                <span className="caption">
                                  {conv.platform} · {conv.connectorId}
                                </span>
                              </td>
                              <td className="num-col numeric">{number(conv.callCount)}</td>
                              <td className="num-col numeric">
                                {formatTokenValue(conv.totalTokens, conv.estimated)}
                              </td>
                              <td className="num-col numeric">
                                {formatTokenValue(conv.mainTokens)} /{" "}
                                {conv.subagentTokens !== null
                                  ? formatTokens(conv.subagentTokens)
                                  : "—"}
                              </td>
                              <td className="num-col numeric">{formatSpeed(conv.tokensPerSec)}</td>
                              <td className="num-col numeric" title={cache.title}>
                                {cache.text}
                              </td>
                              <td className="num-col numeric">
                                {conv.latestAt ? dateTime(conv.latestAt) : "—"}
                              </td>
                              <td className="num-col">
                                <Button
                                  variant="ghost"
                                  disabled={cleanupAction.pending}
                                  onClick={() => {
                                    cleanupAction.reset();
                                    setDeleteTarget({
                                      title: `删除会话「${conv.name}」的统计`,
                                      description: `仅清除会话「${conv.name}」在${RANGE_LABELS[range]}内的 Token 统计记录，不会删除会话消息、记忆或执行追踪。`,
                                      confirmLabel: "确认删除",
                                      request: {
                                        scope: "conversation",
                                        range,
                                        conversationId: conv.id,
                                      },
                                      successLabel: `已删除会话「${conv.name}」的统计数据。`,
                                    });
                                  }}
                                >
                                  <Trash2 size={14} strokeWidth={1.75} aria-hidden="true" />
                                  删除
                                </Button>
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                ) : (
                  <EmptyState
                    icon={MessageSquare}
                    title="没有匹配的会话记录"
                    description="切换筛选条件或扩大时间范围查看更多会话。"
                  />
                )}
              </Section>
            )}

            {category === "regression" && (
              <Section
                title="回归测试报告明细"
                description={`最近 ${number(data.regression.reports.length)} 份（共 ${number(data.regression.reportCount)} 份，${number(data.regression.passedCount)}/${number(data.regression.scenarioCount)} 场景通过）。`}
                action={
                  data.regression.reports.length > 0 ? (
                    <Button
                      variant="ghost"
                      disabled={cleanupAction.pending}
                      onClick={() => {
                        cleanupAction.reset();
                        setDeleteTarget({
                          title: `清空${RANGE_LABELS[range]}的回归测试报告`,
                          description: `将删除本地回归目录下${RANGE_LABELS[range]}内的全部 JSON 报告文件，操作不可撤销。`,
                          confirmLabel: "确认清空报告",
                          request: { scope: "regression", range },
                          successLabel: `已清空${RANGE_LABELS[range]}的回归测试报告。`,
                        });
                      }}
                    >
                      <Trash2 size={14} strokeWidth={1.75} aria-hidden="true" />
                      清空回归报告
                    </Button>
                  ) : undefined
                }
              >
                {data.regression.reports.length > 0 ? (
                  <div className="usage-table-wrap">
                    <table className="usage-table">
                      <thead>
                        <tr>
                          <th>报告文件</th>
                          <th>模型</th>
                          <th className="num-col">场景通过</th>
                          <th className="num-col">总计</th>
                          <th className="num-col">速率</th>
                          <th className="num-col">缓存命中</th>
                          <th className="num-col">时间</th>
                          <th className="num-col">操作</th>
                        </tr>
                      </thead>
                      <tbody>
                        {data.regression.reports.map((report) => {
                          const cache = formatCacheCell(report);
                          return (
                            <tr key={report.fileName}>
                              <td>
                                <code className="usage-code">{report.fileName}</code>
                              </td>
                              <td>
                                <span className="caption">{report.modelLabel ?? "未记录"}</span>
                              </td>
                              <td className="num-col numeric">
                                {number(report.passedCount)}/{number(report.scenarioCount)}
                              </td>
                              <td className="num-col numeric">
                                {formatTokenValue(report.totalTokens, report.estimated)}
                              </td>
                              <td className="num-col numeric">
                                {formatSpeed(report.tokensPerSec)}
                              </td>
                              <td className="num-col numeric" title={cache.title}>
                                {cache.text}
                              </td>
                              <td className="num-col numeric">
                                {report.createdAt ? dateTime(report.createdAt) : "—"}
                              </td>
                              <td className="num-col">
                                <Button
                                  variant="ghost"
                                  disabled={cleanupAction.pending}
                                  onClick={() => {
                                    cleanupAction.reset();
                                    setDeleteTarget({
                                      title: `删除回归报告「${report.fileName}」`,
                                      description: `将从本地回归目录删除报告文件 ${report.fileName}，操作不可撤销。`,
                                      confirmLabel: "确认删除",
                                      request: { scope: "regression", fileName: report.fileName },
                                      successLabel: `已删除回归报告「${report.fileName}」。`,
                                    });
                                  }}
                                >
                                  <Trash2 size={14} strokeWidth={1.75} aria-hidden="true" />
                                  删除
                                </Button>
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                ) : (
                  <EmptyState
                    icon={FlaskConical}
                    title="该时间范围内没有回归测试报告"
                    description="运行回归测试套件后，生成的用量报告会自动聚合在这里。"
                  />
                )}
              </Section>
            )}
          </div>
        </div>
      ) : null}

      <Dialog
        open={Boolean(deleteTarget)}
        onClose={() => setDeleteTarget(null)}
        busy={cleanupAction.pending}
        title={deleteTarget?.title ?? "删除统计记录"}
        description={deleteTarget?.description ?? ""}
      >
        <div className="compact-stack">
          <ActionFeedback error={cleanupAction.error} success={null} />
          <div className="row wrap" style={{ justifyContent: "flex-end" }}>
            <Button
              disabled={cleanupAction.pending}
              onClick={() => setDeleteTarget(null)}
              data-dialog-initial-focus
            >
              取消
            </Button>
            <Button
              variant="danger"
              disabled={cleanupAction.pending}
              loading={cleanupAction.pending}
              onClick={() => void confirmDeleteUsage()}
            >
              {deleteTarget?.confirmLabel ?? "确认删除"}
            </Button>
          </div>
        </div>
      </Dialog>

      <Dialog
        open={legacyOpen}
        onClose={() => setLegacyOpen(false)}
        busy={cleanupAction.pending}
        title="遗留数据扫描与一键迁移清理"
        description="扫描数据库与本地回归报告中已移除的旧 Agent、旧 MCP/Skills 键、旧默认快照及失效模型引用，升级后只维护一套当前配置。"
      >
        <div className="compact-stack">
          {legacyResource.error && (
            <LoadError message={legacyResource.error} retry={legacyResource.refresh} />
          )}
          {!legacy && legacyResource.loading && <Skeleton rows={3} />}
          {legacy && !legacy.items.length && (
            <p className="caption">当前未扫描到任何遗留数据或旧版配置，一切已是最新结构。</p>
          )}
          {legacy && legacy.items.length > 0 && (
            <div className="toolset-list">
              {legacy.items.map((item) => (
                <div className="toolset-card" key={item.id}>
                  <div className="toolset-card-bar">
                    <div className="compact-stack" style={{ gap: "2px", minWidth: 0 }}>
                      <div className="row wrap">
                        <strong>{item.label}</strong>
                        <Badge tone={item.action === "migrate" ? "accent" : "warning"}>
                          {item.action === "migrate" ? "迁移" : "清理"} · {number(item.count)}
                        </Badge>
                      </div>
                      <span className="caption word-wrap">{item.detail}</span>
                    </div>
                  </div>
                </div>
              ))}
            </div>
          )}
          <ActionFeedback error={cleanupAction.error} success={null} />
          <div className="row wrap" style={{ justifyContent: "flex-end" }}>
            <Button
              disabled={cleanupAction.pending}
              onClick={() => setLegacyOpen(false)}
              data-dialog-initial-focus
            >
              关闭
            </Button>
            <Button
              variant="primary"
              disabled={cleanupAction.pending || !legacy?.items.length}
              loading={cleanupAction.pending}
              onClick={() => void cleanupAllLegacy()}
            >
              一键迁移并清理全部
            </Button>
          </div>
        </div>
      </Dialog>
    </>
  );
}
