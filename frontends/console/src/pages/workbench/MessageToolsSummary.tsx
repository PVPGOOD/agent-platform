import { useEffect, useMemo, useState } from "react";
import { Archive, BookOpen, ChevronRight, Layers, Wrench } from "lucide-react";
import type { ApiClient, ExecutionNodeView } from "@agent-platform/api-contracts";
import { Badge } from "../../components/ui/Feedback.js";
import { formatDuration, formatPercent, formatTokens } from "../../lib/format.js";
import { buildRunHierarchy, fetchExecutionCached, getCachedExecution } from "./execution-tree.js";
import {
  extractSkillNamesFromRequest,
  parseSkillsReadNode,
  ToolCallTraceItem,
} from "./ToolCallTraceItem.js";

const STATE_META = {
  done: { label: "已完成", tone: "success" as const },
  running: { label: "执行中", tone: "accent" as const },
  failed: { label: "失败", tone: "danger" as const },
};

export function MessageToolsSummary({
  api,
  runId,
  fallback,
}: {
  api: ApiClient;
  runId?: string | undefined;
  fallback: { detail: string }[];
}) {
  const [nodes, setNodes] = useState<ExecutionNodeView[] | null>(() =>
    runId ? (getCachedExecution(runId)?.nodes ?? null) : null,
  );
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    if (!runId) return;
    const cached = getCachedExecution(runId);
    if (cached) {
      setNodes(cached.nodes);
      return;
    }
    let cancelled = false;
    setLoading(true);
    void fetchExecutionCached(api, runId)
      .then((res) => {
        if (!cancelled) setNodes(res.nodes);
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [api, runId]);

  const hierarchy = useMemo(() => (nodes ? buildRunHierarchy(nodes) : null), [nodes]);

  const loadedSkillLabels = useMemo(() => {
    if (!hierarchy) return [] as string[];
    const allToolNodes = [
      ...hierarchy.mainTools,
      ...hierarchy.subagents.flatMap((sub) => sub.tools),
    ];
    const labels: string[] = [];
    const seen = new Set<string>();
    for (const tool of allToolNodes) {
      const parsed = parseSkillsReadNode(tool);
      if (!parsed) continue;
      for (const s of parsed.skills) {
        if (!seen.has(s.name)) {
          seen.add(s.name);
          labels.push(s.name);
        }
      }
      for (const r of parsed.references) {
        const key = `${r.skill}/${r.reference}`;
        if (!seen.has(key)) {
          seen.add(key);
          labels.push(key);
        }
      }
      if (parsed.skills.length === 0 && parsed.references.length === 0) {
        for (const req of extractSkillNamesFromRequest(tool.request)) {
          if (!seen.has(req)) {
            seen.add(req);
            labels.push(req);
          }
        }
      }
    }
    return labels;
  }, [hierarchy]);

  const nonSkillMainTools = useMemo(
    () => (hierarchy ? hierarchy.mainTools.filter((t) => t.name !== "skills_read") : []),
    [hierarchy],
  );
  const skillMainTools = useMemo(
    () => (hierarchy ? hierarchy.mainTools.filter((t) => t.name === "skills_read") : []),
    [hierarchy],
  );

  const hasSubagents = (hierarchy?.subagents.length ?? 0) > 0;
  const hasMainTools = (hierarchy?.mainTools.length ?? 0) > 0;
  const hasSkillsOnly =
    loadedSkillLabels.length > 0 && !hasSubagents && nonSkillMainTools.length === 0;
  const hasAny = hasSubagents || hasMainTools || fallback.length > 0;

  if (!loading && nodes !== null && !hasAny) return null;
  if (!hasAny && !runId) return null;

  const summaryParts: string[] = [];
  if (hierarchy) {
    if (loadedSkillLabels.length > 0) {
      const preview = loadedSkillLabels.slice(0, 2).join("、");
      const extra = loadedSkillLabels.length > 2 ? ` +${loadedSkillLabels.length - 2}` : "";
      summaryParts.push(`已读 Skill（${preview}${extra}）`);
    }
    if (hierarchy.subagents.length > 0) {
      summaryParts.push(
        `子 Agent ${hierarchy.subagents.length}${hierarchy.totalSubagentTools > 0 ? `（工具 ${hierarchy.totalSubagentTools}）` : ""}`,
      );
    }
    if (nonSkillMainTools.length > 0) {
      summaryParts.push(`主工具 ${nonSkillMainTools.length}`);
    }
    if (hierarchy.allRecordIds.length > 0) {
      summaryParts.push(`落盘 ${hierarchy.allRecordIds.length}`);
    }
  }
  const summaryLabel =
    summaryParts.length > 0
      ? summaryParts.join(" · ")
      : fallback.length > 0
        ? `工具调用 · ${fallback.length}`
        : "加载工具记录…";

  return (
    <details className={`message-tools${hasSkillsOnly ? " message-tools--skills" : ""}`}>
      <summary>
        <ChevronRight
          size={12}
          strokeWidth={2}
          className="message-tools-chevron"
          aria-hidden="true"
        />
        {hasSkillsOnly ? (
          <BookOpen size={12} strokeWidth={1.75} aria-hidden="true" />
        ) : hasSubagents ? (
          <Layers size={12} strokeWidth={1.75} aria-hidden="true" />
        ) : (
          <Wrench size={12} strokeWidth={1.75} aria-hidden="true" />
        )}
        <span>{summaryLabel}</span>
      </summary>
      <div className="tools-panel">
        {loading && !hierarchy && <p className="caption">加载执行详情…</p>}

        {hierarchy && hierarchy.subagents.length > 0 && (
          <div className="tools-group">
            {hierarchy.subagents.map((sub) => {
              const state = STATE_META[sub.state];
              const subCacheRate =
                sub.cacheReportedInputTokens > 0
                  ? formatPercent(sub.cachedInputTokens / sub.cacheReportedInputTokens)
                  : null;
              return (
                <div key={sub.id} className="subagent-card">
                  <div className="subagent-card-head">
                    <span className="subagent-card-title">
                      <Layers size={12} strokeWidth={1.75} aria-hidden="true" />
                      <strong>{sub.label}</strong>
                      <code>{sub.agentId}</code>
                    </span>
                    <span className="subagent-card-meta numeric">
                      <Badge tone={state.tone}>{state.label}</Badge>
                      {sub.durationMs != null && <span>{formatDuration(sub.durationMs)}</span>}
                      {(sub.inputTokens > 0 || sub.outputTokens > 0) && (
                        <span>
                          入 {formatTokens(sub.inputTokens)} · 出 {formatTokens(sub.outputTokens)}
                        </span>
                      )}
                      {subCacheRate && <span>缓存 {subCacheRate}</span>}
                    </span>
                  </div>
                  {sub.task && <p className="subagent-card-task">{sub.task}</p>}
                  {sub.error && <p className="subagent-card-error">{sub.error}</p>}
                  {sub.recordIds.length > 0 && (
                    <div className="subagent-card-records">
                      <Archive size={11} strokeWidth={1.75} aria-hidden="true" />
                      <span className="caption">本地研究落盘：</span>
                      {sub.recordIds.slice(0, 6).map((rid) => (
                        <code key={rid}>{rid}</code>
                      ))}
                      {sub.recordIds.length > 6 && (
                        <span className="caption">+{sub.recordIds.length - 6}</span>
                      )}
                    </div>
                  )}
                  {sub.tools.length > 0 ? (
                    <div className="subagent-card-tools">
                      <div className="subagent-card-tools-label">
                        子 Agent 工具调用（{sub.tools.length}）
                      </div>
                      <ul className="live-trace-list">
                        {sub.tools.map((tool) => (
                          <ToolCallTraceItem key={tool.id} node={tool} />
                        ))}
                      </ul>
                    </div>
                  ) : (
                    <p className="caption subagent-card-empty">本次子任务未调用外部工具</p>
                  )}
                </div>
              );
            })}
          </div>
        )}

        {skillMainTools.length > 0 && (
          <div className="tools-group">
            {(hasSubagents || nonSkillMainTools.length > 0) && (
              <div className="tools-group-heading">
                <BookOpen size={11} strokeWidth={1.75} aria-hidden="true" />
                <span>已阅读 Skills（{skillMainTools.length}）</span>
              </div>
            )}
            <ul className="live-trace-list">
              {skillMainTools.map((tool) => (
                <ToolCallTraceItem key={tool.id} node={tool} />
              ))}
            </ul>
          </div>
        )}

        {nonSkillMainTools.length > 0 && (
          <div className="tools-group">
            {(hasSubagents || skillMainTools.length > 0) && (
              <div className="tools-group-heading">
                <Wrench size={11} strokeWidth={1.75} aria-hidden="true" />
                <span>主 Agent 工具（{nonSkillMainTools.length}）</span>
              </div>
            )}
            <ul className="live-trace-list">
              {nonSkillMainTools.map((tool) => (
                <ToolCallTraceItem key={tool.id} node={tool} />
              ))}
            </ul>
          </div>
        )}

        {!loading && (!hierarchy || (!hasSubagents && !hasMainTools)) && fallback.length > 0 && (
          <ul className="live-trace-list">
            {fallback.map((entry, index) => (
              <li key={`fallback-${index}`} className="live-trace-row">
                <code>{entry.detail}</code>
              </li>
            ))}
          </ul>
        )}
      </div>
    </details>
  );
}
