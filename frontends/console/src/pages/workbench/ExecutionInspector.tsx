import { useCallback, useEffect, useRef, useState } from "react";
import {
  Activity,
  BookOpen,
  Bot,
  CornerDownRight,
  GitBranch,
  MessageSquare,
  Wrench,
  X,
} from "lucide-react";
import type { ApiClient, ExecutionNodeView } from "@agent-platform/api-contracts";
import { Button } from "../../components/ui/Button.js";
import { RadioGroup } from "../../components/ui/Fields.js";
import { Alert, Badge, EmptyState, LoadError, Skeleton } from "../../components/ui/Feedback.js";
import { useResource } from "../../hooks/useResource.js";
import { formatDuration, formatPercent, number } from "../../lib/format.js";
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
export function ExecutionInspector({
  api,
  runId,
  onClose,
}: {
  api: ApiClient;
  runId: string;
  onClose(): void;
}) {
  const [nodeId, setNodeId] = useState("");
  const [tab, setTab] = useState("metrics");
  const compact = useCompact();
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const element = dialog.current;
    if (compact && element && !element.open) element.showModal();
    return () => {
      if (element?.open) element.close();
    };
  }, [compact]);
  const resource = useResource(
    useCallback(async () => {
      const [execution, run] = await Promise.all([api.execution(runId), api.run(runId)]);
      return { execution, run };
    }, [api, runId]),
    1000,
  );
  const nodes = resource.data?.execution.nodes ?? [];
  const selected = nodes.find((node) => node.id === nodeId) ?? finalCall(nodes);
  const roots = nodes.filter((node) => node.parentId === null);
  const content = (
    <>
      <div className="inspector-heading">
        <div>
          <h2>回答请求详情</h2>
          <p className="caption word-wrap">Run {runId.slice(0, 8)}</p>
        </div>
        <Button variant="ghost" iconOnly aria-label="关闭回答请求详情" onClick={onClose}>
          <X size={20} strokeWidth={1.75} aria-hidden="true" />
        </Button>
      </div>
      <div className="inspector-scroll">
        {resource.error && <LoadError message={resource.error} retry={resource.refresh} />}
        {!resource.data && resource.loading ? (
          <Skeleton rows={5} />
        ) : !nodes.length ? (
          <EmptyState
            icon={Activity}
            title="此回答没有细粒度追踪"
            description="旧记录不会伪造请求数据。升级后新执行的模型请求、工具和派发会记录在这里。"
          />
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
            {resource.data?.run.error && (
              <Alert tone="danger" title="Run 未完整完成">
                {resource.data.run.error}
              </Alert>
            )}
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
                  name={`inspect-tab-${runId}`}
                  value={tab}
                  onChange={setTab}
                  options={[
                    { value: "metrics", label: "耗时" },
                    { value: "request", label: "请求" },
                    { value: "response", label: "响应" },
                  ]}
                />
                {tab === "metrics" && (
                  <>
                    <dl className="inspector-metrics">
                      <div>
                        <dt>节点总耗时</dt>
                        <dd className="numeric">{formatDuration(selected.durationMs)}</dd>
                      </div>
                      <div>
                        <dt>首 token 延迟</dt>
                        <dd className="numeric">
                          {selected.kind === "llm" ? formatDuration(selected.ttftMs) : "不适用"}
                        </dd>
                      </div>
                      <div>
                        <dt>入站到执行</dt>
                        <dd className="numeric">
                          {formatDuration(resource.data?.run.queueWaitMs)}
                        </dd>
                      </div>
                      <div>
                        <dt>首 token 后</dt>
                        <dd className="numeric">
                          {selected.kind === "llm" &&
                          selected.durationMs !== undefined &&
                          selected.ttftMs !== undefined
                            ? formatDuration(Math.max(0, selected.durationMs - selected.ttftMs))
                            : "不适用"}
                        </dd>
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
                            <dt>缓存读取 token</dt>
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
                                ? formatPercent(selected.usage.cachedInput / selected.usage.input)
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
                      {selected.kind === "llm" &&
                        Boolean(selected.output) &&
                        typeof selected.output === "object" &&
                        Array.isArray((selected.output as Record<string, unknown>).segments) && (
                          <div>
                            <dt>分段拆分</dt>
                            <dd className="numeric">
                              {((selected.output as Record<string, unknown>).segments as unknown[])
                                .length || 1}{" "}
                              段
                            </dd>
                          </div>
                        )}
                      <div>
                        <dt>用途</dt>
                        <dd>{selected.purpose ?? kinds[selected.kind].label}</dd>
                      </div>
                      {selected.providerId && (
                        <div>
                          <dt>供应商连接</dt>
                          <dd>{selected.providerId}</dd>
                        </div>
                      )}
                      <div>
                        <dt>开始时间</dt>
                        <dd>{selected.startedAt}</dd>
                      </div>
                      {selected.firstTokenAt && (
                        <div>
                          <dt>首 token 时间</dt>
                          <dd>{selected.firstTokenAt}</dd>
                        </div>
                      )}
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
                    <div className="compact-stack">
                      <h3>平台各阶段</h3>
                      <ol className="inspector-stages">
                        {resource.data?.run.trace.map((entry, index) => (
                          <li key={index}>
                            <span className="word-wrap">{entry.stage}</span>
                            <span className="numeric">
                              +
                              {formatDuration(
                                Math.max(
                                  0,
                                  new Date(entry.at).getTime() -
                                    new Date(resource.data!.run.createdAt).getTime(),
                                ),
                              )}
                            </span>
                          </li>
                        ))}
                      </ol>
                    </div>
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
                    <p className="caption">节点实际返回值。未完成的流或失败结果会保留其状态。</p>
                    <pre className="inspector-json" tabIndex={0}>
                      {JSON.stringify(selected.output ?? null, null, 2)}
                    </pre>
                  </>
                )}
              </div>
            )}
          </>
        )}
      </div>
    </>
  );
  return compact ? (
    <dialog
      ref={dialog}
      className="execution-inspector inspector-drawer"
      aria-label="所选回答的请求详情"
      onCancel={(event) => {
        event.preventDefault();
        onClose();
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
