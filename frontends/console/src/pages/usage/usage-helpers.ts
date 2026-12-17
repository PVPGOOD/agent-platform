import type {
  ModelPricingView,
  UsageDeleteRequest,
  UsageMetrics,
  UsageRange,
} from "@agent-platform/api-contracts";
import { formatDuration, formatPercent, formatTokens, number } from "../../lib/format.js";

export type UsageCategory = "overview" | "models" | "agents" | "conversations" | "regression";
export type CurrencyMode = "USD" | "CNY";

export const USD_TO_CNY = 7.2;

export type DeleteConfirmTarget = {
  title: string;
  description: string;
  confirmLabel: string;
  request: UsageDeleteRequest;
  successLabel: string;
};

export const RANGE_LABELS: Record<UsageRange, string> = {
  all: "全部时间",
  "24h": "近 24 小时",
  "7d": "近 7 天",
  "30d": "近 30 天",
};

export function computeCacheRate(metrics: UsageMetrics): number | null {
  if (
    metrics.cachedInputTokens == null ||
    metrics.cacheReportedInputTokens == null ||
    metrics.cacheReportedInputTokens <= 0
  ) {
    return null;
  }
  return metrics.cachedInputTokens / metrics.cacheReportedInputTokens;
}

export function formatCacheCell(metrics: UsageMetrics): { text: string; title: string } {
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

export function formatTokenValue(value: number | null, estimated = false): string {
  if (value === null) return "未记录";
  return `${estimated ? "约 " : ""}${formatTokens(value)}`;
}

export function formatSpeed(value: number | null | undefined): string {
  return typeof value === "number" && Number.isFinite(value) ? `${value} tok/s` : "未记录";
}

export function formatTtft(value: number | null | undefined): string {
  return typeof value === "number" && Number.isFinite(value) ? formatDuration(value) : "未记录";
}

export function formatMoney(usd: number | null | undefined, currency: CurrencyMode): string {
  if (typeof usd !== "number" || !Number.isFinite(usd)) return "未匹配单价";
  const amount = currency === "CNY" ? usd * USD_TO_CNY : usd;
  const symbol = currency === "CNY" ? "¥" : "$";
  if (amount === 0) return `${symbol}0.00`;
  if (amount < 0.0001) return `<${symbol}0.0001`;
  if (amount < 0.01) return `${symbol}${amount.toFixed(4)}`;
  if (amount < 1) return `${symbol}${amount.toFixed(3)}`;
  return `${symbol}${amount.toFixed(2)}`;
}

export function formatPricingHint(
  pricing: ModelPricingView | null | undefined,
  currency: CurrencyMode,
): string {
  if (!pricing) return "未匹配公开单价";
  const mult = currency === "CNY" ? USD_TO_CNY : 1;
  const symbol = currency === "CNY" ? "¥" : "$";
  const fmt = (v: number) => {
    const scaled = v * mult;
    return scaled < 0.01 ? scaled.toFixed(4) : scaled < 0.1 ? scaled.toFixed(3) : scaled.toFixed(2);
  };
  const cacheStr =
    pricing.cacheReadPerMillion !== null
      ? ` / 缓存 ${symbol}${fmt(pricing.cacheReadPerMillion)}`
      : "";
  const src = pricing.source === "models.dev" ? "models.dev" : "内置基准";
  return `入 ${symbol}${fmt(pricing.inputPerMillion)}${cacheStr} / 出 ${symbol}${fmt(pricing.outputPerMillion)} 每 1M（${src}）`;
}

export function combineTestMetrics(a: UsageMetrics, b: UsageMetrics): UsageMetrics {
  const callCount = a.callCount + b.callCount;
  const hasTotal = a.totalTokens !== null || b.totalTokens !== null;
  const hasInput = a.inputTokens !== null || b.inputTokens !== null;
  const hasOutput = a.outputTokens !== null || b.outputTokens !== null;
  const hasCache = a.cachedInputTokens !== null || b.cachedInputTokens !== null;
  const hasCost = a.costUsd != null || b.costUsd != null;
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
    costUsd: hasCost ? Number(((a.costUsd ?? 0) + (b.costUsd ?? 0)).toFixed(6)) : null,
    cacheSavedUsd: hasCost
      ? Number(((a.cacheSavedUsd ?? 0) + (b.cacheSavedUsd ?? 0)).toFixed(6))
      : null,
  };
}

export function shareRatio(part: number | null, whole: number | null): string {
  if (part === null || whole === null || whole <= 0) return "—";
  return formatPercent(part / whole);
}
