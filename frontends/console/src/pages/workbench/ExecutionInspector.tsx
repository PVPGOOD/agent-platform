import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Activity,
  Archive,
  BookOpen,
  Bot,
  FileText,
  GitBranch,
  Layers,
  Maximize2,
  MessageSquare,
  Minimize2,
  Sparkles,
  Wrench,
  X,
} from "lucide-react";
import {
  computeDecodeDurationMs,
  type ApiClient,
  type ExecutionNodeView,
  type RunView,
} from "@agent-platform/api-contracts";
import { Button } from "../../components/ui/Button.js";
import { Alert, Badge, EmptyState, LoadError, Skeleton } from "../../components/ui/Feedback.js";
import { useResource } from "../../hooks/useResource.js";
import { dateTime, formatDuration, formatPercent, formatTokens, number } from "../../lib/format.js";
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
  tokenSeverity,
} from "./ToolCallTraceItem.js";

const kinds = {
  agent: { label: "Agent", icon: Bot },
  llm: { label: "LLM", icon: MessageSquare },
  tool: { label: "工具", icon: Wrench },
  dispatch: { label: "派发", icon: GitBranch },
};

const STATE_BADGE = {
  pending: { label: "排队中", tone: "neutral" as const },
  running: { label: "进行中", tone: "accent" as const },
  done: { label: "已完成", tone: "success" as const },
  failed: { label: "失败", tone: "danger" as const },
};

function finalCall(nodes: ExecutionNodeView[]): ExecutionNodeView | undefined {
  return (
    [...nodes].reverse().find((node) => node.kind === "llm" && node.purpose === "synth") ??
    nodes.find((node) => node.kind === "llm")
  );
}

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

function CliToolRow({
  node,
  selected,
  onSelect,
  childCount = 0,
  nested = false,
}: {
  node: ExecutionNodeView;
  selected: boolean;
  onSelect(id: string): void;
  childCount?: number;
  nested?: boolean;
}) {
  const isSkill = node.name === "skills_read";
  const skillNames = isSkill ? extractSkillNamesFromRequest(node.request) : [];
  const argPreview = isSkill
    ? skillNames.join(", ")
    : childCount > 0
      ? `${childCount} 次调用`
      : summarizeToolRequest(node.request);
  const hasSeparateModelOut = !node.error && node.modelOutput !== undefined;
  const delivery = !node.error && node.state === "done" ? classifyToolPayloadMode(node) : null;
  const llmTokens =
    !node.error && node.state === "done"
      ? estimatePayloadTokens(hasSeparateModelOut ? node.modelOutput : node.output)
      : 0;
  const rawTokens =
    hasSeparateModelOut && node.output !== undefined ? estimatePayloadTokens(node.output) : 0;
  const dotClass =
    node.state === "failed"
      ? "cli-dot--danger"
      : node.state === "running"
        ? "cli-dot--running"
        : "cli-dot--done";

  return (
    <button
      type="button"
      className={`cli-tool-row${nested ? " cli-tool-row--nested" : ""}${selected ? " is-selected" : ""}`}
      aria-pressed={selected}
      onClick={() => onSelect(node.id)}
      title={
        rawTokens > 0
          ? `${node.name}：原件约 ${formatTokens(rawTokens)} tok → LLM 实际读入 ${formatTokens(llmTokens)} tok`
          : `${node.name}${argPreview ? `(${argPreview})` : ""}`
      }
    >
      <span className={`cli-dot ${dotClass}`} aria-hidden="true" />
      <span className="cli-tool-call">
        <strong className="cli-tool-name">{isSkill ? "ReadSkill" : node.name}</strong>
        {argPreview && <span className="cli-tool-arg">({argPreview})</span>}
      </span>
      <span className="cli-tool-right numeric">
        {delivery && delivery.mode !== "inline" && (
          <span
            className={`cli-mode-badge cli-mode-badge--${delivery.mode}`}
            title={
              rawTokens > 0
                ? `原件 ~${formatTokens(rawTokens)} → LLM ~${formatTokens(llmTokens)} tok`
                : undefined
            }
          >
            {delivery.mode === "offloaded" ? delivery.artifactId || "落盘" : "refs"}
          </span>
        )}
        {llmTokens > 0 && (
          <span className={`tok-pill tok-pill--${tokenSeverity(llmTokens)}`}>
            {formatTokenDelta(llmTokens)}
          </span>
        )}
        {node.state === "failed" ? (
          <span className="cli-err-tag">失败</span>
        ) : (
          <span className="cli-dur">{formatDuration(node.durationMs)}</span>
        )}
      </span>
    </button>
  );
}

function CliToolChain({
  entries,
  selectedId,
  onSelect,
}: {
  entries: readonly ToolChainEntry[];
  selectedId: string;
  onSelect(id: string): void;
}) {
  if (!entries.length) return null;
  return (
    <div className="cli-chain">
      {entries.map(({ node, children }) => (
        <div key={node.id} className="cli-chain-group">
          <CliToolRow
            node={node}
            selected={selectedId === node.id}
            onSelect={onSelect}
            childCount={children.length}
          />
          {children.length > 0 && (
            <div className="cli-chain-children">
              {children.map((child) => (
                <CliToolRow
                  key={child.id}
                  node={child}
                  selected={selectedId === child.id}
                  onSelect={onSelect}
                  nested
                />
              ))}
            </div>
          )}
        </div>
      ))}
    </div>
  );
}

function SubagentSection({
  sub,
  index,
  selectedId,
  onSelect,
}: {
  sub: SubagentGroup;
  index: number;
  selectedId: string;
  onSelect(id: string): void;
}) {
  const badge = STATE_BADGE[sub.state];
  const cacheRate =
    sub.cacheReportedInputTokens > 0
      ? formatPercent(sub.cachedInputTokens / sub.cacheReportedInputTokens)
      : null;
  const chain = useMemo(() => groupToolChain(sub.tools), [sub.tools]);
  const isSelected = selectedId === sub.node.id;

  return (
    <section className="cli-subagent-card" aria-label={`子 Agent ${sub.label}`}>
      <button
        type="button"
        className={`cli-subagent-head${isSelected ? " is-selected" : ""}`}
        aria-pressed={isSelected}
        onClick={() => onSelect(sub.node.id)}
      >
        <div className="cli-subagent-title-row">
          <span
            className={`cli-dot ${
              sub.state === "failed"
                ? "cli-dot--danger"
                : sub.state === "running"
                  ? "cli-dot--running"
                  : "cli-dot--done"
            }`}
            aria-hidden="true"
          />
          <Layers size={12} strokeWidth={1.75} aria-hidden="true" />
          <strong>
            #{index + 1} {sub.label}
          </strong>
          <code>{sub.agentId}</code>
          <Badge tone={badge.tone}>{badge.label}</Badge>
          {sub.outputTokens > 0 && (
            <span className="tok-pill tok-pill--out numeric">
              出 {formatTokenDelta(sub.outputTokens)}
            </span>
          )}
        </div>
        <div className="cli-subagent-meta numeric">
          {sub.durationMs != null && <span>{formatDuration(sub.durationMs)}</span>}
          <span>{sub.llmCalls} 请求</span>
          <span>{sub.tools.length} 工具</span>
          {sub.inputTokens > 0 && <span>入 {formatTokens(sub.inputTokens)}</span>}
          {cacheRate && <span>缓存 {cacheRate}</span>}
        </div>
        {sub.task && <p className="cli-subagent-task">{sub.task}</p>}
      </button>
      {sub.error && <p className="subagent-card-error">{sub.error}</p>}
      {sub.recordIds.length > 0 && (
        <div className="subagent-card-records">
          <Archive size={11} strokeWidth={1.75} aria-hidden="true" />
          {sub.recordIds.slice(0, 4).map((rid) => (
            <code key={rid}>{rid}</code>
          ))}
          {sub.recordIds.length > 4 && <span className="caption">+{sub.recordIds.length - 4}</span>}
        </div>
      )}
      {chain.length > 0 ? (
        <CliToolChain entries={chain} selectedId={selectedId} onSelect={onSelect} />
      ) : (
        <p className="caption cli-empty-note">
          {sub.state === "running" ? "子 Agent 执行中，等待工具调用…" : "未调用外部工具"}
        </p>
      )}
    </section>
  );
}

function NodeDetailPane({ node, run }: { node: ExecutionNodeView; run: RunView | undefined }) {
  const isTool = node.kind === "tool";
  const hasSeparateModelOut = isTool && !node.error && node.modelOutput !== undefined;
  const parsedSkills = isTool ? parseSkillsReadNode(node) : null;
  const delivery = isTool && !node.error ? classifyToolPayloadMode(node) : null;
  const argsValue = isTool ? extractToolArgs(node.request) : node.request;
  const argsJson = formatJsonBlock(argsValue);
  const modelOutPayload = hasSeparateModelOut ? node.modelOutput : node.output;
  const llmTokens = isTool && !node.error ? estimatePayloadTokens(modelOutPayload) : 0;
  const rawTokens =
    hasSeparateModelOut && node.output !== undefined ? estimatePayloadTokens(node.output) : 0;
  const savedPct =
    rawTokens > 0 && llmTokens < rawTokens
      ? Math.round(((rawTokens - llmTokens) / rawTokens) * 100)
      : null;

  const defaultTab = isTool ? "llm" : "overview";
  const [detailTab, setDetailTab] = useState(defaultTab);
  useEffect(() => {
    setDetailTab(node.kind === "tool" ? "llm" : "overview");
  }, [node.id, node.kind]);

  const tokPerSec = computeNodeTokPerSec(node);
  const outTokens =
    node.kind === "llm"
      ? (node.usage?.output ?? 0)
      : node.kind === "agent" && typeof node.output === "string"
        ? estimatePayloadTokens(node.output)
        : 0;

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
            {isTool && llmTokens > 0 && (
              <span className={`tok-pill tok-pill--${tokenSeverity(llmTokens)}`}>
                LLM {formatTokenDelta(llmTokens)}
              </span>
            )}
            {isTool && rawTokens > 0 && (
              <span className="caption">
                原件 ~{formatTokens(rawTokens)} tok
                {savedPct !== null && savedPct > 0 ? `（省 ${savedPct}%）` : ""}
              </span>
            )}
            {!isTool && outTokens > 0 && (
              <span className="tok-pill tok-pill--out">出 {formatTokenDelta(outTokens)}</span>
            )}
          </div>
        </div>

        <div className="inspector-detail-tabs" role="tablist">
          {isTool ? (
            <>
              <button
                type="button"
                role="tab"
                aria-selected={detailTab === "llm"}
                className={detailTab === "llm" ? "is-active" : ""}
                onClick={() => setDetailTab("llm")}
              >
                {hasSeparateModelOut ? "LLM 读到的" : "输出结果"}
              </button>
              {hasSeparateModelOut && (
                <button
                  type="button"
                  role="tab"
                  aria-selected={detailTab === "raw"}
                  className={detailTab === "raw" ? "is-active" : ""}
                  onClick={() => setDetailTab("raw")}
                >
                  真实落盘原件
                </button>
              )}
              {argsJson && argsJson !== "{}" && (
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
            {argsJson && argsJson !== "{}" && (
              <details className="detail-inline-args" open={!parsedSkills}>
                <summary className="caption">入参 JSON</summary>
                <pre className="inspector-json inspector-json--compact">{argsJson}</pre>
              </details>
            )}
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
                  {hasSeparateModelOut
                    ? `LLM 实际读到的内容（${delivery?.badge ?? "精简后"} · ${formatBytes(modelOutPayload)} · 约 ${formatTokenDelta(llmTokens)}）`
                    : `工具返回值（直传 LLM · ${formatBytes(node.output)} · 约 ${formatTokenDelta(llmTokens)}）`}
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
              真实落盘 / 原始返回（未整段送入模型上下文 · {formatBytes(node.output)} · 约{" "}
              {formatTokens(rawTokens)} tok）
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
              {argsJson}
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
                <dd className="numeric">{tokPerSec !== null ? `${tokPerSec} tok/s` : "—"}</dd>
              </div>
              <div>
                <dt>节点耗时</dt>
                <dd className="numeric">{formatDuration(node.durationMs)}</dd>
              </div>
              <div>
                <dt>入站排队</dt>
                <dd className="numeric">{formatDuration(run?.queueWaitMs)}</dd>
              </div>
              <div>
                <dt>输入 token</dt>
                <dd className="numeric">{node.usage ? number(node.usage.input) : "—"}</dd>
              </div>
              <div>
                <dt>输出 token</dt>
                <dd className="numeric">
                  {node.usage
                    ? formatTokenDelta(node.usage.output)
                    : outTokens > 0
                      ? formatTokenDelta(outTokens)
                      : "—"}
                </dd>
              </div>
              {node.kind === "llm" && (
                <>
                  <div>
                    <dt>缓存读取</dt>
                    <dd className="numeric">
                      {node.usage?.cachedInput != null ? number(node.usage.cachedInput) : "未记录"}
                    </dd>
                  </div>
                  <div>
                    <dt>缓存命中率</dt>
                    <dd className="numeric">
                      {node.usage?.cachedInput != null && node.usage.input > 0
                        ? formatPercent(node.usage.cachedInput / node.usage.input)
                        : "未记录"}
                    </dd>
                  </div>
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
              平台实际传入适配器的标准化请求快照，不含 API key、认证头或 SDK 内部凭据。
            </p>
            <pre className="inspector-json" tabIndex={0}>
              {JSON.stringify(node.request ?? null, null, 2)}
            </pre>
          </div>
        )}

        {!isTool && detailTab === "response" && (
          <div className="compact-stack">
            <p className="caption">
              节点实际响应
              {outTokens > 0 ? `（输出 ${formatTokenDelta(outTokens)}）` : ""}
            </p>
            <pre className="inspector-json" tabIndex={0}>
              {JSON.stringify(node.output ?? null, null, 2)}
            </pre>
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
  const [settledRunId, setSettledRunId] = useState<string | null>(null);
  const compact = useCompact();
  const useModal = mode === "drawer" && compact;
  const dialog = useRef<HTMLDialogElement>(null);

  useEffect(() => {
    setSelectedId("");
    setSettledRunId(null);
  }, [runId]);

  useEffect(() => {
    const element = dialog.current;
    if (useModal && element && !element.open) element.showModal();
    return () => {
      if (element?.open) element.close();
    };
  }, [useModal]);

  const pollInterval = settledRunId === runId ? undefined : 1500;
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
  const mainToolChain = useMemo(
    () => (hierarchy ? groupToolChain(hierarchy.mainTools) : []),
    [hierarchy],
  );
  const finalLlm = useMemo(() => finalCall(nodes), [nodes]);

  const defaultSelected = useMemo(() => {
    if (!nodes.length) return undefined;
    // Prefer the first interesting tool call or first subagent, else final LLM call.
    const firstSubTool = hierarchy?.subagents[0]?.tools[0];
    if (firstSubTool) return firstSubTool;
    const firstMainTool = hierarchy?.mainTools[0];
    if (firstMainTool) return firstMainTool;
    return finalLlm ?? nodes[0];
  }, [nodes, hierarchy, finalLlm]);

  const selectedNode = nodes.find((n) => n.id === selectedId) ?? defaultSelected;
  const roots = useMemo(
    () => (view === "raw" ? nodes.filter((node) => node.parentId === null) : []),
    [view, nodes],
  );
  const runStateBadge = run ? STATE_BADGE[run.state] : null;
  const stats = hierarchy?.stats;
  const totalTools = hierarchy ? hierarchy.mainTools.length + hierarchy.totalSubagentTools : 0;
  const finalOutTokens = finalLlm?.usage?.output ?? 0;

  const content = (
    <>
      <div className="inspector-heading">
        <div className="min-w-0">
          <div className="row wrap">
            <h2>{mode === "panel" ? "执行详情" : "执行链路"}</h2>
            {runStateBadge && <Badge tone={runStateBadge.tone}>{runStateBadge.label}</Badge>}
            {autoFollowing && <Badge tone="neutral">最新消息</Badge>}
            {run?.modelName && <code className="inspector-model-pill">{run.modelName}</code>}
          </div>
          <div className="inspector-summary-pills numeric">
            {run?.ttftMs != null && <span>首字 {formatDuration(run.ttftMs)}</span>}
            {run?.tokensPerSec != null && <span>{run.tokensPerSec} tok/s</span>}
            {run?.durationMs != null && <span>耗时 {formatDuration(run.durationMs)}</span>}
            {stats && (stats.inputTokens > 0 || stats.outputTokens > 0) && (
              <>
                <span>入 {formatTokens(stats.inputTokens)}</span>
                <span className="tok-pill tok-pill--out">
                  出 {formatTokenDelta(stats.outputTokens)}
                </span>
                {stats.cacheHitRate !== null && (
                  <span>缓存 {formatPercent(stats.cacheHitRate)}</span>
                )}
              </>
            )}
          </div>
        </div>
        <div className="inspector-head-actions">
          {nodes.length > 0 && (
            <div className="inspector-view-switch" role="tablist" aria-label="详情视图">
              <button
                type="button"
                role="tab"
                aria-selected={view === "chain"}
                className={view === "chain" ? "is-active" : ""}
                onClick={() => setView("chain")}
              >
                链路
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={view === "raw"}
                className={view === "raw" ? "is-active" : ""}
                onClick={() => setView("raw")}
              >
                原始树
              </button>
            </div>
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
        <div className="inspector-split">
          <div className="inspector-split-list">
            <div className="execution-counts inspector-counts-bar">
              <span>
                <MessageSquare size={12} strokeWidth={1.75} aria-hidden="true" />
                {stats?.llmCalls ?? 0} 请求
              </span>
              <span>
                <Layers size={12} strokeWidth={1.75} aria-hidden="true" />
                {hierarchy?.subagents.length ?? 0} 子 Agent
              </span>
              <span>
                <Wrench size={12} strokeWidth={1.75} aria-hidden="true" />
                {totalTools} 工具
              </span>
              {(hierarchy?.allRecordIds.length ?? 0) > 0 && (
                <span>
                  <Archive size={12} strokeWidth={1.75} aria-hidden="true" />
                  {hierarchy!.allRecordIds.length} 落盘
                </span>
              )}
            </div>

            {view === "chain" && hierarchy ? (
              <div className="inspector-chain">
                {hierarchy.subagents.length > 0 && (
                  <div className="inspector-section">
                    <div className="inspector-section-head">
                      <Layers size={13} strokeWidth={1.75} aria-hidden="true" />
                      <h3>子 Agent 派发（{hierarchy.subagents.length}）</h3>
                    </div>
                    <div className="inspector-subagent-list">
                      {hierarchy.subagents.map((sub, idx) => (
                        <SubagentSection
                          key={sub.id}
                          sub={sub}
                          index={idx}
                          selectedId={selectedNode?.id ?? ""}
                          onSelect={setSelectedId}
                        />
                      ))}
                    </div>
                  </div>
                )}

                {mainToolChain.length > 0 && (
                  <div className="inspector-section">
                    <div className="inspector-section-head">
                      <Bot size={13} strokeWidth={1.75} aria-hidden="true" />
                      <h3>主 Agent 工具（{hierarchy.mainTools.length}）</h3>
                    </div>
                    <CliToolChain
                      entries={mainToolChain}
                      selectedId={selectedNode?.id ?? ""}
                      onSelect={setSelectedId}
                    />
                  </div>
                )}

                {finalLlm && (
                  <div className="inspector-section">
                    <div className="inspector-section-head">
                      <Sparkles size={13} strokeWidth={1.75} aria-hidden="true" />
                      <h3>最终输出</h3>
                    </div>
                    <button
                      type="button"
                      className={`cli-tool-row${selectedNode?.id === finalLlm.id ? " is-selected" : ""}`}
                      aria-pressed={selectedNode?.id === finalLlm.id}
                      onClick={() => setSelectedId(finalLlm.id)}
                    >
                      <span
                        className={`cli-dot ${
                          finalLlm.state === "failed"
                            ? "cli-dot--danger"
                            : finalLlm.state === "running"
                              ? "cli-dot--running"
                              : "cli-dot--done"
                        }`}
                        aria-hidden="true"
                      />
                      <span className="cli-tool-call">
                        <strong className="cli-tool-name">Output</strong>
                        <span className="cli-tool-arg">
                          ({finalLlm.remoteModelId ?? finalLlm.agentId})
                        </span>
                      </span>
                      <span className="cli-tool-right numeric">
                        {finalOutTokens > 0 && (
                          <span className="tok-pill tok-pill--out">
                            {formatTokenDelta(finalOutTokens)}
                          </span>
                        )}
                        <span className="cli-dur">{formatDuration(finalLlm.durationMs)}</span>
                      </span>
                    </button>
                  </div>
                )}

                {run && run.trace.length > 0 && (
                  <details className="inspector-stages-collapse">
                    <summary className="caption">平台阶段轨迹（{run.trace.length} 步）</summary>
                    <ol className="inspector-stages">
                      {run.trace.map((entry, index) => (
                        <li key={index}>
                          <span className="word-wrap">{entry.stage}</span>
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
              <div className="execution-tree execution-tree--full" role="group" aria-label="原始树">
                {roots.map((root) => (
                  <ExecutionBranch
                    key={root.id}
                    node={root}
                    nodes={nodes}
                    selected={selectedNode?.id ?? ""}
                    onSelect={setSelectedId}
                    depth={0}
                  />
                ))}
              </div>
            )}
          </div>

          <div className="inspector-split-detail">
            {selectedNode ? (
              <NodeDetailPane node={selectedNode} run={run} />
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
  const Icon = isSkillRead ? BookOpen : kinds[node.kind].icon;
  const skillNames = isSkillRead ? extractSkillNamesFromRequest(node.request) : [];
  const label = isSkillRead
    ? skillNames.length
      ? `ReadSkill(${skillNames.join(", ")})`
      : "ReadSkill"
    : node.name;
  const tokens =
    node.kind === "llm"
      ? (node.usage?.output ?? 0)
      : node.kind === "tool" && node.state === "done"
        ? estimatePayloadTokens(node.modelOutput !== undefined ? node.modelOutput : node.output)
        : 0;
  return (
    <>
      <button
        className="execution-node"
        type="button"
        aria-pressed={selected === node.id}
        onClick={() => onSelect(node.id)}
        style={{ paddingInlineStart: `calc(var(--space-2) + ${depth} * var(--space-3))` }}
      >
        <Icon size={14} strokeWidth={1.75} aria-hidden="true" />
        <span className="execution-node-name">{label}</span>
        {tokens > 0 && (
          <span
            className={`tok-pill ${node.kind === "llm" ? "tok-pill--out" : `tok-pill--${tokenSeverity(tokens)}`} numeric`}
          >
            {formatTokenDelta(tokens)}
          </span>
        )}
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
