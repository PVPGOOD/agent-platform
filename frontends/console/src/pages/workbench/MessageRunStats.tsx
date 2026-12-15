import { useEffect, useState } from "react";
import type { ApiClient, ExecutionNodeView } from "@agent-platform/api-contracts";
import { formatDuration, formatPercent, formatTokens } from "../../lib/format.js";

interface CachedExecution {
  nodes: ExecutionNodeView[];
  samplingTier?: "casual" | "lookup" | "deep" | undefined;
}

const executionCache = new Map<string, CachedExecution>();
const MAX_CACHE = 100;

interface RunStatsSummary {
  inputTokens: number;
  outputTokens: number;
  toolCount: number;
  subagentCount: number;
  cacheHitRate: number | null;
  ttftMs: number | null;
  tokensPerSec: number | null;
}

function summarizeRun(nodes: ExecutionNodeView[]): RunStatsSummary | null {
  if (!nodes.length) return null;
  const root = nodes.find((node) => node.kind === "agent" && node.parentId === null);
  const llmNodes = nodes.filter((node) => node.kind === "llm");
  if (!llmNodes.length) return null;

  let inputTokens = 0;
  let outputTokens = 0;
  let totalLlmDurationMs = 0;
  let cachedInputTokens = 0;
  let cacheMeasuredInput = 0;

  for (const node of llmNodes) {
    if (node.usage) {
      inputTokens += node.usage.input;
      outputTokens += node.usage.output;
      if (node.usage.output > 0 && typeof node.durationMs === "number" && node.durationMs > 0) {
        totalLlmDurationMs += node.durationMs;
      }
      if (typeof node.usage.cachedInput === "number") {
        cacheMeasuredInput += node.usage.input;
        cachedInputTokens += node.usage.cachedInput;
      }
    }
  }

  const mainLlm = llmNodes.find((node) => node.parentId === root?.id) ?? llmNodes[0];
  const toolCount = nodes.filter((node) => node.kind === "tool").length;
  const subagentCount = nodes.filter(
    (node) => node.kind === "agent" && node.parentId !== null && node.agentId !== "system.guard",
  ).length;

  return {
    inputTokens,
    outputTokens,
    toolCount,
    subagentCount,
    cacheHitRate: cacheMeasuredInput > 0 ? cachedInputTokens / cacheMeasuredInput : null,
    ttftMs: typeof mainLlm?.ttftMs === "number" ? mainLlm.ttftMs : null,
    tokensPerSec:
      outputTokens > 0 && totalLlmDurationMs > 0
        ? Number((outputTokens / (totalLlmDurationMs / 1000)).toFixed(1))
        : null,
  };
}

export function MessageRunStats({ api, runId }: { api: ApiClient; runId: string }) {
  const [data, setData] = useState<CachedExecution | null>(() => executionCache.get(runId) ?? null);

  useEffect(() => {
    const cached = executionCache.get(runId);
    if (cached) {
      setData(cached);
      return;
    }
    let cancelled = false;
    void api
      .execution(runId)
      .then((res) => {
        if (cancelled) return;
        if (executionCache.size >= MAX_CACHE) {
          const oldest = executionCache.keys().next().value;
          if (oldest) executionCache.delete(oldest);
        }
        const entry: CachedExecution = { nodes: res.nodes, samplingTier: res.samplingTier };
        executionCache.set(runId, entry);
        setData(entry);
      })
      .catch(() => {
        if (!cancelled) setData({ nodes: [] });
      });
    return () => {
      cancelled = true;
    };
  }, [api, runId]);

  const stats = data ? summarizeRun(data.nodes) : null;
  if (!stats) return null;

  const items: string[] = [];
  if (data?.samplingTier) {
    items.push(`路由 ${data.samplingTier}`);
  }
  if (stats.inputTokens > 0 || stats.outputTokens > 0) {
    items.push(
      `Token 入 ${formatTokens(stats.inputTokens)} · 出 ${formatTokens(stats.outputTokens)}`,
    );
  }
  if (stats.toolCount > 0 || stats.subagentCount > 0) {
    const parts: string[] = [];
    if (stats.toolCount > 0) parts.push(`工具 ${stats.toolCount}`);
    if (stats.subagentCount > 0) parts.push(`子任务 ${stats.subagentCount}`);
    items.push(parts.join(" · "));
  }
  if (stats.cacheHitRate !== null) {
    items.push(`缓存 ${formatPercent(stats.cacheHitRate)}`);
  }
  if (stats.ttftMs !== null) {
    items.push(`首字 ${formatDuration(stats.ttftMs)}`);
  }
  if (stats.tokensPerSec !== null) {
    items.push(`${stats.tokensPerSec} tok/s`);
  }

  if (!items.length) return null;

  return (
    <span className="answer-stats numeric" title="包含主 Agent 与全部 Subagent 的汇总统计">
      {items.map((item, idx) => (
        <span key={idx} className="answer-stats-item">
          {item}
        </span>
      ))}
    </span>
  );
}
