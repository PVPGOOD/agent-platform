import { useEffect, useMemo, useState } from "react";
import type { ApiClient } from "@agent-platform/api-contracts";
import { formatDuration, formatPercent, formatTokens } from "../../lib/format.js";
import {
  buildRunHierarchy,
  fetchExecutionCached,
  getCachedExecution,
  type CachedExecution,
} from "./execution-tree.js";

export function MessageRunStats({ api, runId }: { api: ApiClient; runId: string }) {
  const [data, setData] = useState<CachedExecution | null>(() => getCachedExecution(runId));

  useEffect(() => {
    const cached = getCachedExecution(runId);
    if (cached) {
      setData(cached);
      return;
    }
    let cancelled = false;
    void fetchExecutionCached(api, runId).then((entry) => {
      if (!cancelled) setData(entry);
    });
    return () => {
      cancelled = true;
    };
  }, [api, runId]);

  const hierarchy = useMemo(
    () => (data && data.nodes.length ? buildRunHierarchy(data.nodes) : null),
    [data],
  );
  if (!hierarchy || hierarchy.stats.llmCalls === 0) return null;

  const { stats, subagents, mainTools, totalSubagentTools } = hierarchy;
  const items: string[] = [];

  if (stats.inputTokens > 0 || stats.outputTokens > 0) {
    const prefix = stats.estimated ? "约 " : "";
    items.push(
      `${prefix}入 ${formatTokens(stats.inputTokens)} · 出 ${formatTokens(stats.outputTokens)}`,
    );
  }
  const subTotal = stats.subagentInputTokens + stats.subagentOutputTokens;
  if (subTotal > 0) {
    const mainTotal = stats.mainInputTokens + stats.mainOutputTokens;
    items.push(`主 ${formatTokens(mainTotal)} / 子 ${formatTokens(subTotal)}`);
  }
  if (stats.cacheHitRate !== null) {
    items.push(`缓存 ${formatPercent(stats.cacheHitRate)}`);
  }
  if (subagents.length > 0 || mainTools.length > 0) {
    const parts: string[] = [];
    if (subagents.length > 0) parts.push(`子 Agent ${subagents.length}`);
    const totalTools = mainTools.length + totalSubagentTools;
    if (totalTools > 0) parts.push(`工具 ${totalTools}`);
    items.push(parts.join(" · "));
  }
  if (stats.ttftMs !== null) {
    items.push(`首字 ${formatDuration(stats.ttftMs)}`);
  }
  if (stats.tokensPerSec !== null) {
    items.push(`${stats.tokensPerSec} tok/s`);
  }

  if (!items.length) return null;

  const tooltip = [
    `模型调用 ${stats.llmCalls} 次`,
    `主 Agent：入 ${formatTokens(stats.mainInputTokens)} / 出 ${formatTokens(stats.mainOutputTokens)}`,
    subTotal > 0
      ? `子 Agent：入 ${formatTokens(stats.subagentInputTokens)} / 出 ${formatTokens(stats.subagentOutputTokens)}`
      : null,
    stats.cacheReportedInputTokens > 0
      ? `缓存命中：${formatTokens(stats.cachedInputTokens)} / ${formatTokens(stats.cacheReportedInputTokens)}`
      : null,
  ]
    .filter(Boolean)
    .join("；");

  return (
    <span className="answer-stats numeric" title={tooltip}>
      {items.map((item, idx) => (
        <span key={idx} className="answer-stats-item">
          {item}
        </span>
      ))}
    </span>
  );
}
