import type { UsageMetrics, UsageSummaryView } from "@agent-platform/api-contracts";
import { Section } from "../../components/Layout.js";
import { Button } from "../../components/ui/Button.js";
import { Badge } from "../../components/ui/Feedback.js";
import { formatTokens, number } from "../../lib/format.js";
import {
  formatCacheCell,
  formatMoney,
  formatPricingHint,
  formatSpeed,
  formatTokenValue,
  formatTtft,
  shareRatio,
  type CurrencyMode,
  type UsageCategory,
} from "./usage-helpers.js";

interface UsageOverviewSectionProps {
  data: UsageSummaryView;
  combinedTest: UsageMetrics;
  currency: CurrencyMode;
  onSelectCategory: (category: UsageCategory) => void;
}

export function UsageOverviewSection({
  data,
  combinedTest,
  currency,
  onSelectCategory,
}: UsageOverviewSectionProps) {
  const overallTotal = data.overall.totalTokens ?? null;
  const overallCache = formatCacheCell(data.overall);
  const prodCache = formatCacheCell(data.production);
  const mockCache = formatCacheCell(data.mockConversations);
  const regCache = formatCacheCell(data.regression);
  const testCache = formatCacheCell(combinedTest);
  const savedUsd = data.overall.cacheSavedUsd ?? 0;

  return (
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

        <div
          className="surface usage-kpi"
          title={`参考单价来源：${data.pricingCatalog?.source ?? "builtin"}（已收录 ${number(data.pricingCatalog?.modelCount ?? 0)} 个模型；仅供参考，以供应商实际账单为准）`}
        >
          <span className="usage-kpi-label">估算总费用</span>
          <strong className="usage-kpi-value numeric">
            {formatMoney(data.overall.costUsd, currency)}
          </strong>
          <span className="usage-kpi-sub numeric">
            {savedUsd > 0
              ? `缓存已省 ${formatMoney(savedUsd, currency)} · 正式 ${formatMoney(data.production.costUsd, currency)}`
              : `正式 ${formatMoney(data.production.costUsd, currency)} · 测试 ${formatMoney(combinedTest.costUsd, currency)}`}
          </span>
        </div>

        <div className="surface usage-kpi" title={overallCache.title}>
          <span className="usage-kpi-label">综合缓存命中率</span>
          <strong className="usage-kpi-value numeric">{overallCache.text}</strong>
          <span className="usage-kpi-sub numeric">
            {data.overall.cachedInputTokens != null && data.overall.cacheReportedInputTokens != null
              ? `命中 ${formatTokens(data.overall.cachedInputTokens)} / ${formatTokens(data.overall.cacheReportedInputTokens)}`
              : "等待 API 返回缓存字段"}
          </span>
        </div>

        <div className="surface usage-kpi">
          <span className="usage-kpi-label">平均输出速率</span>
          <strong className="usage-kpi-value numeric">
            {formatSpeed(data.overall.tokensPerSec)}
          </strong>
          <span className="usage-kpi-sub numeric">
            平均首字 {formatTtft(data.overall.avgTtftMs)} · 正式占比{" "}
            {shareRatio(data.production.totalTokens, overallTotal)}
          </span>
        </div>
      </section>

      {data.byModel.length > 0 && (
        <Section
          title="供应商与模型消耗速览"
          description="按供应商与模型汇总消耗量、估算费用、平均首字与输出速率。"
          action={
            <Button variant="ghost" onClick={() => onSelectCategory("models")}>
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
                  <th className="num-col">估算费用</th>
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
                      <td
                        className="num-col numeric"
                        title={
                          item.simulated
                            ? "Mock 本地模拟调用不计费"
                            : `${formatPricingHint(item.pricing, currency)}${(item.cacheSavedUsd ?? 0) > 0 ? `；缓存已省 ${formatMoney(item.cacheSavedUsd, currency)}` : ""}`
                        }
                      >
                        {formatMoney(item.costUsd, currency)}
                      </td>
                      <td className="num-col numeric">{formatSpeed(item.tokensPerSec)}</td>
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
                <th className="num-col">估算费用</th>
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
                  cache: prodCache,
                  extra: `${number(data.byConversation.filter((c) => !c.isTest).length)} 个会话`,
                },
                {
                  key: "mock",
                  name: "Mock 调试会话",
                  badge: "测试",
                  tone: "neutral" as const,
                  metrics: data.mockConversations,
                  cache: mockCache,
                  extra: `${number(data.byConversation.filter((c) => c.isTest).length)} 个会话`,
                },
                {
                  key: "regression",
                  name: "回归测试报告",
                  badge: "测试",
                  tone: "neutral" as const,
                  metrics: data.regression,
                  cache: regCache,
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
                  <td className="num-col numeric">{formatTokenValue(row.metrics.inputTokens)}</td>
                  <td className="num-col numeric">{formatTokenValue(row.metrics.outputTokens)}</td>
                  <td className="num-col numeric">
                    {formatTokenValue(row.metrics.totalTokens, row.metrics.estimated)}
                  </td>
                  <td className="num-col numeric">{formatMoney(row.metrics.costUsd, currency)}</td>
                  <td className="num-col numeric" title={row.cache.title}>
                    {row.cache.text}
                  </td>
                </tr>
              ))}
              <tr className="usage-table-summary">
                <td>
                  <span className="usage-cell-title">测试合计（调试 + 回归）</span>
                </td>
                <td className="num-col numeric">{number(combinedTest.callCount)}</td>
                <td className="num-col numeric">{formatTokenValue(combinedTest.inputTokens)}</td>
                <td className="num-col numeric">{formatTokenValue(combinedTest.outputTokens)}</td>
                <td className="num-col numeric">{formatTokenValue(combinedTest.totalTokens)}</td>
                <td className="num-col numeric">{formatMoney(combinedTest.costUsd, currency)}</td>
                <td className="num-col numeric" title={testCache.title}>
                  {testCache.text}
                </td>
              </tr>
            </tbody>
          </table>
        </div>
      </Section>
    </>
  );
}
