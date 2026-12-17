import { useCallback, useEffect, useRef, useState } from "react";
import { Activity, BookOpen, Bot, GitBranch, MessageSquare, Wrench, X } from "lucide-react";
import {
  computeDecodeDurationMs,
  type ApiClient,
  type ExecutionNodeView,
} from "@agent-platform/api-contracts";
import { Button } from "../../components/ui/Button.js";
import { RadioGroup } from "../../components/ui/Fields.js";
import { Alert, Badge, EmptyState, LoadError, Skeleton } from "../../components/ui/Feedback.js";
import { useResource } from "../../hooks/useResource.js";
import { dateTime, formatDuration, formatPercent, number } from "../../lib/format.js";
import { useCompact } from "../../hooks/useCompact.js";
import { agentDisplayName } from "./execution-tree.js";
import { extractSkillNamesFromRequest } from "./ToolCallTraceItem.js";

const kinds = {
  agent: { label: "Agent", icon: Bot },
  llm: { label: "LLM", icon: MessageSquare },
  tool: { label: "工具", icon: Wrench },
  dispatch: { label: "派发", icon: GitBranch },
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
export function ExecutionInspector({
  api,
  runId,
  onClose,
  mode = "drawer",
}: {
  api: ApiClient;
  runId: string;
  onClose?(): void;
  mode?: "drawer" | "panel";
}) {
  const [nodeId, setNodeId] = useState("");
  const [tab, setTab] = useState("metrics");
  const compact = useCompact();
  const useModal = mode === "drawer" && compact;
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    setNodeId("");
    setTab("metrics");
  }, [runId]);
  useEffect(() => {
    const element = dialog.current;
    if (useModal && element && !element.open) element.showModal();
    return () => {
      if (element?.open) element.close();
    };
  }, [useModal]);
  const resource = useResource(
    useCallback(async () => {
      const [execution, run] = await Promise.all([api.execution(runId), api.run(runId)]);
      return { execution, run };
    }, [api, runId]),
    1500,
    { scope: api, key: `inspector:${runId}` },
  );
  const run = resource.data?.run;
  const nodes = resource.data?.execution.nodes ?? [];
  const selected = nodes.find((node) => node.id === nodeId) ?? finalCall(nodes);
  const roots = nodes.filter((node) => node.parentId === null);
  const selectedTokPerSec = selected ? computeNodeTokPerSec(selected) : null;
  const runStateBadge = run
    ? {
        pending: { label: "排队中", tone: "neutral" as const },
        running: { label: "进行中", tone: "accent" as const },
        done: { label: "已完成", tone: "success" as const },
        failed: { label: "失败", tone: "danger" as const },
      }[run.state]
    : null;
  const content = (
    <>
      <div className="inspector-heading">
        <div className="min-w-0">
          <div className="row wrap">
            <h2>{mode === "panel" ? "执行详情" : "回答请求详情"}</h2>
            {runStateBadge && <Badge tone={runStateBadge.tone}>{runStateBadge.label}</Badge>}
          </div>
          <p className="caption word-wrap">
            {[run?.connectorId, run?.conversationName, `Run ${runId.slice(0, 8)}`]
              .filter(Boolean)
              .join(" · ")}
          </p>
        </div>
        {onClose && (
          <Button variant="ghost" iconOnly aria-label="关闭回答请求详情" onClick={onClose}>
            <X size={20} strokeWidth={1.75} aria-hidden="true" />
          </Button>
        )}
      </div>
      <div className="inspector-scroll">
        {resource.error && <LoadError message={resource.error} retry={resource.refresh} />}
        {!resource.data && resource.loading ? (
          <Skeleton rows={5} />
        ) : (
          <>
            {run &&
              (run.messageExcerpt ||
                run.modelName ||
                run.ttftMs != null ||
                run.tokensPerSec != null) && (
                <div className="inspector-run-summary">
                  {run.messageExcerpt && (
                    <p className="inspector-message-excerpt word-wrap">
                      {run.senderName ? <strong>{run.senderName}：</strong> : null}
                      {run.messageExcerpt}
                    </p>
                  )}
                  <div className="inspector-summary-pills numeric">
                    {run.providerName && <Badge tone="neutral">{run.providerName}</Badge>}
                    {run.modelName && <code>{run.modelName}</code>}
                    {run.ttftMs != null && <span>首字 {formatDuration(run.ttftMs)}</span>}
                    {run.tokensPerSec != null && <span>{run.tokensPerSec} tok/s</span>}
                    {run.durationMs != null && <span>总耗时 {formatDuration(run.durationMs)}</span>}
                  </div>
                </div>
              )}
            {run?.error && (
              <Alert tone="danger" title="Run 未完整完成">
                {run.error}
              </Alert>
            )}
            {!nodes.length ? (
              run?.trace.length ? (
                <div className="compact-stack">
                  <p className="caption">本次消息未触发模型调用（如静默跳过或无追踪节点）。</p>
                  <h3>平台各阶段</h3>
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
              )
            ) : (
              <>
                <div className="execution-counts">
                  <span>
                    <MessageSquare size={12} strokeWidth={1.75} aria-hidden="true" />
                    {nodes.filter((node) => node.kind === "llm").length} 请求
                  </span>
                  <span>
                    <Wrench size={12} strokeWidth={1.75} aria-hidden="true" />
                    {nodes.filter((node) => node.kind === "tool").length} 工具
                  </span>
                  <span>
                    <GitBranch size={12} strokeWidth={1.75} aria-hidden="true" />
                    {nodes.filter((node) => node.kind === "dispatch").length} 派发
                  </span>
                </div>
                <div className="execution-tree" role="group" aria-label="实际执行节点">
                  {roots.map((root) => (
                    <ExecutionBranch
                      key={root.id}
                      node={root}
                      nodes={nodes}
                      selected={selected?.id ?? ""}
                      onSelect={(id) => {
                        setNodeId(id);
                        setTab("metrics");
                      }}
                      depth={0}
                    />
                  ))}
                </div>
                {selected && (
                  <div className="compact-stack inspector-node">
                    <div className="row spread">
                      <h3 className="word-wrap">
                        {selected.kind === "llm" ? selected.remoteModelId : selected.name}
                      </h3>
                      <Badge
                        tone={
                          selected.state === "failed"
                            ? "danger"
                            : selected.state === "running"
                              ? "accent"
                              : "success"
                        }
                      >
                        {selected.state === "failed"
                          ? "失败"
                          : selected.state === "running"
                            ? "执行中"
                            : "完成"}
                      </Badge>
                    </div>
                    <RadioGroup
                      label="节点详情"
                      name={`inspect-tab-${mode}-${runId}`}
                      value={tab}
                      onChange={setTab}
                      options={[
                        { value: "metrics", label: "指标" },
                        { value: "request", label: "请求" },
                        { value: "response", label: "响应" },
                      ]}
                    />
                    {tab === "metrics" && (
                      <>
                        <dl className="inspector-metrics">
                          <div>
                            <dt>首 token (TTFT)</dt>
                            <dd className="numeric">
                              {selected.kind === "llm" ? formatDuration(selected.ttftMs) : "—"}
                            </dd>
                          </div>
                          <div>
                            <dt>生成速率</dt>
                            <dd className="numeric">
                              {selectedTokPerSec !== null ? `${selectedTokPerSec} tok/s` : "—"}
                            </dd>
                          </div>
                          <div>
                            <dt>节点耗时</dt>
                            <dd className="numeric">{formatDuration(selected.durationMs)}</dd>
                          </div>
                          <div>
                            <dt>入站排队</dt>
                            <dd className="numeric">{formatDuration(run?.queueWaitMs)}</dd>
                          </div>
                          <div>
                            <dt>输入 token</dt>
                            <dd className="numeric">
                              {selected.usage ? number(selected.usage.input) : "未返回"}
                            </dd>
                          </div>
                          <div>
                            <dt>输出 token</dt>
                            <dd className="numeric">
                              {selected.usage ? number(selected.usage.output) : "未返回"}
                            </dd>
                          </div>
                          {selected.kind === "llm" && (
                            <>
                              <div>
                                <dt>缓存读取</dt>
                                <dd className="numeric">
                                  {selected.usage?.cachedInput != null
                                    ? number(selected.usage.cachedInput)
                                    : "未记录"}
                                </dd>
                              </div>
                              <div>
                                <dt>缓存命中率</dt>
                                <dd className="numeric">
                                  {selected.usage?.cachedInput != null && selected.usage.input > 0
                                    ? formatPercent(
                                        selected.usage.cachedInput / selected.usage.input,
                                      )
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
                              {agentDisplayName(selected.agentId)}{" "}
                              {agentDisplayName(selected.agentId) !== selected.agentId && (
                                <code>{selected.agentId}</code>
                              )}
                            </dd>
                          </div>
                          <div>
                            <dt>供应商</dt>
                            <dd>{run?.providerName ?? selected.providerId ?? "未记录"}</dd>
                          </div>
                          <div>
                            <dt>用途</dt>
                            <dd>{selected.purpose ?? kinds[selected.kind].label}</dd>
                          </div>
                          <div>
                            <dt>时间</dt>
                            <dd className="numeric">{dateTime(selected.startedAt)}</dd>
                          </div>
                        </dl>
                        {selected.simulated && (
                          <Alert title="此节点使用 Mock 模型">
                            调用和工具执行真实发生，模型回复为脚本化结果，token
                            用量为估算。耗时由本次执行实测。
                          </Alert>
                        )}
                        {selected.error && (
                          <Alert tone="danger" title="节点失败">
                            {selected.error}
                          </Alert>
                        )}
                        {run && run.trace.length > 0 && (
                          <details className="inspector-stages-collapse">
                            <summary className="caption">
                              平台阶段轨迹（{run.trace.length} 步）
                            </summary>
                            <ol className="inspector-stages">
                              {run.trace.map((entry, index) => (
                                <li key={index}>
                                  <span className="word-wrap">{entry.stage}</span>
                                  <span className="numeric">
                                    +
                                    {formatDuration(
                                      Math.max(
                                        0,
                                        new Date(entry.at).getTime() -
                                          new Date(run.createdAt).getTime(),
                                      ),
                                    )}
                                  </span>
                                </li>
                              ))}
                            </ol>
                          </details>
                        )}
                      </>
                    )}
                    {tab === "request" && (
                      <>
                        <p className="caption">
                          平台实际传入适配器的标准化请求快照，不含 API key、认证头或 SDK 内部凭据。
                        </p>
                        <pre className="inspector-json" tabIndex={0}>
                          {JSON.stringify(selected.request ?? null, null, 2)}
                        </pre>
                      </>
                    )}
                    {tab === "response" && (
                      <>
                        <p className="caption">
                          节点实际返回值。未完成的流或失败结果会保留其状态。
                        </p>
                        <pre className="inspector-json" tabIndex={0}>
                          {JSON.stringify(selected.output ?? null, null, 2)}
                        </pre>
                      </>
                    )}
                  </div>
                )}
              </>
            )}
          </>
        )}
      </div>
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
      aria-label="所选回答的请求详情"
      onCancel={(event) => {
        event.preventDefault();
        onClose?.();
      }}
    >
      {content}
    </dialog>
  ) : (
    <aside className="surface execution-inspector" aria-label="所选回答的请求详情">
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
      ? `阅读 Skill · ${skillNames.join("、")}`
      : "阅读 Skill"
    : node.name;
  return (
    <>
      <button
        className="execution-node"
        type="button"
        aria-pressed={selected === node.id}
        onClick={() => onSelect(node.id)}
        style={{ paddingInlineStart: `calc(var(--space-3) + ${depth} * var(--space-3))` }}
      >
        <Icon size={16} strokeWidth={1.75} aria-hidden="true" />
        <span className="execution-node-name">{label}</span>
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
