import { useMemo, useState } from "react";
import { MessageSquare } from "lucide-react";
import type { ExecutionNodeView } from "@agent-platform/api-contracts";
import { Badge } from "../../components/ui/Feedback.js";
import { dateTime, formatDuration, time } from "../../lib/format.js";
import {
  extractSkillNamesFromRequest,
  extractToolArgs,
  summarizeToolRequest,
} from "./ToolCallTraceItem.js";
import { groupToolChain, type SubagentGroup, type ToolChainEntry } from "./execution-tree.js";
import {
  STATE_BADGE,
  StepUsage,
  TraceIcon,
  UsagePair,
  cacheRate,
  extractModelDecision,
  formatBudgetCompact,
  kinds,
  recordedThinking,
  thinkingWasTruncated,
  type ChainSelection,
  type UserPrompt,
} from "./trace-helpers.js";
import { formatTokens } from "../../lib/format.js";

function CliToolRow({
  node,
  selected,
  onSelect,
  childCount = 0,
}: {
  node: ExecutionNodeView;
  selected: boolean;
  onSelect(id: string): void;
  childCount?: number;
}) {
  const isSkill = node.name === "skills_read";
  const isSpawn = node.name === "subagent_spawn" || node.kind === "dispatch";
  const isControl = node.name === "subagent_control";
  const skillNames = isSkill ? extractSkillNamesFromRequest(node.request) : [];
  const label = isSkill
    ? "Read skills"
    : isSpawn
      ? "Spawn subagent"
      : isControl
        ? "Control subagent"
        : node.name;
  const rawArgs =
    node.request && typeof node.request === "object"
      ? (extractToolArgs(node.request) as Record<string, unknown>)
      : null;
  const dispatchSummary =
    isSpawn && rawArgs
      ? [
          typeof rawArgs.tier === "string" ? rawArgs.tier : "",
          typeof rawArgs.mode === "string" ? rawArgs.mode : "",
          rawArgs.budget && typeof rawArgs.budget === "object"
            ? formatBudgetCompact(rawArgs.budget as Record<string, unknown>)
            : "",
          typeof rawArgs.task === "string" ? rawArgs.task.slice(0, 64) : "",
        ]
          .filter(Boolean)
          .join(" · ")
      : isControl && rawArgs
        ? [rawArgs.action, rawArgs.workerId]
            .filter((v): v is string => typeof v === "string" && v.trim().length > 0)
            .join(" · ")
        : "";
  const argPreview = isSkill
    ? skillNames.join(", ")
    : dispatchSummary
      ? dispatchSummary
      : childCount > 0
        ? `${childCount} 次调用`
        : summarizeToolRequest(node.request);
  const state = STATE_BADGE[node.state].label;

  return (
    <button
      type="button"
      className="cli-tool-row cli-tool-row--inline"
      aria-pressed={selected}
      onClick={() => onSelect(node.id)}
      title={[label, argPreview].filter(Boolean).join(" · ")}
    >
      <TraceIcon path={kinds[node.kind].icon} />
      <span className="cli-step">
        <span className="cli-tool-call">
          <strong className="cli-tool-name">{label}</strong>
          {argPreview && <span className="cli-tool-arg">{argPreview}</span>}
        </span>
        <StepUsage node={node} />
      </span>
      {node.state === "failed" ? (
        <span className="cli-err-tag">失败</span>
      ) : (
        <span className="cli-dur numeric">
          {node.state === "running" ? state : formatDuration(node.durationMs)}
        </span>
      )}
    </button>
  );
}

function ModelRound({ node, selection }: { node: ExecutionNodeView; selection: ChainSelection }) {
  const thinking = recordedThinking(node);
  const decision = extractModelDecision(node);
  const status = node.state === "failed" ? "请求失败" : node.state === "running" ? "请求中" : "";
  const decisionHeader = (
    <span className="cli-decision-head">
      <Badge tone={decision.tone}>{decision.label}</Badge>
      {decision.detail ? (
        <span className="cli-tool-arg" title={decision.detail}>
          {decision.detail}
        </span>
      ) : (
        decision.toolNames.length > 0 && (
          <span className="cli-tool-arg" title={decision.toolNames.join(", ")}>
            {decision.toolNames.slice(0, 3).join(", ")}
            {decision.toolNames.length > 3 ? ` +${decision.toolNames.length - 3}` : ""}
          </span>
        )
      )}
      {status && (
        <span className={node.state === "failed" ? "cli-err-tag" : undefined}>{status}</span>
      )}
      <StepUsage node={node} />
    </span>
  );

  return (
    <div className="cli-model-round">
      {thinking ? (
        <details className="cli-thinking">
          <summary className="cli-round-meta">
            <span>Thinking</span>
            {decisionHeader}
          </summary>
          <pre>{thinking}</pre>
          {thinkingWasTruncated(node) && <p className="caption">思考记录已截断</p>}
        </details>
      ) : (
        <div className="cli-round-meta">{decisionHeader}</div>
      )}
      <button
        className="cli-request-details"
        type="button"
        aria-label="查看模型决策与请求详情"
        aria-pressed={selection.selectedId === node.id}
        onClick={() => selection.onSelect(node.id)}
      >
        详情
      </button>
    </div>
  );
}

function PromptEvent({ prompt }: { prompt: UserPrompt }) {
  const [expanded, setExpanded] = useState(false);
  const label = { initial: "用户提问", append: "追加消息", selection: "方向选择" }[prompt.kind];
  const long = prompt.text.length > 180 || prompt.text.split("\n").length > 5;
  return (
    <li className="cli-prompt">
      <div className="cli-prompt-meta">
        <MessageSquare size={14} strokeWidth={1.75} aria-hidden="true" />
        <strong>{label}</strong>
        <span>{prompt.sender}</span>
        <time className="numeric" dateTime={prompt.sentAt} title={dateTime(prompt.sentAt)}>
          {time(prompt.sentAt)}
        </time>
      </div>
      <p>
        {long && !expanded
          ? prompt.text.split("\n").slice(0, 5).join("\n").slice(0, 180) + "…"
          : prompt.text}
      </p>
      {long && (
        <button
          type="button"
          className="answer-inspect"
          aria-expanded={expanded}
          onClick={() => setExpanded(!expanded)}
        >
          {expanded ? "收起" : "展开全文"}
        </button>
      )}
    </li>
  );
}

export function SubagentSection({
  sub,
  selection,
}: {
  sub: SubagentGroup;
  selection: ChainSelection;
}) {
  const status = STATE_BADGE[sub.state].label;
  const chain = useMemo(() => groupToolChain(sub.steps), [sub.steps]);
  const mark = sub.usageEstimated ? "≈" : "";

  const budgetText = formatBudgetCompact(sub.budget);

  return (
    <details open className="cli-subagent" aria-label={`子 Agent · ${sub.label}`}>
      <summary title={sub.task || undefined}>
        <TraceIcon path="m7.4 8.6 4.6 4.6 4.6-4.6L18 10l-6 6-6-6z" />
        <span className="cli-step">
          <span className="cli-tool-call">
            <span className="cli-subagent-label">Subagent</span>
            <strong className="cli-tool-name">{sub.label}</strong>
            {sub.mode && <span className="chain-mini-tag">{sub.mode}</span>}
            {budgetText && <span className="chain-mini-tag numeric">{budgetText}</span>}
            <span className={sub.state === "failed" ? "cli-err-tag" : "caption"}>{status}</span>
          </span>
          {sub.task && <span className="cli-tool-arg">{sub.task}</span>}
          <span className="cli-step-meta numeric">
            {sub.usageCalls > 0 ? (
              <>
                <span title="子 Agent 此次执行各模型请求的累计用量">
                  累计{" "}
                  <UsagePair
                    input={`${mark}${formatTokens(sub.inputTokens)}`}
                    output={`${mark}${formatTokens(sub.outputTokens)} token`}
                  />
                </span>
                <span>
                  Cache hit {cacheRate(sub.cachedInputTokens, sub.cacheReportedInputTokens)}
                </span>
              </>
            ) : (
              "用量未记录"
            )}
          </span>
        </span>
        {sub.durationMs != null && (
          <span className="cli-dur numeric">{formatDuration(sub.durationMs)}</span>
        )}
      </summary>
      <div className="cli-subagent-body">
        {sub.node.kind === "agent" && (
          <div className="cli-agent-actions">
            <button
              type="button"
              className="cli-request-details"
              aria-pressed={selection.selectedId === sub.id}
              onClick={() => selection.onSelect(sub.id)}
            >
              任务详情
            </button>
          </div>
        )}
        {chain.length > 0 ? (
          <CliToolChain entries={chain} selection={selection} />
        ) : (
          <p className="caption cli-empty-note">
            {sub.state === "running" ? "等待子 Agent 执行…" : "没有记录到调用步骤"}
          </p>
        )}
        {sub.node.parentId && sub.state === "done" && (
          <div className="cli-agent-actions">
            <button
              type="button"
              className="cli-request-details"
              aria-pressed={selection.selectedId === sub.node.parentId}
              onClick={() => selection.onSelect(sub.node.parentId!)}
            >
              交接回主 Agent · 查看返回
            </button>
          </div>
        )}
      </div>
    </details>
  );
}

export function CliToolChain({
  prompts = [],
  entries,
  selection,
}: {
  prompts?: readonly UserPrompt[] | undefined;
  entries: readonly ToolChainEntry[];
  selection: ChainSelection;
}) {
  if (!entries.length && !prompts.length) return null;
  const timeline = prompts.length
    ? [...entries, ...prompts].sort((a, b) => {
        const at = (value: ToolChainEntry | UserPrompt) =>
          "node" in value
            ? Date.parse(value.node.startedAt)
            : value.kind === "initial"
              ? -Infinity
              : Date.parse(value.at);
        return at(a) - at(b);
      })
    : entries;
  return (
    <ol className="cli-chain">
      {timeline.map((entry) => {
        if (!("node" in entry)) return <PromptEvent key={entry.id} prompt={entry} />;
        const { node, children } = entry;
        const branches = selection.branches.get(node.id);
        const isModel = node.kind === "llm";
        return (
          <li
            key={node.id}
            className={isModel ? "cli-chain-group cli-chain-group--model" : "cli-chain-group"}
          >
            {isModel ? (
              <ModelRound node={node} selection={selection} />
            ) : (
              <CliToolRow
                node={node}
                selected={selection.selectedId === node.id}
                onSelect={selection.onSelect}
                childCount={children.length}
              />
            )}
            {children.length > 0 && (
              <div className="cli-chain-children">
                <CliToolChain entries={children} selection={selection} />
              </div>
            )}
            {branches?.map((sub) => (
              <SubagentSection key={sub.id} sub={sub} selection={selection} />
            ))}
            {node.kind === "dispatch" && node.state === "running" && (
              <p className="caption cli-dispatch-wait" role="status">
                等待子 Agent 返回
              </p>
            )}
          </li>
        );
      })}
    </ol>
  );
}
