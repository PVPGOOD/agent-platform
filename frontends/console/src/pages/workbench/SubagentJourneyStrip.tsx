import { Badge } from "../../components/ui/Feedback.js";
import { formatDuration, formatTokens, number } from "../../lib/format.js";
import type { SubagentGroup } from "./execution-tree.js";
import { STATE_BADGE, cacheRate } from "./trace-helpers.js";

/**
 * Compact scannable overview of every subagent lifecycle in the current Run:
 * lane switcher (`全部` / `主 Agent` / individual subagent cards) with
 * step progression bar and usage metrics.
 */
export function SubagentJourneyStrip({
  subagents,
  selectedId,
  activeLane = "all",
  onSelect,
  onSelectLane,
}: {
  subagents: readonly SubagentGroup[];
  selectedId: string;
  activeLane?: string;
  onSelect(id: string): void;
  onSelectLane?(lane: string): void;
}) {
  if (!subagents.length) return null;

  return (
    <section className="subagent-journey" aria-label="Subagent 历程总览">
      <div className="subagent-journey-head">
        <span className="caption">Subagent 历程 · {number(subagents.length)} 个子任务</span>
        {onSelectLane && (
          <div className="subagent-lane-tabs" role="tablist" aria-label="按 Agent 筛选链路">
            <button
              type="button"
              role="tab"
              aria-selected={activeLane === "all"}
              className={activeLane === "all" ? "is-active" : ""}
              onClick={() => onSelectLane("all")}
            >
              全部
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={activeLane === "main"}
              className={activeLane === "main" ? "is-active" : ""}
              onClick={() => onSelectLane("main")}
            >
              主 Agent
            </button>
          </div>
        )}
      </div>
      <div className="subagent-journey-grid">
        {subagents.map((sub, index) => {
          const badge = STATE_BADGE[sub.state];
          const totalDur = Math.max(
            1,
            sub.steps.reduce((acc, s) => acc + Math.max(0, s.durationMs ?? 0), 0),
          );
          const mark = sub.usageEstimated ? "≈" : "";
          const isSelected = activeLane === sub.id || selectedId === sub.id;
          return (
            <button
              key={sub.id}
              type="button"
              className={`subagent-journey-card ${isSelected ? "is-selected" : ""}`}
              aria-pressed={isSelected}
              onClick={() => {
                onSelect(sub.id);
                if (onSelectLane) {
                  onSelectLane(activeLane === sub.id ? "all" : sub.id);
                }
              }}
            >
              <div className="subagent-journey-top">
                <span className="subagent-journey-title">
                  <span className="caption numeric">#{index + 1}</span>
                  <strong>{sub.label}</strong>
                </span>
                <Badge tone={badge.tone}>{badge.label}</Badge>
              </div>
              {sub.task && (
                <p className="subagent-journey-task" title={sub.task}>
                  {sub.task}
                </p>
              )}
              {sub.steps.length > 0 && (
                <div className="subagent-journey-bar" aria-label="阶段耗时分布">
                  {sub.steps.map((step) => {
                    const width = Math.max(
                      4,
                      Math.round(((step.durationMs ?? 1) / totalDur) * 100),
                    );
                    const segClass =
                      step.state === "failed"
                        ? "is-failed"
                        : step.kind === "llm"
                          ? "is-llm"
                          : "is-tool";
                    return (
                      <span
                        key={step.id}
                        className={`subagent-journey-seg ${segClass}`}
                        style={{ flexGrow: width }}
                        title={`${step.name} · ${formatDuration(step.durationMs)}`}
                      />
                    );
                  })}
                </div>
              )}
              <div className="subagent-journey-meta caption numeric">
                <span>
                  {number(sub.llmCalls)} LLM · {number(sub.tools.length)} 工具
                </span>
                {sub.durationMs != null && <span>{formatDuration(sub.durationMs)}</span>}
                {sub.usageCalls > 0 && (
                  <span>
                    {mark}
                    {formatTokens(sub.inputTokens + sub.outputTokens)} tok
                  </span>
                )}
                {sub.cacheReportedInputTokens > 0 && (
                  <span>Hit {cacheRate(sub.cachedInputTokens, sub.cacheReportedInputTokens)}</span>
                )}
              </div>
            </button>
          );
        })}
      </div>
    </section>
  );
}
