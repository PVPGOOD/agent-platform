import { useCallback, useState } from "react";
import { BarChart3, Bot, FlaskConical, LayoutGrid, MessageSquare, RefreshCw } from "lucide-react";
import type { ApiClient, UsageMetrics, UsageRange } from "@agent-platform/api-contracts";
import { PageHeader, Section } from "../components/Layout.js";
import { Button } from "../components/ui/Button.js";
import { RadioGroup } from "../components/ui/Fields.js";
import { Badge, EmptyState, LoadError, Skeleton } from "../components/ui/Feedback.js";
import { useResource } from "../hooks/useResource.js";
import { dateTime, formatPercent, formatTokens, number } from "../lib/format.js";
import { agentDisplayName } from "./workbench/execution-tree.js";

type UsageCategory = "overview" | "agents" | "conversations" | "regression";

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
  };
}

function shareRatio(part: number | null, whole: number | null): string {
  if (part === null || whole === null || whole <= 0) return "—";
  return formatPercent(part / whole);
}

export function Usage({ api }: { api: ApiClient }) {
  const [range, setRange] = useState<UsageRange>("all");
  const [category, setCategory] = useState<UsageCategory>("overview");
  const [convScope, setConvScope] = useState<"all" | "production" | "test">("all");
  const resource = useResource(
    useCallback(() => api.usageSummary(range), [api, range]),
    undefined,
    { scope: api, key: `usage:${range}` },
  );
  const data = resource.data;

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
        description="基于模型 API 实际返回的用量与缓存读取字段，汇总全部会话、各 Agent 与测试消耗。"
        action={
          <Button onClick={resource.refresh} disabled={resource.loading}>
            <RefreshCw size={16} strokeWidth={1.75} aria-hidden="true" />
            同步统计
          </Button>
        }
      />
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

      {!data && resource.loading ? (
        <div className="surface surface-body">
          <Skeleton rows={6} />
        </div>
      ) : data && data.overall.callCount === 0 ? (
        <Section title="暂无用量记录">
          <EmptyState
            icon={BarChart3}
            title="该时间范围内没有模型调用"
            description="发起一次对话或运行回归测试后，模型返回的真实 token 与缓存命中数据会统计在这里。"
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
                <dt>综合缓存命中</dt>
                <dd className="numeric" title={overallCache?.title}>
                  {overallCache?.text}
                </dd>
              </div>
              <div>
                <dt>正式会话占比</dt>
                <dd className="numeric">{shareRatio(data.production.totalTokens, overallTotal)}</dd>
              </div>
              <div>
                <dt>测试消耗占比</dt>
                <dd className="numeric">
                  {shareRatio(combinedTest?.totalTokens ?? null, overallTotal)}
                </dd>
              </div>
            </dl>
          </nav>

          <div className="usage-content compact-stack">
            {category === "overview" && (
              <>
                <section className="usage-kpi-grid" aria-label="核心用量指标">
                  <div
                    className="surface usage-kpi"
                    title={`全部模型实际消耗（正式会话 + Mock 调试 + 回归测试）：总计 ${data.overall.totalTokens != null ? number(data.overall.totalTokens) : "未记录"} = 输入 ${data.overall.inputTokens != null ? number(data.overall.inputTokens) : "未记录"} + 输出 ${data.overall.outputTokens != null ? number(data.overall.outputTokens) : "未记录"}`}
                  >
                    <span className="usage-kpi-label">全部 Token 总量</span>
                    <strong className="usage-kpi-value numeric">
                      {formatTokenValue(data.overall.totalTokens, data.overall.estimated)}
                    </strong>
                    <span className="usage-kpi-sub numeric">
                      入 {formatTokenValue(data.overall.inputTokens)} · 出{" "}
                      {formatTokenValue(data.overall.outputTokens)}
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

                  <div
                    className="surface usage-kpi"
                    title={`正式会话消耗（非 Mock 平台且非模拟模型）：共 ${number(data.production.callCount)} 次调用`}
                  >
                    <span className="usage-kpi-label">正式会话用量</span>
                    <strong className="usage-kpi-value numeric">
                      {formatTokenValue(data.production.totalTokens, data.production.estimated)}
                    </strong>
                    <span className="usage-kpi-sub numeric">
                      占比 {shareRatio(data.production.totalTokens, overallTotal)} · 缓存{" "}
                      {prodCache?.text}
                    </span>
                  </div>

                  <div
                    className="surface usage-kpi"
                    title={`测试总消耗（Mock 调试会话 ${number(data.mockConversations.callCount)} 次 + 回归测试 ${number(data.regression.callCount)} 次）`}
                  >
                    <span className="usage-kpi-label">测试与调试总量</span>
                    <strong className="usage-kpi-value numeric">
                      {formatTokenValue(combinedTest?.totalTokens ?? null, combinedTest?.estimated)}
                    </strong>
                    <span className="usage-kpi-sub numeric">
                      占比 {shareRatio(combinedTest?.totalTokens ?? null, overallTotal)} · 调试{" "}
                      {formatTokenValue(data.mockConversations.totalTokens)} / 回归{" "}
                      {formatTokenValue(data.regression.totalTokens)}
                    </span>
                  </div>
                </section>

                <Section
                  title="来源分布（正式 vs 测试）"
                  description="按运行来源拆分正式接入会话、调试工作台 Mock 会话与本地回归测试报告。"
                >
                  <div className="usage-table-wrap">
                    <table className="usage-table">
                      <thead>
                        <tr>
                          <th>来源</th>
                          <th className="num-col">调用次数</th>
                          <th className="num-col">输入 Token</th>
                          <th className="num-col">输出 Token</th>
                          <th className="num-col">总计</th>
                          <th className="num-col">占比</th>
                          <th className="num-col">缓存命中率</th>
                          <th className="num-col">API 缓存读取</th>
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
                            extra: `${number(data.regression.reportCount)} 份报告 · ${number(data.regression.passedCount)}/${number(data.regression.scenarioCount)} 场景通过`,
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
                              {shareRatio(row.metrics.totalTokens, overallTotal)}
                            </td>
                            <td className="num-col numeric" title={row.cache.title}>
                              {row.cache.text}
                            </td>
                            <td className="num-col numeric" title={row.cache.title}>
                              {row.metrics.cachedInputTokens != null
                                ? formatTokens(row.metrics.cachedInputTokens)
                                : "未记录"}
                            </td>
                          </tr>
                        ))}
                        <tr className="usage-table-summary">
                          <td>
                            <div className="usage-cell-main">
                              <span className="usage-cell-title">测试合计（调试 + 回归）</span>
                            </div>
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
                            {shareRatio(combinedTest?.totalTokens ?? null, overallTotal)}
                          </td>
                          <td className="num-col numeric" title={testCache?.title}>
                            {testCache?.text}
                          </td>
                          <td className="num-col numeric">
                            {combinedTest?.cachedInputTokens != null
                              ? formatTokens(combinedTest.cachedInputTokens)
                              : "未记录"}
                          </td>
                        </tr>
                      </tbody>
                    </table>
                  </div>
                </Section>
              </>
            )}

            {category === "agents" && (
              <Section
                title="按 Agent 分布"
                description="展示主 Agent、各子 Agent（含历史版本 ID）与系统组件的消耗、占比与缓存命中率。"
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
                        <th className="num-col">正式</th>
                        <th className="num-col">测试</th>
                        <th className="num-col">缓存命中率</th>
                      </tr>
                    </thead>
                    <tbody>
                      {data.byAgent.map((item) => {
                        const cache = formatCacheCell(item);
                        const barWidth =
                          item.totalTokens != null
                            ? Math.max(2, Math.round((item.totalTokens / maxAgentTokens) * 100))
                            : 0;
                        const roleLabel =
                          item.agentId === "chat.main"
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
                                <Badge tone={item.isSubagent ? "accent" : "neutral"}>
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
                            <td className="num-col numeric">
                              {formatTokenValue(item.productionTokens)}
                            </td>
                            <td className="num-col numeric">{formatTokenValue(item.testTokens)}</td>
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

            {category === "conversations" && (
              <Section
                title="按会话明细"
                description={`共 ${number(filteredConversations.length)} 个有模型调用的会话，拆分主 Agent 与子 Agent 用量。`}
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
                          <th className="num-col">输入</th>
                          <th className="num-col">输出</th>
                          <th className="num-col">总计</th>
                          <th className="num-col">主 Agent</th>
                          <th className="num-col">子 Agent</th>
                          <th className="num-col">缓存命中率</th>
                          <th className="num-col">最近活跃</th>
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
                                    {conv.isTest ? "Mock 调试" : "正式"}
                                  </Badge>
                                </div>
                                <span className="caption">
                                  {conv.platform} · {conv.connectorId}
                                </span>
                              </td>
                              <td className="num-col numeric">{number(conv.callCount)}</td>
                              <td className="num-col numeric">
                                {formatTokenValue(conv.inputTokens)}
                              </td>
                              <td className="num-col numeric">
                                {formatTokenValue(conv.outputTokens)}
                              </td>
                              <td className="num-col numeric">
                                {formatTokenValue(conv.totalTokens, conv.estimated)}
                              </td>
                              <td className="num-col numeric">
                                {formatTokenValue(conv.mainTokens)}
                              </td>
                              <td className="num-col numeric">
                                {conv.subagentTokens !== null
                                  ? formatTokens(conv.subagentTokens)
                                  : "—"}
                              </td>
                              <td className="num-col numeric" title={cache.title}>
                                {cache.text}
                              </td>
                              <td className="num-col numeric">
                                {conv.latestAt ? dateTime(conv.latestAt) : "—"}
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
                description={`最近 ${number(data.regression.reports.length)} 份（共 ${number(data.regression.reportCount)} 份，${number(data.regression.passedCount)}/${number(data.regression.scenarioCount)} 场景通过），数据来自本地 .data/regression/*.json。`}
              >
                {data.regression.reports.length > 0 ? (
                  <div className="usage-table-wrap">
                    <table className="usage-table">
                      <thead>
                        <tr>
                          <th>报告文件</th>
                          <th>模型</th>
                          <th className="num-col">场景通过</th>
                          <th className="num-col">调用</th>
                          <th className="num-col">输入</th>
                          <th className="num-col">输出</th>
                          <th className="num-col">总计</th>
                          <th className="num-col">缓存命中率</th>
                          <th className="num-col">时间</th>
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
                              <td className="num-col numeric">{number(report.callCount)}</td>
                              <td className="num-col numeric">
                                {formatTokenValue(report.inputTokens)}
                              </td>
                              <td className="num-col numeric">
                                {formatTokenValue(report.outputTokens)}
                              </td>
                              <td className="num-col numeric">
                                {formatTokenValue(report.totalTokens, report.estimated)}
                              </td>
                              <td className="num-col numeric" title={cache.title}>
                                {cache.text}
                              </td>
                              <td className="num-col numeric">
                                {report.createdAt ? dateTime(report.createdAt) : "—"}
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
    </>
  );
}
