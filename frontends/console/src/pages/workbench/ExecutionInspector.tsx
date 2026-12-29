import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  PanelRightClose,
  PanelRightOpen,
  Activity,
  ArrowLeft,
  BookOpen,
  Copy,
  FileText,
  Maximize2,
  Minimize2,
  X,
} from "lucide-react";
import {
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
} from "./execution-tree.js";
import {
  classifyToolPayloadMode,
  estimatePayloadTokens,
  extractSkillNamesFromRequest,
  extractToolArgs,
  formatTokenDelta,
  parseSkillsReadNode,
} from "./ToolCallTraceItem.js";
import {
  STATE_BADGE,
  StepUsage,
  TraceIcon,
  UsagePair,
  cacheRate,
  computeNodeTokPerSec,
  formatBytes,
  formatJsonBlock,
  kinds,
  recordedThinking,
  thinkingWasTruncated,
  type ChainSelection,
} from "./trace-helpers.js";
import { AnswerMarkdown } from "./AnswerMarkdown.js";
import { SubagentJourneyStrip } from "./SubagentJourneyStrip.js";
import { CliToolChain, SubagentSection } from "./TraceTimeline.js";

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
  loadRun,
  cacheKey,
}: {
  api: ApiClient;
  runId: string;
  onClose?(): void;
  mode?: "drawer" | "panel";
  autoFollowing?: boolean;
  wide?: boolean;
  onToggleWide?(): void;
  loadRun?: (runId: string) => Promise<{ execution: ExecutionView; run: RunView }>;
  cacheKey?: string;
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
  const [activeLane, setActiveLane] = useState("all");
  const [answerModal, setAnswerModal] = useState<{ title: string; text: string } | null>(null);
  const answerDialogRef = useRef<HTMLDialogElement>(null);

  useEffect(() => {
    const el = answerDialogRef.current;
    if (!el) return;
    if (answerModal && !el.open) el.showModal();
    if (!answerModal && el.open) el.close();
  }, [answerModal]);
  const compact = useCompact();
  const useModal = mode === "drawer" && compact;
  const dialog = useRef<HTMLDialogElement>(null);

  useEffect(() => {
    setSelectedId("");
    setActiveLane("all");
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
      if (loadRun) return loadRun(runId);
      const [execution, run] = await Promise.all([api.execution(runId), api.run(runId)]);
      return { execution, run };
    }, [api, runId, loadRun]),
    pollInterval,
    { scope: api, key: cacheKey ? `${cacheKey}:${runId}` : `inspector:${runId}` },
  );

  const run = resource.data?.run;
  const nodes = resource.data?.execution.nodes ?? [];
  const hasRunningNodes = useMemo(() => nodes.some((node) => node.state === "running"), [nodes]);

  useEffect(() => {
    if (!run || run.id !== runId) return;
    // Do not freeze polling when detached async subagent nodes are still running
    // after the parent `chat.main` run finishes releasing the turn.
    if ((run.state === "done" || run.state === "failed") && !hasRunningNodes) {
      setSettledRunId(runId);
    } else if (hasRunningNodes && settledRunId === runId) {
      setSettledRunId(null);
    }
  }, [run, runId, hasRunningNodes, settledRunId]);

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

  const asyncEventNodes = useMemo(
    () =>
      nodes.filter(
        (node) =>
          node.name === "subagent.progress_check" ||
          node.name === "subagent.async_complete" ||
          node.name === "subagent.verify_silent",
      ),
    [nodes],
  );
  const focusedSubagent =
    activeLane !== "all" && activeLane !== "main"
      ? hierarchy?.subagents.find((sub) => sub.id === activeLane)
      : undefined;

  const content = (
    <>
      <div className="inspector-heading">
        <div className="inspector-heading-title">
          <h2>{mode === "panel" ? "执行详情" : "执行链路"}</h2>
          {hasRunningNodes && run?.state === "done" ? (
            <Badge tone="accent">子任务进行中</Badge>
          ) : (
            runStateBadge && <Badge tone={runStateBadge.tone}>{runStateBadge.label}</Badge>
          )}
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
                  {(hierarchy.subagents.length > 0 ||
                    hierarchy.skillsRead.length > 0 ||
                    hierarchy.toolSummary.length > 0) && (
                    <SubagentJourneyStrip
                      subagents={hierarchy.subagents}
                      skillsRead={hierarchy.skillsRead}
                      toolSummary={hierarchy.toolSummary}
                      selectedId={selectedNode?.id ?? ""}
                      activeLane={
                        focusedSubagent
                          ? focusedSubagent.id
                          : activeLane === "main"
                            ? "main"
                            : "all"
                      }
                      onSelect={selectStep}
                      onSelectLane={setActiveLane}
                    />
                  )}
                  {focusedSubagent ? (
                    <SubagentSection sub={focusedSubagent} selection={selection} />
                  ) : (
                    <>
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
                      {activeLane !== "main" &&
                        branches
                          .get("")
                          ?.map((sub) => (
                            <SubagentSection key={sub.id} sub={sub} selection={selection} />
                          ))}
                      {!mainToolChain.length &&
                        (activeLane === "main" || !branches.get("")?.length) && (
                          <p className="caption cli-empty-note">尚无调用步骤</p>
                        )}
                      {run?.state === "done" && run.output?.trim() && (
                        <div className="cli-answer-preview cli-answer-preview--with-action">
                          <TraceIcon path={kinds.llm.icon} />
                          <p>
                            <strong>回复</strong> {run.output.trim().replace(/\s+/g, " ")}
                          </p>
                          <button
                            type="button"
                            className="cli-answer-open"
                            onClick={() =>
                              setAnswerModal({ title: "主回合回复", text: run.output!.trim() })
                            }
                          >
                            弹窗查看
                          </button>
                        </div>
                      )}
                      {asyncEventNodes.length > 0 && (
                        <section
                          className="async-events-section"
                          aria-label="后台阶段决策与最终答复"
                        >
                          <div className="async-events-head">
                            <span className="caption">后台阶段决策与最终答复</span>
                            <span className="caption numeric">{asyncEventNodes.length} 条</span>
                          </div>
                          <div className="async-events-list">
                            {asyncEventNodes.map((ev) => {
                              const outObj =
                                ev.output && typeof ev.output === "object"
                                  ? (ev.output as Record<string, unknown>)
                                  : null;
                              const decision =
                                typeof outObj?.decision === "string" ? outObj.decision : "";
                              const text = typeof outObj?.text === "string" ? outObj.text : "";
                              const isComplete = ev.name === "subagent.async_complete";
                              const isVerify = ev.name === "subagent.verify_silent";
                              const label = isComplete
                                ? "最终答复"
                                : isVerify
                                  ? "静默校对"
                                  : "阶段决策";
                              const badgeTone =
                                ev.state === "failed"
                                  ? "danger"
                                  : decision === "silent"
                                    ? "neutral"
                                    : isComplete
                                      ? "success"
                                      : "accent";
                              const badgeText =
                                ev.state === "failed"
                                  ? "失败"
                                  : ev.state === "running"
                                    ? "决策中"
                                    : decision === "silent"
                                      ? "沉默"
                                      : isComplete
                                        ? "已交付"
                                        : "已回复";
                              return (
                                <div
                                  key={ev.id}
                                  className={`async-event-row ${selectedNode?.id === ev.id ? "is-selected" : ""}`}
                                >
                                  <button
                                    type="button"
                                    className="async-event-main"
                                    onClick={() => selectStep(ev.id)}
                                  >
                                    <span className="async-event-top">
                                      <strong>{label}</strong>
                                      <Badge tone={badgeTone}>{badgeText}</Badge>
                                      {ev.durationMs != null && (
                                        <span className="caption numeric">
                                          {formatDuration(ev.durationMs)}
                                        </span>
                                      )}
                                    </span>
                                    {text && (
                                      <span className="async-event-preview">
                                        {text.replace(/\s+/g, " ").slice(0, 120)}
                                      </span>
                                    )}
                                  </button>
                                  {text && decision !== "silent" && (
                                    <button
                                      type="button"
                                      className="cli-answer-open"
                                      onClick={() => setAnswerModal({ title: label, text })}
                                    >
                                      弹窗查看
                                    </button>
                                  )}
                                </div>
                              );
                            })}
                          </div>
                        </section>
                      )}
                    </>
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
      {answerModal && (
        <dialog
          ref={answerDialogRef}
          className="answer-modal"
          aria-label={answerModal.title}
          onCancel={(event) => {
            event.preventDefault();
            setAnswerModal(null);
          }}
          onClick={(event) => {
            if (event.target === answerDialogRef.current) setAnswerModal(null);
          }}
        >
          <div className="answer-modal-head">
            <h3>{answerModal.title}</h3>
            <div className="answer-modal-actions">
              <Button
                variant="secondary"
                onClick={() => {
                  void navigator.clipboard?.writeText(answerModal.text);
                }}
              >
                <Copy size={14} strokeWidth={1.75} aria-hidden="true" />
                复制
              </Button>
              <Button
                variant="ghost"
                iconOnly
                aria-label="关闭弹窗"
                onClick={() => setAnswerModal(null)}
              >
                <X size={16} strokeWidth={1.75} aria-hidden="true" />
              </Button>
            </div>
          </div>
          <div className="answer-modal-body">
            <AnswerMarkdown text={answerModal.text} />
          </div>
        </dialog>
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
