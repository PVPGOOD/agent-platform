import { useCallback, useState } from "react";
import { Activity, Check, Circle, Clock3, RefreshCw } from "lucide-react";
import type { ApiClient, RunView } from "@agent-platform/api-contracts";
import { PageHeader, Section } from "../components/Layout.js";
import { Button } from "../components/ui/Button.js";
import { Input, RadioGroup } from "../components/ui/Fields.js";
import {
  Alert,
  Badge,
  EmptyState,
  LoadError,
  Skeleton,
  type Tone,
} from "../components/ui/Feedback.js";
import { useResource } from "../hooks/useResource.js";
import { dateTime, number } from "../lib/format.js";

const states: Record<RunView["state"], { label: string; tone: Tone }> = {
  pending: { label: "排队中", tone: "neutral" },
  running: { label: "进行中", tone: "accent" },
  done: { label: "已完成", tone: "success" },
  failed: { label: "失败", tone: "danger" },
};
const stages: Record<string, string> = {
  identity: "解析成员身份",
  scene: "判断是否回应",
  "agent.config": "读取 Agent 配置",
  route: "选择模型",
  "route.failed": "模型调用失败",
  "model.start": "开始模型请求",
  "model.first_token": "收到首个 token",
  "model.usage": "记录 token 用量",
  delivery: "回复投递结果",
};
export function Runs({ api }: { api: ApiClient }) {
  const [selected, setSelected] = useState("");
  const [filter, setFilter] = useState("all");
  const [query, setQuery] = useState("");
  const resource = useResource(
    useCallback(() => api.runs(), [api]),
    1500,
    { scope: api, key: "runs" },
  );
  const filtered =
    resource.data?.items.filter(
      (run) =>
        (filter === "all" ||
          (filter === "active"
            ? ["pending", "running"].includes(run.state)
            : run.state === filter)) &&
        `${run.id} ${run.modelId ?? ""} ${run.error ?? ""}`
          .toLowerCase()
          .includes(query.toLowerCase()),
    ) ?? [];
  const effectiveId = filtered.some((run) => run.id === selected)
    ? selected
    : (filtered[0]?.id ?? "");
  return (
    <>
      <PageHeader
        title="执行记录"
        description="从消息入站到回复送达，查看每一步的判断、耗时和实际模型。"
        action={
          <Button onClick={resource.refresh}>
            <RefreshCw size={16} strokeWidth={1.75} aria-hidden="true" />
            同步记录
          </Button>
        }
      />
      <div className="runs-toolbar">
        <div className="filter-options">
          <RadioGroup
            label="执行状态"
            name="run-filter"
            value={filter}
            onChange={setFilter}
            options={[
              { value: "all", label: "全部" },
              { value: "active", label: "进行中" },
              { value: "done", label: "已完成" },
              { value: "failed", label: "失败" },
            ]}
          />
        </div>
        <Input
          label="筛选执行记录"
          type="search"
          placeholder="搜索 Run ID、模型或错误"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
        />
      </div>
      <div className="compact-stack">
        {resource.error && <LoadError message={resource.error} retry={resource.refresh} />}
        <div className="runs-layout">
          <Section
            title="最近执行"
            description={`最近 50 条记录中匹配 ${number(filtered.length)} 条`}
          >
            <div className="run-list" aria-busy={resource.loading}>
              {!resource.data && resource.loading ? (
                <div className="surface-body">
                  <Skeleton rows={4} />
                </div>
              ) : filtered.length ? (
                filtered.map((run) => (
                  <button
                    type="button"
                    className="run-select"
                    key={run.id}
                    aria-pressed={run.id === effectiveId}
                    aria-label={`查看执行 ${run.id.slice(0, 8)}`}
                    onClick={() => setSelected(run.id)}
                  >
                    <span className="row spread">
                      <code>{run.id.slice(0, 8)}</code>
                      <Badge tone={states[run.state].tone}>{states[run.state].label}</Badge>
                    </span>
                    <span className="row spread caption">
                      <time dateTime={run.createdAt}>{dateTime(run.createdAt)}</time>
                      <span className="numeric">
                        {number(
                          Math.max(
                            0,
                            new Date(run.updatedAt).getTime() - new Date(run.createdAt).getTime(),
                          ),
                        )}{" "}
                        ms
                      </span>
                    </span>
                  </button>
                ))
              ) : (
                !resource.error && (
                  <EmptyState
                    icon={Activity}
                    title={resource.data?.items.length ? "没有匹配的执行" : "还没有执行记录"}
                    description={
                      resource.data?.items.length
                        ? "清除搜索或切换状态，查看其他执行。"
                        : "通过连接器发送一条消息，开始记录执行过程。"
                    }
                    action={
                      resource.data?.items.length ? (
                        <Button
                          onClick={() => {
                            setQuery("");
                            setFilter("all");
                          }}
                        >
                          清除筛选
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
            <RunDetail api={api} id={effectiveId} />
          ) : (
            <Section title="执行详情">
              <EmptyState
                icon={Clock3}
                title="等待一次执行"
                description="选择左侧记录，查看实际模型、阶段耗时和投递结果。"
              />
            </Section>
          )}
        </div>
      </div>
    </>
  );
}

function RunDetail({ api, id }: { api: ApiClient; id: string }) {
  const resource = useResource(
    useCallback(() => api.run(id), [api, id]),
    1500,
    { scope: api, key: `run:${id}` },
  );
  const run = resource.data;
  return (
    <Section
      title="执行详情"
      action={
        run ? <Badge tone={states[run.state].tone}>{states[run.state].label}</Badge> : undefined
      }
    >
      <div className="surface-body compact-stack" aria-busy={resource.loading}>
        {resource.error && <LoadError message={resource.error} retry={resource.refresh} />}{" "}
        {!run && resource.loading && <Skeleton rows={5} />}
        {run && (
          <>
            <dl className="run-facts">
              <div>
                <dt>Run ID</dt>
                <dd>
                  <code>{run.id}</code>
                </dd>
              </div>
              <div>
                <dt>实际模型</dt>
                <dd>{run.modelId ? <code>{run.modelId}</code> : "未调用模型"}</dd>
              </div>
              <div>
                <dt>创建时间</dt>
                <dd>{dateTime(run.createdAt)}</dd>
              </div>
              <div>
                <dt>记录跨度</dt>
                <dd className="numeric">
                  {number(
                    Math.max(
                      0,
                      new Date(run.updatedAt).getTime() - new Date(run.createdAt).getTime(),
                    ),
                  )}{" "}
                  ms
                </dd>
              </div>
            </dl>
            {run.error && (
              <Alert tone="danger" title="执行未完成">
                {run.error}
              </Alert>
            )}
            <div className="compact-stack">
              <h3>执行轨迹</h3>
              <ol className="trace-list">
                {run.trace.map((entry, index) => {
                  const previous = index === 0 ? run.createdAt : run.trace[index - 1]!.at;
                  return (
                    <li className="trace-event" key={`${run.id}-${index}`}>
                      {entry.stage === "delivery" && run.state === "done" ? (
                        <Check size={16} strokeWidth={1.75} aria-hidden="true" />
                      ) : (
                        <Circle size={16} strokeWidth={1.75} aria-hidden="true" />
                      )}
                      <div>
                        <div className="row spread">
                          <h3>{stages[entry.stage] ?? entry.stage}</h3>
                          <time>
                            +
                            {number(
                              Math.max(
                                0,
                                new Date(entry.at).getTime() - new Date(run.createdAt).getTime(),
                              ),
                            )}{" "}
                            ms
                          </time>
                        </div>
                        <p className="caption numeric">
                          距上一事件{" "}
                          {number(
                            Math.max(
                              0,
                              new Date(entry.at).getTime() - new Date(previous).getTime(),
                            ),
                          )}{" "}
                          ms
                        </p>
                        <details>
                          <summary>查看阶段数据</summary>
                          <pre>{entry.detail}</pre>
                        </details>
                      </div>
                    </li>
                  );
                })}
              </ol>
              {!run.trace.length && <p className="caption">执行已创建，等待阶段记录。</p>}
            </div>
            {run.output && (
              <div className="compact-stack">
                <h3>生成内容</h3>
                <pre className="code-output">{run.output}</pre>
              </div>
            )}
          </>
        )}
      </div>
    </Section>
  );
}
