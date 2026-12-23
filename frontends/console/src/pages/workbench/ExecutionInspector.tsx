import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  PanelRightClose,
  PanelRightOpen,
  MessageSquare,
  Activity,
  ArrowLeft,
  BookOpen,
  FileText,
  Maximize2,
  Minimize2,
  X,
} from "lucide-react";
import {
  computeDecodeDurationMs,
  type ApiClient,
  type ExecutionNodeView,
  type ExecutionView,
  type RunView,
} from "@agent-platform/api-contracts";
import { Button } from "../../components/ui/Button.js";
import { Alert, Badge, EmptyState, LoadError, Skeleton } from "../../components/ui/Feedback.js";
import { useResource } from "../../hooks/useResource.js";
import {
  time,
  dateTime,
  formatDuration,
  formatPercent,
  formatTokens,
  number,
} from "../../lib/format.js";
import { useCompact } from "../../hooks/useCompact.js";
import {
  agentDisplayName,
  buildRunHierarchy,
  groupToolChain,
  type SubagentGroup,
  type ToolChainEntry,
} from "./execution-tree.js";
import {
  classifyToolPayloadMode,
  estimatePayloadTokens,
  extractSkillNamesFromRequest,
  extractToolArgs,
  formatTokenDelta,
  parseSkillsReadNode,
  summarizeToolRequest,
} from "./ToolCallTraceItem.js";

const kinds = {
  agent: {
    label: "Agent",
    icon: "M12 2a2 2 0 0 1 2 2v2h4a3 3 0 0 1 3 3v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V9a3 3 0 0 1 3-3h4V4a2 2 0 0 1 2-2ZM6 8a1 1 0 0 0-1 1v9h14V9a1 1 0 0 0-1-1H6Zm2.5 3a1.5 1.5 0 1 1 0 3 1.5 1.5 0 0 1 0-3Zm7 0a1.5 1.5 0 1 1 0 3 1.5 1.5 0 0 1 0-3Z",
  },
  llm: {
    label: "LLM",
    icon: "M20 4H4a2 2 0 0 0-2 2v15l4-4h14a2 2 0 0 0 2-2V6a2 2 0 0 0-2-2Zm0 11H5l-1 1V6h16v9ZM7 8h10v2H7zm0 3h7v2H7z",
  },
  tool: {
    label: "工具",
    icon: "M22 18.6 13.1 9.7a6 6 0 0 0-7.8-7.8l3.8 3.8-3.4 3.4-3.8-3.8a6 6 0 0 0 7.8 7.8l8.9 8.9a1 1 0 0 0 1.4 0l2-2a1 1 0 0 0 0-1.4Z",
  },
  dispatch: {
    label: "派发",
    icon: "M15 5v2h2.6l-4.1 4.1 1.4 1.4L19 8.4V11h2V5h-6ZM5 5v2h2.6l3.4 3.4V20h2V9.6L8.4 5H5Z",
  },
};

function TraceIcon({ path }: { path: string }) {
  return (
    <svg
      className="trace-icon"
      viewBox="0 0 24 24"
      width="16"
      height="16"
      fill="currentColor"
      aria-hidden="true"
    >
      <path d={path} />
    </svg>
  );
}

const STATE_BADGE = {
  pending: { label: "排队中", tone: "neutral" as const },
  running: { label: "进行中", tone: "accent" as const },
  done: { label: "已完成", tone: "success" as const },
  failed: { label: "失败", tone: "danger" as const },
};

function computeNodeTokPerSec(node: ExecutionNodeView): number | null {
  if (node.kind !== "llm" || !node.usage || node.usage.output <= 0) return null;
  if (typeof node.durationMs !== "number" || node.durationMs <= 0) return null;
  const hasThinking = Boolean(
    node.output &&
    typeof node.output === "object" &&
    typeof (node.output as { thinking?: unknown }).thinking === "string" &&
    (node.output as { thinking: string }).thinking.length > 0,
  );
  const decodeMs = computeDecodeDurationMs(
    node.durationMs,
    typeof node.ttftMs === "number" ? node.ttftMs : null,
    node.usage.output,
    {
      hasThinking,
      ...(node.ttftIncludesThinking !== undefined
        ? { ttftIncludesThinking: node.ttftIncludesThinking }
        : {}),
    },
  );
  if (decodeMs <= 0) return null;
  return Number((node.usage.output / (decodeMs / 1000)).toFixed(1));
}

function formatBytes(value: unknown): string {
  if (value === undefined) return "";
  try {
    const bytes = new TextEncoder().encode(
      typeof value === "string" ? value : JSON.stringify(value),
    ).length;
    if (bytes < 1024) return `${bytes} B`;
    return `${(bytes / 1024).toFixed(1)} KB`;
  } catch {
    return "";
  }
}

function formatJsonBlock(value: unknown): string {
  if (value === undefined) return "";
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value, null, 2) ?? "";
  } catch {
    return String(value);
  }
}

function recordedThinking(node: ExecutionNodeView): string | undefined {
  const output =
    node.kind === "llm" ? (node.output as { thinking?: unknown } | undefined) : undefined;
  return typeof output?.thinking === "string" && output.thinking ? output.thinking : undefined;
}

function thinkingWasTruncated(node: ExecutionNodeView): boolean {
  const output = node.output as { thinkingTruncated?: boolean } | undefined;
  return output?.thinkingTruncated === true;
}

function cacheRate(cachedInput: number | undefined, reportedInput: number): string {
  return cachedInput !== undefined && reportedInput > 0
    ? formatPercent(cachedInput / reportedInput)
    : "未记录";
}

function UsagePair({ input, output }: { input: string; output: string }) {
  return (
    <span className="trace-usage-pair">
      <span>
        <b className="trace-in">in</b> {input}
      </span>
      <span>
        <b className="trace-out">out</b> {output}
      </span>
    </span>
  );
}

function StepUsage({ node }: { node: ExecutionNodeView }) {
  if (node.kind === "agent") return null;
  if (node.kind !== "llm") {
    return (
      <span className="cli-step-meta numeric" title="工具入参与原始返回的载荷大小">
        <UsagePair
          input={formatBytes(extractToolArgs(node.request)) || "未记录"}
          output={formatBytes(node.output) || "未记录"}
        />
      </span>
    );
  }
  if (!node.usage) return <span className="cli-step-meta">用量未记录</span>;
  const mark = node.usage.estimated || node.simulated ? "≈" : "";
  return (
    <span className="cli-step-meta numeric">
      <UsagePair
        input={`${mark}${formatTokens(node.usage.input)}`}
        output={`${mark}${formatTokens(node.usage.output)} token`}
      />
      <span>Cache hit {cacheRate(node.usage.cachedInput, node.usage.input)}</span>
    </span>
  );
}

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
  const skillNames = isSkill ? extractSkillNamesFromRequest(node.request) : [];
  const label = isSkill ? "Read skills" : node.name;
  const dispatchArgs =
    node.kind === "dispatch" &&
    node.request &&
    typeof node.request === "object"
      ? (extractToolArgs(node.request) as Record<string, unknown>)
      : null;
  const dispatchSummary = dispatchArgs
    ? [dispatchArgs.template, dispatchArgs.plan, dispatchArgs.depth]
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

interface ChainSelection {
  selectedId: string;
  onSelect(id: string): void;
  branches: ReadonlyMap<string, SubagentGroup[]>;
}

function ModelRound({ node, selection }: { node: ExecutionNodeView; selection: ChainSelection }) {
  const thinking = recordedThinking(node);
  const status = node.state === "failed" ? "请求失败" : node.state === "running" ? "请求中" : "";
  const metadata = (
    <>
      {status && (
        <span className={node.state === "failed" ? "cli-err-tag" : undefined}>{status}</span>
      )}
      <StepUsage node={node} />
    </>
  );
  return (
    <div className="cli-model-round">
      {thinking ? (
        <details className="cli-thinking">
          <summary className="cli-round-meta">
            <span>Thinking</span>
            {metadata}
          </summary>
          <pre>{thinking}</pre>
          {thinkingWasTruncated(node) && <p className="caption">思考记录已截断</p>}
        </details>
      ) : (
        <div className="cli-round-meta">{metadata}</div>
      )}
      <button
        className="cli-request-details"
        type="button"
        aria-label="查看模型请求详情"
        aria-pressed={selection.selectedId === node.id}
        onClick={() => selection.onSelect(node.id)}
      >
        详情
      </button>
    </div>
  );
}

type UserPrompt = NonNullable<ExecutionView["prompts"]>[number];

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

function CliToolChain({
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

function SubagentSection({ sub, selection }: { sub: SubagentGroup; selection: ChainSelection }) {
  const status = STATE_BADGE[sub.state].label;
  const chain = useMemo(() => groupToolChain(sub.steps), [sub.steps]);
  const mark = sub.usageEstimated ? "≈" : "";

  return (
    <details open className="cli-subagent" aria-label={`子 Agent · ${sub.label}`}>
      <summary title={sub.task || undefined}>
        <TraceIcon path="m7.4 8.6 4.6 4.6 4.6-4.6L18 10l-6 6-6-6z" />
        <span className="cli-step">
          <span className="cli-tool-call">
            <span className="cli-subagent-label">Subagent</span>
            <strong className="cli-tool-name">{sub.label}</strong>
            <span className={sub.state === "failed" ? "cli-err-tag" : "caption"}>{status}</span>
          </span>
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

function NodeDetailPane({
  node,
  run,
  parent,
  previousRequest,
}: {
  node: ExecutionNodeView;
  run: RunView | undefined;
  parent: ExecutionNodeView | undefined;
  previousRequest: ExecutionNodeView | undefined;
}) {
  const isTool = node.kind === "tool" || node.kind === "dispatch";
  const isModel = node.kind === "llm";
  const entersContext = parent?.kind === "llm";
  const thinking = recordedThinking(node);
  const modelResponse =
    isModel && node.output && typeof node.output === "object"
      ? (node.output as { text?: string; toolCalls?: unknown[] })
      : undefined;
  const estimated = Boolean(node.usage?.estimated || node.simulated);
  const inputDelta =
    node.usage && previousRequest?.usage ? node.usage.input - previousRequest.usage.input : null;
  const hasSeparateModelOut = isTool && node.modelOutput !== undefined;
  const parsedSkills = isTool ? parseSkillsReadNode(node) : null;
  const delivery = isTool && !node.error ? classifyToolPayloadMode(node) : null;
  const argsValue = isTool ? extractToolArgs(node.request) : node.request;
  const argsJson = formatJsonBlock(argsValue);
  const modelOutPayload = hasSeparateModelOut ? node.modelOutput : node.output;
  const llmTokens = isTool ? estimatePayloadTokens(modelOutPayload) : 0;
  const rawTokens =
    hasSeparateModelOut && node.output !== undefined ? estimatePayloadTokens(node.output) : 0;
  const savedPct =
    rawTokens > 0 && llmTokens < rawTokens
      ? Math.round(((rawTokens - llmTokens) / rawTokens) * 100)
      : null;

  const defaultTab = isTool ? "llm" : "overview";
  const [detailTab, setDetailTab] = useState(defaultTab);

  const tokPerSec = computeNodeTokPerSec(node);

  return (
    <div className="inspector-detail-pane">
      <div className="inspector-detail-head">
        <div className="inspector-detail-title">
          <h3 className="word-wrap">
            {node.kind === "llm"
              ? `${node.remoteModelId ?? node.name} (${node.purpose ?? "llm"})`
              : node.name}
          </h3>
          <div className="inspector-detail-badges numeric">
            <Badge
              tone={
                node.state === "failed" ? "danger" : node.state === "running" ? "accent" : "success"
              }
            >
              {node.state === "failed" ? "失败" : node.state === "running" ? "执行中" : "完成"}
            </Badge>
            {node.durationMs != null && (
              <span className="caption">{formatDuration(node.durationMs)}</span>
            )}
            {isTool && hasSeparateModelOut && <span className="caption">{delivery?.badge}</span>}
          </div>
        </div>

        {isTool && (
          <dl className="inspector-metrics inspector-step-usage">
            <div>
              <dt>实际入参</dt>
              <dd>{formatBytes(argsValue) || "未记录"}</dd>
            </div>
            <div>
              <dt>原始返回</dt>
              <dd>{formatBytes(node.output) || "未记录"}</dd>
            </div>
            <div>
              <dt>加入模型上下文</dt>
              <dd>
                {!entersContext
                  ? "由上级调用处理"
                  : modelOutPayload === undefined
                    ? "未记录"
                    : `${formatBytes(modelOutPayload)} · 约 ${number(llmTokens)} tok`}
              </dd>
            </div>
          </dl>
        )}
        {isModel && (
          <dl className="inspector-metrics inspector-step-usage">
            <div>
              <dt>
                <span className="trace-in">in</span> token
                {node.usage ? (estimated ? "（估算）" : "（实报）") : ""}
              </dt>
              <dd>{node.usage ? number(node.usage.input) : "未记录"}</dd>
            </div>
            <div>
              <dt>
                <span className="trace-out">out</span> token
                {node.usage ? (estimated ? "（估算）" : "（实报）") : ""}
              </dt>
              <dd>{node.usage ? number(node.usage.output) : "未记录"}</dd>
            </div>
            <div>
              <dt>Cache hit</dt>
              <dd>{cacheRate(node.usage?.cachedInput, node.usage?.input ?? 0)}</dd>
            </div>
            {inputDelta !== null && (
              <div>
                <dt>in 较同模型上次</dt>
                <dd>
                  {estimated || previousRequest?.usage?.estimated || previousRequest?.simulated
                    ? "约 "
                    : ""}
                  {inputDelta > 0 ? "+" : ""}
                  {number(inputDelta)} tok
                </dd>
              </div>
            )}
          </dl>
        )}
        <div className="inspector-detail-tabs" role="tablist" aria-label="步骤详情">
          {isTool ? (
            <>
              <button
                type="button"
                role="tab"
                aria-selected={detailTab === "llm"}
                className={detailTab === "llm" ? "is-active" : ""}
                onClick={() => setDetailTab("llm")}
              >
                {entersContext ? "上下文内容" : "输出结果"}
              </button>
              {hasSeparateModelOut && (
                <button
                  type="button"
                  role="tab"
                  aria-selected={detailTab === "raw"}
                  className={detailTab === "raw" ? "is-active" : ""}
                  onClick={() => setDetailTab("raw")}
                >
                  原始返回
                </button>
              )}
              {argsValue !== undefined && (
                <button
                  type="button"
                  role="tab"
                  aria-selected={detailTab === "args"}
                  className={detailTab === "args" ? "is-active" : ""}
                  onClick={() => setDetailTab("args")}
                >
                  入参
                </button>
              )}
            </>
          ) : (
            <>
              <button
                type="button"
                role="tab"
                aria-selected={detailTab === "overview"}
                className={detailTab === "overview" ? "is-active" : ""}
                onClick={() => setDetailTab("overview")}
              >
                概览
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={detailTab === "request"}
                className={detailTab === "request" ? "is-active" : ""}
                onClick={() => setDetailTab("request")}
              >
                请求
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={detailTab === "response"}
                className={detailTab === "response" ? "is-active" : ""}
                onClick={() => setDetailTab("response")}
              >
                响应
              </button>
              {isModel && (
                <button
                  type="button"
                  role="tab"
                  aria-selected={detailTab === "thinking"}
                  className={detailTab === "thinking" ? "is-active" : ""}
                  onClick={() => setDetailTab("thinking")}
                >
                  思考
                </button>
              )}
            </>
          )}
        </div>
      </div>

      <div className="inspector-detail-body">
        {node.error && (
          <Alert tone="danger" title="节点失败">
            {node.error}
          </Alert>
        )}

        {isTool && detailTab === "llm" && (
          <div className="compact-stack">
            {parsedSkills ? (
              <div className="compact-stack">
                {parsedSkills.alreadyLoaded.length > 0 && (
                  <Alert tone="neutral" title="本轮已自动去重跳过">
                    {parsedSkills.alreadyLoaded.join("、")}
                  </Alert>
                )}
                {parsedSkills.skills.map((skill) => (
                  <div key={skill.name} className="skill-read-card">
                    <div className="skill-read-card-head">
                      <span className="skill-read-card-title">
                        <BookOpen size={12} strokeWidth={1.75} aria-hidden="true" />
                        <strong>{skill.title ?? skill.name}</strong>
                        <code>{skill.name}</code>
                      </span>
                      <span className="tok-pill tok-pill--low numeric">
                        {formatTokenDelta(estimatePayloadTokens(skill.content))}
                      </span>
                    </div>
                    {skill.content && <pre className="skill-read-content">{skill.content}</pre>}
                  </div>
                ))}
                {parsedSkills.references.map((ref) => (
                  <div key={`${ref.skill}/${ref.reference}`} className="skill-read-card">
                    <div className="skill-read-card-head">
                      <span className="skill-read-card-title">
                        <FileText size={12} strokeWidth={1.75} aria-hidden="true" />
                        <strong>{ref.reference}</strong>
                        <code>
                          {ref.skill}/{ref.reference}
                        </code>
                      </span>
                      <span className="tok-pill tok-pill--low numeric">
                        {formatTokenDelta(estimatePayloadTokens(ref.content))}
                      </span>
                    </div>
                    {ref.content && <pre className="skill-read-content">{ref.content}</pre>}
                  </div>
                ))}
                {parsedSkills.missing.length > 0 && (
                  <p className="caption skill-read-missing">
                    未找到或不在作用域：{parsedSkills.missing.join("、")}
                  </p>
                )}
              </div>
            ) : (
              <>
                <p className="caption">
                  {entersContext
                    ? "此消息的工具结果；上方 token 为估算。"
                    : "内部工具结果，由上级调用加工或转发。"}
                </p>
                <pre className="inspector-json" tabIndex={0}>
                  {formatJsonBlock(modelOutPayload) ||
                    (node.state === "running" ? "工具执行中…" : "无输出内容")}
                </pre>
              </>
            )}
          </div>
        )}

        {isTool && detailTab === "raw" && hasSeparateModelOut && (
          <div className="compact-stack">
            <p className="caption">
              工具处理前的完整返回（约 {number(rawTokens)} tok
              {savedPct !== null && entersContext ? `，上下文版本少约 ${savedPct}%` : ""}）
            </p>
            <pre className="inspector-json" tabIndex={0}>
              {formatJsonBlock(node.output)}
            </pre>
          </div>
        )}

        {isTool && detailTab === "args" && (
          <div className="compact-stack">
            <p className="caption">工具调用入参 JSON</p>
            <pre className="inspector-json" tabIndex={0}>
              {argsJson || "未记录"}
            </pre>
          </div>
        )}

        {!isTool && detailTab === "overview" && (
          <div className="compact-stack">
            <dl className="inspector-metrics">
              <div>
                <dt>首 token (TTFT)</dt>
                <dd className="numeric">
                  {node.kind === "llm" ? formatDuration(node.ttftMs) : "—"}
                </dd>
              </div>
              <div>
                <dt>生成速率</dt>
                <dd className="numeric">{tokPerSec !== null ? `${tokPerSec} token/s` : "—"}</dd>
              </div>
              <div>
                <dt>节点耗时</dt>
                <dd className="numeric">{formatDuration(node.durationMs)}</dd>
              </div>
              <div>
                <dt>入站排队</dt>
                <dd className="numeric">{formatDuration(run?.queueWaitMs)}</dd>
              </div>
              {node.kind === "llm" && (
                <>
                  <div>
                    <dt>缓存读取</dt>
                    <dd className="numeric">
                      {node.usage?.cachedInput != null ? number(node.usage.cachedInput) : "未记录"}
                    </dd>
                  </div>
                  {node.usage?.costUsd != null && (
                    <div>
                      <dt>上报费用 (USD)</dt>
                      <dd className="numeric">
                        {node.usage.costUsd.toLocaleString("en-US", { maximumFractionDigits: 10 })}
                      </dd>
                    </div>
                  )}
                  {node.usage?.cacheWrite != null && (
                    <div>
                      <dt>缓存写入</dt>
                      <dd className="numeric">{number(node.usage.cacheWrite)}</dd>
                    </div>
                  )}
                </>
              )}
            </dl>
            <dl className="inspector-facts">
              <div>
                <dt>Agent</dt>
                <dd>
                  {agentDisplayName(node.agentId)}{" "}
                  {agentDisplayName(node.agentId) !== node.agentId && <code>{node.agentId}</code>}
                </dd>
              </div>
              <div>
                <dt>供应商</dt>
                <dd>{run?.providerName ?? node.providerId ?? "未记录"}</dd>
              </div>
              {node.usage?.upstreamProvider && (
                <div>
                  <dt>上游服务商</dt>
                  <dd>{node.usage.upstreamProvider}</dd>
                </div>
              )}
              <div>
                <dt>用途</dt>
                <dd>{node.purpose ?? kinds[node.kind].label}</dd>
              </div>
              <div>
                <dt>时间</dt>
                <dd className="numeric">{dateTime(node.startedAt)}</dd>
              </div>
            </dl>
            {node.simulated && (
              <Alert title="此节点使用 Mock 模型">
                调用和工具执行真实发生，模型回复为脚本化结果，token 用量为估算。
              </Alert>
            )}
            {typeof node.output === "string" && node.output.trim() && (
              <div className="compact-stack">
                <p className="caption">
                  输出正文（约 {formatTokenDelta(estimatePayloadTokens(node.output))}）
                </p>
                <pre className="inspector-json" tabIndex={0}>
                  {node.output}
                </pre>
              </div>
            )}
          </div>
        )}

        {!isTool && detailTab === "request" && (
          <div className="compact-stack">
            <p className="caption">
              {isModel
                ? "实际传入模型适配器的标准化请求，不含认证信息。"
                : "实际记录的派单与执行配置。"}
            </p>
            <pre className="inspector-json" tabIndex={0}>
              {formatJsonBlock(node.request) || "未记录"}
            </pre>
          </div>
        )}

        {!isTool && detailTab === "response" && (
          <div className="compact-stack">
            <p className="caption">{isModel ? "供应商返回的正文和工具调用" : "节点实际响应"}</p>
            <pre className="inspector-json" tabIndex={0}>
              {isModel && modelResponse
                ? formatJsonBlock({ text: modelResponse.text, toolCalls: modelResponse.toolCalls })
                : formatJsonBlock(node.output) || "未记录"}
            </pre>
          </div>
        )}
        {isModel && detailTab === "thinking" && (
          <div className="compact-stack">
            <p className="caption">
              {thinking
                ? `供应商返回的思考文本${thinkingWasTruncated(node) ? "（已截断，最多记录 16,000 字符）" : ""}`
                : node.state === "running"
                  ? "尚未收到思考文本。"
                  : "本次请求没有记录到供应商返回的思考文本。"}
            </p>
            {thinking && (
              <pre className="inspector-json inspector-thinking" tabIndex={0}>
                {thinking}
              </pre>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

export function ExecutionInspector({
  api,
  runId,
  onClose,
  mode = "drawer",
  autoFollowing = false,
  wide = false,
  onToggleWide,
}: {
  api: ApiClient;
  runId: string;
  onClose?(): void;
  mode?: "drawer" | "panel";
  autoFollowing?: boolean;
  wide?: boolean;
  onToggleWide?(): void;
}) {
  const [view, setView] = useState<"chain" | "raw">("chain");
  const [selectedId, setSelectedId] = useState("");
  const [stepOpen, setStepOpen] = useState(false);
  const [collapsed, setCollapsed] = useState(() => {
    try {
      return localStorage.getItem("wb.detail") === "hidden";
    } catch {
      return false;
    }
  });
  function hideDetail(hidden: boolean) {
    setCollapsed(hidden);
    try {
      localStorage.setItem("wb.detail", hidden ? "hidden" : "open");
    } catch {
      /* session only */
    }
  }
  const stepTrigger = useRef<HTMLElement | null>(null);
  const stepBack = useRef<HTMLButtonElement>(null);
  const [settledRunId, setSettledRunId] = useState<string | null>(null);
  const compact = useCompact();
  const useModal = mode === "drawer" && compact;
  const dialog = useRef<HTMLDialogElement>(null);

  useEffect(() => {
    setSelectedId("");
    setStepOpen(false);
    setSettledRunId(null);
  }, [runId]);

  useEffect(() => {
    const element = dialog.current;
    if (useModal && element && !element.open) element.showModal();
    return () => {
      if (element?.open) element.close();
    };
  }, [useModal]);

  const pollInterval = settledRunId === runId ? undefined : 750;
  const resource = useResource(
    useCallback(async () => {
      const [execution, run] = await Promise.all([api.execution(runId), api.run(runId)]);
      return { execution, run };
    }, [api, runId]),
    pollInterval,
    { scope: api, key: `inspector:${runId}` },
  );

  const run = resource.data?.run;
  const nodes = resource.data?.execution.nodes ?? [];

  useEffect(() => {
    if (!run || run.id !== runId) return;
    if (run.state === "done" || run.state === "failed") {
      setSettledRunId(runId);
    }
  }, [run, runId]);

  const hierarchy = useMemo(() => (nodes.length ? buildRunHierarchy(nodes) : null), [nodes]);
  const nodesById = useMemo(() => new Map(nodes.map((node) => [node.id, node])), [nodes]);
  const branches = useMemo(() => {
    const result = new Map<string, SubagentGroup[]>();
    const stepIds = new Set(hierarchy?.mainSteps.map((node) => node.id));
    for (const sub of hierarchy?.subagents ?? []) {
      for (const step of sub.steps) stepIds.add(step.id);
    }
    for (const sub of hierarchy?.subagents ?? []) {
      if (sub.node.kind === "dispatch" && sub.steps.length === 0) continue;
      let parentId = sub.node.kind === "dispatch" ? sub.id : (sub.node.parentId ?? "");
      while (parentId && !stepIds.has(parentId)) {
        parentId = nodesById.get(parentId)?.parentId ?? "";
      }
      const siblings = result.get(parentId) ?? [];
      siblings.push(sub);
      result.set(parentId, siblings);
    }
    return result;
  }, [hierarchy, nodesById]);
  const mainToolChain = useMemo(
    () => (hierarchy ? groupToolChain(hierarchy.mainSteps) : []),
    [hierarchy],
  );

  const defaultSelected = useMemo(() => {
    return (hierarchy?.mainSteps ?? []).findLast((node) => node.kind === "llm") ?? nodes[0];
  }, [nodes, hierarchy]);

  const selectedNode = nodes.find((n) => n.id === selectedId) ?? defaultSelected;
  const selectedParent = nodesById.get(selectedNode?.parentId ?? "");
  const selectStep = (id: string) => {
    stepTrigger.current =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    hideDetail(false);
    setSelectedId(id);
    setStepOpen(true);
    requestAnimationFrame(() => stepBack.current?.focus());
  };
  const selection: ChainSelection = {
    selectedId: selectedNode?.id ?? "",
    onSelect: selectStep,
    branches,
  };
  const previousRequest =
    selectedNode?.kind === "llm"
      ? nodes
          .slice(0, nodes.indexOf(selectedNode))
          .findLast(
            (node) =>
              node.kind === "llm" &&
              node.parentId === selectedNode.parentId &&
              node.modelId === selectedNode.modelId &&
              node.providerId === selectedNode.providerId &&
              node.remoteModelId === selectedNode.remoteModelId,
          )
      : undefined;
  const roots = useMemo(
    () => (view === "raw" ? nodes.filter((node) => node.parentId === null) : []),
    [view, nodes],
  );
  const runStateBadge = run ? STATE_BADGE[run.state] : null;
  const stats = hierarchy?.stats;
  const usageSummary = stats && (
    <div className="inspector-usage-summary numeric">
      <span>本次用量</span>
      {nodes.some((node) => node.kind === "llm" && node.usage) ? (
        <UsagePair
          input={`${stats.estimated ? "≈" : ""}${formatTokens(stats.inputTokens)}`}
          output={`${stats.estimated ? "≈" : ""}${formatTokens(stats.outputTokens)} token`}
        />
      ) : (
        <span>未记录</span>
      )}
      <span>
        Cache hit {stats.cacheHitRate === null ? "未记录" : formatPercent(stats.cacheHitRate)}
      </span>
      {stats.tokensPerSec !== null && (
        <span title="模型输出 token 除以各次请求的生成耗时之和">
          {number(stats.tokensPerSec)} token/s
        </span>
      )}
    </div>
  );

  const content = (
    <>
      <div className="inspector-heading">
        <div className="inspector-heading-title">
          <h2>{mode === "panel" ? "执行详情" : "执行链路"}</h2>
          {runStateBadge && <Badge tone={runStateBadge.tone}>{runStateBadge.label}</Badge>}
        </div>
        <div className="inspector-head-actions">
          {nodes.length > 0 && (
            <div className="inspector-view-switch" role="group" aria-label="详情视图">
              <button
                type="button"
                aria-pressed={view === "chain"}
                className={view === "chain" ? "is-active" : ""}
                onClick={() => {
                  setView("chain");
                  setStepOpen(false);
                }}
              >
                链路
              </button>
              <button
                type="button"
                aria-pressed={view === "raw"}
                className={view === "raw" ? "is-active" : ""}
                onClick={() => {
                  setView("raw");
                  setStepOpen(false);
                }}
              >
                原始树
              </button>
            </div>
          )}
          {nodes.length > 0 && !useModal && (
            <Button
              className="inspector-detail-toggle"
              variant="ghost"
              iconOnly
              title={collapsed ? "显示节点详情" : "隐藏节点详情"}
              aria-expanded={!collapsed}
              aria-label={collapsed ? "显示节点详情" : "隐藏节点详情"}
              onClick={() => {
                setStepOpen(false);
                hideDetail(!collapsed);
              }}
            >
              {collapsed ? <PanelRightOpen size={16} /> : <PanelRightClose size={16} />}
            </Button>
          )}
          {nodes.length > 0 && !useModal && (
            <Button
              className="inspector-narrow-toggle"
              variant="ghost"
              iconOnly
              title={stepOpen ? "隐藏节点详情" : "显示节点详情"}
              aria-expanded={stepOpen}
              aria-label={stepOpen ? "隐藏节点详情" : "显示节点详情"}
              onClick={() => {
                hideDetail(false);
                setStepOpen(!stepOpen);
              }}
            >
              {stepOpen ? <PanelRightClose size={16} /> : <PanelRightOpen size={16} />}
            </Button>
          )}
          {onToggleWide && !useModal && (
            <Button
              variant="ghost"
              iconOnly
              aria-label={wide ? "还原右侧面板宽度" : "展宽右侧面板"}
              title={wide ? "还原宽度" : "展宽面板"}
              onClick={onToggleWide}
            >
              {wide ? (
                <Minimize2 size={16} strokeWidth={1.75} aria-hidden="true" />
              ) : (
                <Maximize2 size={16} strokeWidth={1.75} aria-hidden="true" />
              )}
            </Button>
          )}
          {onClose && (
            <Button variant="ghost" iconOnly aria-label="关闭执行链路面板" onClick={onClose}>
              <X size={18} strokeWidth={1.75} aria-hidden="true" />
            </Button>
          )}
        </div>
      </div>

      {resource.error && (
        <div className="inspector-banner">
          <LoadError message={resource.error} retry={resource.refresh} />
        </div>
      )}
      {run?.error && (
        <div className="inspector-banner">
          <Alert tone="danger" title="Run 未完整完成">
            {run.error}
          </Alert>
        </div>
      )}

      {!resource.data && resource.loading ? (
        <div className="inspector-scroll">
          <Skeleton rows={5} />
        </div>
      ) : !nodes.length ? (
        <div className="inspector-scroll">
          {run?.trace.length ? (
            <div className="compact-stack">
              <p className="caption">本次消息未触发模型调用（如静默跳过或无追踪节点）。</p>
              <ol className="inspector-stages">
                {run.trace.map((entry, index) => (
                  <li key={index}>
                    <span className="word-wrap">
                      {entry.stage} · {entry.detail}
                    </span>
                    <span className="numeric">
                      +
                      {formatDuration(
                        Math.max(
                          0,
                          new Date(entry.at).getTime() - new Date(run.createdAt).getTime(),
                        ),
                      )}
                    </span>
                  </li>
                ))}
              </ol>
            </div>
          ) : (
            <EmptyState
              icon={Activity}
              title="此回答没有细粒度追踪"
              description="旧记录不会伪造请求数据。新执行的模型请求、工具和派发会记录在这里。"
            />
          )}
        </div>
      ) : (
        <div
          className={`inspector-split${collapsed ? " inspector-split--collapsed" : ""}${stepOpen ? " inspector-split--step-open" : ""}`}
        >
          <div className="inspector-split-list">
            {view === "chain" && hierarchy ? (
              <div className="inspector-chain">
                <section className="inspector-section inspector-main-chain" aria-label="主 Agent">
                  {run?.trace
                    .filter((entry) => entry.stage === "persona.reference")
                    .map((entry) => (
                      <div className="caption word-wrap" key={entry.at}>
                        自动加载语感 · {entry.detail}
                      </div>
                    ))}
                  <CliToolChain
                    entries={mainToolChain}
                    selection={selection}
                    prompts={resource.data?.execution.prompts}
                  />
                  {branches.get("")?.map((sub) => (
                    <SubagentSection key={sub.id} sub={sub} selection={selection} />
                  ))}
                  {!mainToolChain.length && !branches.get("")?.length && (
                    <p className="caption cli-empty-note">尚无调用步骤</p>
                  )}
                  {run?.state === "done" && run.output?.trim() && (
                    <div className="cli-answer-preview">
                      <TraceIcon path={kinds.llm.icon} />
                      <p>
                        <strong>回复</strong> {run.output.trim().replace(/\s+/g, " ")}
                      </p>
                    </div>
                  )}
                  {usageSummary}
                </section>

                {run && run.trace.length > 0 && (
                  <details className="inspector-stages-collapse">
                    <summary className="caption">平台阶段轨迹（{run.trace.length} 步）</summary>
                    <ol className="inspector-stages">
                      {run.trace.map((entry, index) => (
                        <li key={index} title={entry.detail}>
                          <span className="word-wrap">
                            <strong>{entry.stage}</strong>
                            {entry.detail ? (
                              <span className="caption"> · {entry.detail.slice(0, 120)}</span>
                            ) : null}
                          </span>
                          <span className="numeric">
                            +
                            {formatDuration(
                              Math.max(
                                0,
                                new Date(entry.at).getTime() - new Date(run.createdAt).getTime(),
                              ),
                            )}
                          </span>
                        </li>
                      ))}
                    </ol>
                  </details>
                )}
              </div>
            ) : (
              <>
                <div
                  className="execution-tree execution-tree--full"
                  role="group"
                  aria-label="原始树"
                >
                  {roots.map((root) => (
                    <ExecutionBranch
                      key={root.id}
                      node={root}
                      nodes={nodes}
                      selected={selectedNode?.id ?? ""}
                      onSelect={selectStep}
                      depth={0}
                    />
                  ))}
                </div>
                {usageSummary}
              </>
            )}
          </div>

          <div className="inspector-split-detail">
            <button
              className="inspector-step-back"
              type="button"
              ref={stepBack}
              onClick={() => {
                setStepOpen(false);
                requestAnimationFrame(() => stepTrigger.current?.focus());
              }}
            >
              <ArrowLeft size={14} aria-hidden="true" />
              返回{view === "chain" ? "链路" : "原始树"}
            </button>
            {selectedNode ? (
              <NodeDetailPane
                key={selectedNode.id}
                node={selectedNode}
                run={run}
                parent={selectedParent}
                previousRequest={previousRequest}
              />
            ) : (
              <p className="caption">点击左侧任意工具或子 Agent 查看详情。</p>
            )}
          </div>
        </div>
      )}
    </>
  );

  if (mode === "panel") {
    return (
      <section
        className="surface execution-inspector execution-inspector--panel"
        aria-label="执行详情"
      >
        {content}
      </section>
    );
  }
  return useModal ? (
    <dialog
      ref={dialog}
      className="execution-inspector inspector-drawer"
      aria-label="所选回答的执行链路"
      onCancel={(event) => {
        event.preventDefault();
        onClose?.();
      }}
    >
      {content}
    </dialog>
  ) : (
    <aside className="surface execution-inspector" aria-label="所选回答的执行链路">
      {content}
    </aside>
  );
}

function ExecutionBranch({
  node,
  nodes,
  selected,
  onSelect,
  depth,
}: {
  node: ExecutionNodeView;
  nodes: ExecutionNodeView[];
  selected: string;
  onSelect(id: string): void;
  depth: number;
}) {
  const isSkillRead = node.kind === "tool" && node.name === "skills_read";
  const skillNames = isSkillRead ? extractSkillNamesFromRequest(node.request) : [];
  const label = isSkillRead
    ? skillNames.length
      ? `Read skills · ${skillNames.join(", ")}`
      : "Read skills"
    : node.name;
  return (
    <>
      <button
        className="execution-node"
        type="button"
        aria-pressed={selected === node.id}
        onClick={() => onSelect(node.id)}
        style={{
          paddingInlineStart: `calc(var(--space-2) + ${Math.min(depth, 5)} * var(--space-2))`,
        }}
      >
        {isSkillRead ? (
          <BookOpen size={16} aria-hidden="true" />
        ) : (
          <TraceIcon path={kinds[node.kind].icon} />
        )}
        <span className="cli-step">
          <span className="execution-node-name">{label}</span>
          <StepUsage node={node} />
        </span>
        <span className="caption numeric">
          {node.durationMs === undefined ? "进行中" : formatDuration(node.durationMs)}
        </span>
        {node.state === "failed" && <span className="execution-node-error">失败</span>}
      </button>
      {nodes
        .filter((child) => child.parentId === node.id)
        .map((child) => (
          <ExecutionBranch
            key={child.id}
            node={child}
            nodes={nodes}
            selected={selected}
            onSelect={onSelect}
            depth={depth + 1}
          />
        ))}
    </>
  );
}
