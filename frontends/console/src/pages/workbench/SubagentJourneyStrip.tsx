import { BookOpen, Wrench } from "lucide-react";
import { Badge } from "../../components/ui/Feedback.js";
import { formatDuration, formatTokens, number } from "../../lib/format.js";
import {
  agentDisplayName,
  type RunSkillReadSummary,
  type RunToolSummary,
  type SubagentGroup,
} from "./execution-tree.js";
import { STATE_BADGE, cacheRate, formatBudgetCompact } from "./trace-helpers.js";

/**
 * Compact multi-agent execution overview placed at the top of the execution chain:
 * - Scannable `Read skills` & `Tool use` pills (click to jump straight to that step)
 * - Chat Main ↔ Subagent dispatch lane switcher & cards showing tier/mode/budget/progress
 */
export function SubagentJourneyStrip({
  subagents,
  skillsRead = [],
  toolSummary = [],
  selectedId,
  activeLane = "all",
  onSelect,
  onSelectLane,
}: {
  subagents: readonly SubagentGroup[];
  skillsRead?: readonly RunSkillReadSummary[];
  toolSummary?: readonly RunToolSummary[];
  selectedId: string;
  activeLane?: string;
  onSelect(id: string): void;
  onSelectLane?(lane: string): void;
}) {
  if (!subagents.length && !skillsRead.length && !toolSummary.length) return null;

  const totalTools = toolSummary.reduce((sum, item) => sum + item.count, 0);
  const failedTools = toolSummary.reduce((sum, item) => sum + item.failed, 0);

  return (
    <section className="subagent-journey" aria-label="多 Agent 执行总览">
      {(skillsRead.length > 0 || toolSummary.length > 0) && (
        <div className="chain-overview-strip">
          {skillsRead.length > 0 && (
            <div className="chain-overview-row">
              <span className="chain-overview-label caption">
                <BookOpen size={12} strokeWidth={1.75} aria-hidden="true" />
                Skills ({skillsRead.length})
              </span>
              <div className="chain-overview-pills">
                {skillsRead.map((item) => (
                  <button
                    key={`${item.agentId}:${item.name}`}
                    type="button"
                    className={`chain-pill chain-pill--skill ${selectedId === item.nodeId ? "is-selected" : ""}`}
                    onClick={() => onSelect(item.nodeId)}
                    title={`${agentDisplayName(item.agentId)} 读取技能 ${item.name}`}
                  >
                    <span>{item.name}</span>
                    {item.agentId !== "chat.main" && (
                      <span className="chain-pill-sub">{agentDisplayName(item.agentId)}</span>
                    )}
                  </button>
                ))}
              </div>
            </div>
          )}

          {toolSummary.length > 0 && (
            <div className="chain-overview-row">
              <span className="chain-overview-label caption numeric">
                <Wrench size={12} strokeWidth={1.75} aria-hidden="true" />
                工具 ({totalTools}
                {failedTools > 0 ? ` · ${failedTools} 失败` : ""})
              </span>
              <div className="chain-overview-pills">
                {toolSummary.slice(0, 12).map((item) => (
                  <button
                    key={item.name}
                    type="button"
                    className={`chain-pill ${item.failed > 0 ? "chain-pill--danger" : ""} ${selectedId === item.lastNodeId ? "is-selected" : ""}`}
                    onClick={() => onSelect(item.lastNodeId)}
                    title={`${item.name}：调用 ${item.count} 次${item.failed > 0 ? `，失败 ${item.failed} 次` : ""}`}
                  >
                    <span>{item.name}</span>
                    <span className="chain-pill-count numeric">
                      ×{item.count}
                      {item.failed > 0 ? ` (!${item.failed})` : ""}
                    </span>
                  </button>
                ))}
                {toolSummary.length > 12 && (
                  <span className="caption">+{toolSummary.length - 12} 种</span>
                )}
              </div>
            </div>
          )}
        </div>
      )}

      {subagents.length > 0 && (
        <>
          <div className="subagent-journey-head">
            <span className="caption">
              Chat Main 派发 Subagent · {number(subagents.length)} 个子任务
            </span>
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
              const budgetText = formatBudgetCompact(sub.budget);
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
                      {sub.mode && <span className="chain-mini-tag">{sub.mode}</span>}
                      {budgetText && (
                        <span className="chain-mini-tag numeric" title="主 Agent 动态预算">
                          {budgetText}
                        </span>
                      )}
                    </span>
                    <Badge tone={badge.tone}>{badge.label}</Badge>
                  </div>
                  {sub.task && (
                    <p className="subagent-journey-task" title={sub.task}>
                      {sub.task}
                    </p>
                  )}
                  {(sub.skills.length > 0 || sub.toolGroups.length > 0) && (
                    <div className="subagent-journey-tags">
                      {sub.skills.map((s) => (
                        <span key={`sk-${s}`} className="chain-mini-tag chain-mini-tag--skill">
                          skill:{s}
                        </span>
                      ))}
                      {sub.toolGroups.map((g) => (
                        <span key={`tg-${g}`} className="chain-mini-tag">
                          {g}
                        </span>
                      ))}
                    </div>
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
                      {number(sub.llmCalls)} 决策 · {number(sub.tools.length)} 工具
                      {sub.failedTools > 0 ? ` (${sub.failedTools} 失败)` : ""}
                    </span>
                    {sub.durationMs != null && <span>{formatDuration(sub.durationMs)}</span>}
                    {sub.usageCalls > 0 && (
                      <span>
                        {mark}
                        {formatTokens(sub.inputTokens + sub.outputTokens)} tok
                      </span>
                    )}
                    {sub.cacheReportedInputTokens > 0 && (
                      <span>
                        Hit {cacheRate(sub.cachedInputTokens, sub.cacheReportedInputTokens)}
                      </span>
                    )}
                  </div>
                </button>
              );
            })}
          </div>
        </>
      )}
    </section>
  );
}
