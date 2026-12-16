import { useCallback, useMemo, useState } from "react";
import { Activity, Clock3, RefreshCw } from "lucide-react";
import type { ApiClient, RunView } from "@agent-platform/api-contracts";
import { PageHeader, Section } from "../components/Layout.js";
import { Button } from "../components/ui/Button.js";
import { Checkbox, Input, RadioGroup } from "../components/ui/Fields.js";
import { Badge, EmptyState, LoadError, Skeleton, type Tone } from "../components/ui/Feedback.js";
import { useResource } from "../hooks/useResource.js";
import { dateTime, formatDuration, formatTokens, number } from "../lib/format.js";
import { ExecutionInspector } from "./workbench/ExecutionInspector.js";

const states: Record<RunView["state"], { label: string; tone: Tone }> = {
  pending: { label: "排队中", tone: "neutral" },
  running: { label: "进行中", tone: "accent" },
  done: { label: "完成", tone: "success" },
  failed: { label: "失败", tone: "danger" },
};

export function Runs({ api }: { api: ApiClient }) {
  const [selected, setSelected] = useState("");
  const [connector, setConnector] = useState("all");
  const [filter, setFilter] = useState("all");
  const [onlyResponded, setOnlyResponded] = useState(true);
  const [query, setQuery] = useState("");
  const resource = useResource(
    useCallback(() => api.runs(), [api]),
    2000,
    { scope: api, key: "runs" },
  );

  const items = resource.data?.items ?? [];
  const connectors = useMemo(() => {
    const counts = new Map<string, number>();
    for (const run of items) {
      const id = run.connectorId || "unknown";
      counts.set(id, (counts.get(id) ?? 0) + 1);
    }
    return [...counts.entries()].map(([id, count]) => ({ id, count }));
  }, [items]);

  const activeConnector =
    connector === "all" || connectors.some((c) => c.id === connector) ? connector : "all";

  const filtered = items.filter((run) => {
    if (activeConnector !== "all" && (run.connectorId || "unknown") !== activeConnector) {
      return false;
    }
    if (
      onlyResponded &&
      (run.llmCalls ?? 0) === 0 &&
      !run.output &&
      !run.error &&
      run.state === "done"
    ) {
      return false;
    }
    if (
      filter !== "all" &&
      (filter === "active" ? !["pending", "running"].includes(run.state) : run.state !== filter)
    ) {
      return false;
    }
    if (!query.trim()) return true;
    const haystack = [
      run.id,
      run.connectorId,
      run.conversationName,
      run.senderName,
      run.messageExcerpt,
      run.providerName,
      run.modelName,
      run.modelId,
      run.error,
    ]
      .filter(Boolean)
      .join(" ")
      .toLowerCase();
    return haystack.includes(query.trim().toLowerCase());
  });

  const effectiveId = filtered.some((run) => run.id === selected)
    ? selected
    : (filtered[0]?.id ?? "");

  return (
    <>
      <PageHeader
        title="执行记录"
        description="按连接器查看每条消息的首字延迟、生成速率与完整调用链路。"
        action={
          <Button variant="ghost" onClick={resource.refresh}>
            <RefreshCw size={16} strokeWidth={1.75} aria-hidden="true" />
            同步记录
          </Button>
        }
      />

      <div className="runs-toolbar">
        <div className="runs-toolbar-left">
          {connectors.length > 0 && (
            <div className="memory-tabs" role="tablist" aria-label="按连接器筛选">
              <button
                type="button"
                role="tab"
                className="memory-tab"
                aria-selected={activeConnector === "all"}
                onClick={() => setConnector("all")}
              >
                全部连接器
              </button>
              {connectors.map((item) => (
                <button
                  key={item.id}
                  type="button"
                  role="tab"
                  className="memory-tab"
                  aria-selected={activeConnector === item.id}
                  onClick={() => setConnector(item.id)}
                >
                  {item.id}
                </button>
              ))}
            </div>
          )}
          <div className="filter-options">
            <RadioGroup
              label="执行状态"
              name="run-filter"
              value={filter}
              onChange={setFilter}
              options={[
                { value: "all", label: "全部" },
                { value: "done", label: "完成" },
                { value: "active", label: "进行中" },
                { value: "failed", label: "失败" },
              ]}
            />
          </div>
          <Checkbox
            label="隐藏静默跳过"
            checked={onlyResponded}
            onChange={(event) => setOnlyResponded(event.target.checked)}
          />
        </div>
        <Input
          label="筛选记录"
          type="search"
          placeholder="搜索消息、发送者、会话或模型"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
        />
      </div>

      <div className="compact-stack">
        {resource.error && <LoadError message={resource.error} retry={resource.refresh} />}
        <div className="runs-layout">
          <Section
            title="消息执行"
            description={`匹配 ${number(filtered.length)} / ${number(items.length)} 条`}
          >
            <div className="run-list" aria-busy={resource.loading}>
              {!resource.data && resource.loading ? (
                <div className="surface-body">
                  <Skeleton rows={4} />
                </div>
              ) : filtered.length ? (
                filtered.map((run) => {
                  const totalTokens =
                    run.inputTokens != null && run.outputTokens != null
                      ? run.inputTokens + run.outputTokens
                      : null;
                  const silent =
                    (run.llmCalls ?? 0) === 0 && !run.output && !run.error && run.state === "done";
                  return (
                    <button
                      type="button"
                      className="run-select"
                      key={run.id}
                      aria-pressed={run.id === effectiveId}
                      aria-label={`查看执行 ${run.id.slice(0, 8)}`}
                      onClick={() => setSelected(run.id)}
                    >
                      <span className="row spread run-select-head">
                        <span className="run-select-title">
                          {run.conversationName || run.connectorId || run.id.slice(0, 8)}
                        </span>
                        <Badge tone={states[run.state].tone}>{states[run.state].label}</Badge>
                      </span>
                      <span className="run-select-excerpt">
                        {run.messageExcerpt ? (
                          <>
                            {run.senderName ? `${run.senderName}：` : ""}
                            {run.messageExcerpt}
                          </>
                        ) : (
                          <code>{run.id.slice(0, 8)}</code>
                        )}
                      </span>
                      <span className="run-select-metrics caption numeric">
                        {silent ? (
                          <span>静默跳过</span>
                        ) : (
                          <>
                            {run.ttftMs != null && <span>首字 {formatDuration(run.ttftMs)}</span>}
                            {run.tokensPerSec != null && <span>{run.tokensPerSec} tok/s</span>}
                            {totalTokens != null && <span>{formatTokens(totalTokens)} tok</span>}
                            {run.durationMs != null && (
                              <span>{formatDuration(run.durationMs)}</span>
                            )}
                          </>
                        )}
                        <time className="run-select-time" dateTime={run.createdAt}>
                          {dateTime(run.createdAt)}
                        </time>
                      </span>
                    </button>
                  );
                })
              ) : (
                !resource.error && (
                  <EmptyState
                    icon={Activity}
                    title={items.length ? "没有匹配的执行" : "还没有执行记录"}
                    description={
                      items.length
                        ? "调整筛选条件或取消隐藏静默跳过。"
                        : "通过连接器发送消息后，执行明细会显示在这里。"
                    }
                    action={
                      items.length ? (
                        <Button
                          onClick={() => {
                            setConnector("all");
                            setFilter("all");
                            setOnlyResponded(false);
                            setQuery("");
                          }}
                        >
                          重置筛选
                        </Button>
                      ) : (
                        <a className="ui-button ui-button--secondary" href="#simulator">
                          打开调试工作台
                        </a>
                      )
                    }
                  />
                )
              )}
            </div>
          </Section>

          {effectiveId ? (
            <ExecutionInspector api={api} runId={effectiveId} mode="panel" />
          ) : (
            <Section title="执行详情">
              <EmptyState
                icon={Clock3}
                title="选择一条消息执行"
                description="点击左侧记录，查看首字延迟、tok/s、调用树与请求响应明细。"
              />
            </Section>
          )}
        </div>
      </div>
    </>
  );
}
