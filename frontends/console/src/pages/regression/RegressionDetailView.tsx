import { useCallback, useMemo, useState } from "react";
import {
  AlertTriangle,
  ArrowLeft,
  CheckCircle2,
  Clock,
  Clock3,
  FlaskConical,
  XCircle,
} from "lucide-react";
import type {
  ApiClient,
  RegressionReportDetail,
  RegressionScenarioResult,
  RunView,
} from "@agent-platform/api-contracts";
import { Section } from "../../components/Layout.js";
import { Button } from "../../components/ui/Button.js";
import { Badge, EmptyState, LoadError, Skeleton } from "../../components/ui/Feedback.js";
import { Input } from "../../components/ui/Fields.js";
import { Select } from "../../components/ui/Select.js";
import { useResource } from "../../hooks/useResource.js";
import { dateTime, formatDuration, formatPercent, formatTokens } from "../../lib/format.js";
import { ExecutionInspector } from "../workbench/ExecutionInspector.js";
import { fmtBudget, fmtElapsed, reportProgressCount, RUN_STATES } from "./regression-helpers.js";

interface ScenarioListEntry {
  id: string;
  suite: string;
  kind: "running" | "done" | "pending";
  passed?: boolean;
  result?: RegressionScenarioResult;
  live?: RegressionReportDetail["runningScenarios"][number];
}

export function RegressionDetailView({
  api,
  reportId,
  detail,
  detailLoading,
  detailError,
  onRetryDetail,
  onBack,
  nowMs,
}: {
  api: ApiClient;
  reportId: string;
  detail: RegressionReportDetail | null | undefined;
  detailLoading: boolean;
  detailError: string | null;
  onRetryDetail(): void;
  onBack(): void;
  nowMs: number;
}) {
  const isRunning = detail?.status === "running";
  const runsRes = useResource(
    useCallback(() => api.regressionReportRuns(reportId), [api, reportId]),
    isRunning ? 2000 : undefined,
    { scope: api, key: `regression-runs:${reportId}` },
  );

  const [selectedScenarioId, setSelectedScenarioId] = useState<string>("");
  const [selectedRunId, setSelectedRunId] = useState<string>("");
  const [statusFilter, setStatusFilter] = useState<"all" | "running" | "failed" | "passed">("all");
  const [searchText, setSearchText] = useState("");

  const allRuns = runsRes.data ?? [];
  const runsByScenario = useMemo(() => {
    const map = new Map<string, RunView[]>();
    for (const run of allRuns) {
      const name = run.conversationName?.trim();
      if (!name) continue;
      // Conversation names look like `测试群 · <scenarioId>` (and optional ` 前置 N`).
      const baseId = name.replace(/^[^·]+·\s*/, "").replace(/\s+前置\s+\d+$/, "");
      const list = map.get(baseId) ?? [];
      list.push(run);
      map.set(baseId, list);
    }
    for (const list of map.values()) {
      list.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    }
    return map;
  }, [allRuns]);

  const scenarioEntries = useMemo<ScenarioListEntry[]>(() => {
    if (!detail) return [];
    const list: ScenarioListEntry[] = [];
    const seen = new Set<string>();
    for (const live of detail.runningScenarios) {
      seen.add(live.id);
      list.push({ id: live.id, suite: live.suite, kind: "running", live });
    }
    for (const result of detail.results) {
      if (seen.has(result.id)) continue;
      seen.add(result.id);
      list.push({
        id: result.id,
        suite: result.suite,
        kind: "done",
        passed: result.passed,
        result,
      });
    }
    for (const pending of detail.pendingScenarios) {
      if (seen.has(pending.id)) continue;
      seen.add(pending.id);
      list.push({ id: pending.id, suite: pending.suite, kind: "pending" });
    }
    const q = searchText.trim().toLowerCase();
    return list.filter((entry) => {
      if (statusFilter === "running" && entry.kind !== "running") return false;
      if (statusFilter === "failed" && !(entry.kind === "done" && !entry.passed)) return false;
      if (statusFilter === "passed" && !(entry.kind === "done" && entry.passed)) return false;
      if (q && !entry.id.toLowerCase().includes(q) && !entry.suite.toLowerCase().includes(q)) {
        return false;
      }
      return true;
    });
  }, [detail, statusFilter, searchText]);

  const activeEntry =
    scenarioEntries.find((e) => e.id === selectedScenarioId) ?? scenarioEntries[0] ?? null;

  // Build ordered turn runs for the active scenario (live SQLite runs first, fallback to report turns).
  const activeScenarioRuns = useMemo<Array<{ label: string; runId: string; run?: RunView }>>(() => {
    if (!activeEntry) return [];
    const liveRuns = runsByScenario.get(activeEntry.id) ?? [];
    if (liveRuns.length > 0) {
      return liveRuns.map((run, idx) => ({
        label: `第 ${idx + 1} 轮`,
        runId: run.id,
        run,
      }));
    }
    const turns = activeEntry.result?.turns ?? [];
    return turns
      .map((t, idx) => (t.runId ? { label: `第 ${idx + 1} 轮`, runId: t.runId } : null))
      .filter((v): v is { label: string; runId: string } => Boolean(v));
  }, [activeEntry, runsByScenario]);

  const effectiveRunId = activeScenarioRuns.some((r) => r.runId === selectedRunId)
    ? selectedRunId
    : (activeScenarioRuns[activeScenarioRuns.length - 1]?.runId ?? "");

  const loadRegressionRun = useCallback(
    async (runId: string) => {
      const [execution, run] = await Promise.all([
        api.regressionReportRunExecution(reportId, runId),
        api.regressionReportRun(reportId, runId),
      ]);
      return { execution, run };
    },
    [api, reportId],
  );

  if (detailError) {
    return (
      <Section title="加载回归详情失败">
        <div className="surface-body">
          <LoadError message={detailError} retry={onRetryDetail} />
        </div>
      </Section>
    );
  }
  if (!detail || (detailLoading && !detail)) {
    return (
      <Section title="加载回归详情">
        <div className="surface-body">
          <Skeleton rows={6} />
        </div>
      </Section>
    );
  }

  const doneCount = reportProgressCount(detail);

  return (
    <div className="compact-stack">
      <div className="regression-detail-topbar">
        <div className="row wrap" style={{ gap: "var(--space-2)" }}>
          <Button variant="ghost" onClick={onBack}>
            <ArrowLeft size={15} strokeWidth={1.75} aria-hidden="true" />
            返回列表
          </Button>
          <strong className="numeric">{dateTime(detail.createdAt)}</strong>
          <code className="caption">{detail.id}</code>
          {detail.status === "running" ? (
            <Badge tone="warning">
              运行中 {doneCount}/{detail.totalPlanned} · {detail.runningCount} 执行中
            </Badge>
          ) : detail.status === "interrupted" ? (
            <Badge tone="danger">
              已中断 {doneCount}/{detail.totalPlanned}
            </Badge>
          ) : (
            <Badge
              tone={detail.failed === 0 && detail.executionErrors === 0 ? "success" : "danger"}
            >
              {detail.passed}/{detail.total} 通过
            </Badge>
          )}
        </div>
        <div className="row wrap caption numeric" style={{ gap: "var(--space-3)" }}>
          <span>
            Token {formatTokens(detail.totalInputTokens)} / {formatTokens(detail.totalOutputTokens)}
          </span>
          <span>
            缓存 {detail.avgCacheHitRate != null ? formatPercent(detail.avgCacheHitRate) : "—"}
          </span>
          <span>
            用户等待{" "}
            {detail.avgFinalAnswerWaitMs != null
              ? `首响 ${formatDuration(detail.avgFirstVisibleWaitMs ?? undefined)} / 终答 ${formatDuration(detail.avgFinalAnswerWaitMs)}`
              : formatDuration(detail.avgDeliveryMs ?? undefined)}
          </span>
          {detail.maxFinalAnswerWaitMs != null && (
            <span>峰值 {formatDuration(detail.maxFinalAnswerWaitMs)}</span>
          )}
          {detail.cacheAlertCount > 0 && <span>⚠ {detail.cacheAlertCount} 预警</span>}
          {isRunning && <span>已运行 {fmtElapsed(detail.createdAt, nowMs)}</span>}
        </div>
      </div>

      {detail.executionErrorItems.length > 0 && (
        <div className="regression-alert-list">
          {detail.executionErrorItems.map((err) => (
            <div className="regression-alert" key={err.id}>
              <strong>执行异常 {err.id}</strong>：{err.reason}
            </div>
          ))}
        </div>
      )}

      <div className="regression-detail-grid">
        <Section
          title={`题目列表 (${scenarioEntries.length}/${detail.totalPlanned})`}
          description={
            isRunning
              ? "点击任意进行中或已完成题目查看实时执行链路"
              : "点击题目查看原生执行链路与断言"
          }
        >
          <div className="regression-scenario-filter">
            <Select
              label="状态"
              value={statusFilter}
              onValueChange={(v) => setStatusFilter(v as typeof statusFilter)}
              options={[
                { value: "all", label: "全部" },
                { value: "running", label: "进行中" },
                { value: "failed", label: "失败" },
                { value: "passed", label: "通过" },
              ]}
            />
            <Input
              label="筛选题目"
              value={searchText}
              placeholder="ID / 套件"
              onChange={(e) => setSearchText(e.target.value)}
            />
          </div>
          <div className="run-list">
            {scenarioEntries.length === 0 ? (
              <div className="surface-body">
                <EmptyState icon={FlaskConical} title="无匹配题目" description="调整筛选条件。" />
              </div>
            ) : (
              scenarioEntries.map((entry) => {
                const liveRuns = runsByScenario.get(entry.id) ?? [];
                const active = activeEntry?.id === entry.id;
                return (
                  <button
                    key={entry.id}
                    type="button"
                    className="run-select"
                    aria-pressed={active}
                    onClick={() => {
                      setSelectedScenarioId(entry.id);
                      setSelectedRunId("");
                    }}
                  >
                    <span className="row spread run-select-head">
                      <span className="row" style={{ gap: "var(--space-1)", minWidth: 0 }}>
                        {entry.kind === "running" ? (
                          <span className="regression-live-dot" aria-hidden="true" />
                        ) : entry.kind === "done" ? (
                          entry.passed ? (
                            <CheckCircle2
                              size={14}
                              strokeWidth={1.75}
                              style={{ color: "var(--success)", flexShrink: 0 }}
                              aria-hidden="true"
                            />
                          ) : (
                            <XCircle
                              size={14}
                              strokeWidth={1.75}
                              style={{ color: "var(--danger)", flexShrink: 0 }}
                              aria-hidden="true"
                            />
                          )
                        ) : (
                          <Clock size={13} strokeWidth={1.75} aria-hidden="true" />
                        )}
                        <span className="run-select-title">{entry.id}</span>
                      </span>
                      <Badge>{entry.suite}</Badge>
                    </span>
                    <span className="run-select-metrics caption numeric">
                      {entry.kind === "running" && entry.live ? (
                        <>
                          <span>
                            轮次 {entry.live.completedTurns}/{entry.live.totalTurns}
                          </span>
                          <span>{fmtElapsed(entry.live.startedAt, nowMs)}</span>
                          {liveRuns.length > 0 && <span>{liveRuns.length} 条执行</span>}
                        </>
                      ) : entry.kind === "done" && entry.result ? (
                        <>
                          <span>
                            {formatTokens(entry.result.metrics.inputTokens)}/
                            {formatTokens(entry.result.metrics.outputTokens)}
                          </span>
                          <span>
                            {entry.result.metrics.userWait?.avgFinalAnswerWaitMs != null
                              ? `等 ${formatDuration(entry.result.metrics.userWait.avgFirstVisibleWaitMs ?? undefined)}/${formatDuration(entry.result.metrics.userWait.avgFinalAnswerWaitMs)}`
                              : formatDuration(entry.result.metrics.deliveryMs ?? undefined)}
                          </span>
                          {entry.result.cacheAlerts.length > 0 && (
                            <span>⚠ {entry.result.cacheAlerts.length}</span>
                          )}
                        </>
                      ) : (
                        <span>排队等待执行</span>
                      )}
                    </span>
                  </button>
                );
              })
            )}
          </div>
        </Section>

        <div className="compact-stack" style={{ minWidth: 0 }}>
          {!activeEntry ? (
            <Section title="执行链路">
              <EmptyState
                icon={Clock3}
                title="选择左侧题目"
                description="点击左侧任意题目查看该题的实时执行链路、Subagent 派发与断言结果。"
              />
            </Section>
          ) : (
            <>
              <div className="regression-scenario-summary">
                <div
                  className="row wrap"
                  style={{ justifyContent: "space-between", gap: "var(--space-2)" }}
                >
                  <div className="row wrap" style={{ gap: "var(--space-2)" }}>
                    <code>{activeEntry.id}</code>
                    <Badge>{activeEntry.suite}</Badge>
                    {activeEntry.kind === "running" && activeEntry.live && (
                      <Badge tone="warning">
                        进行中 · 轮次 {activeEntry.live.completedTurns}/
                        {activeEntry.live.totalTurns} ·{" "}
                        {fmtElapsed(activeEntry.live.startedAt, nowMs)}
                      </Badge>
                    )}
                    {activeEntry.kind === "done" && activeEntry.result && (
                      <Badge tone={activeEntry.result.passed ? "success" : "danger"}>
                        {activeEntry.result.passed ? "通过" : "失败"}
                      </Badge>
                    )}
                    {activeEntry.result && activeEntry.result.cacheAlerts.length > 0 && (
                      <Badge tone="warning">
                        <AlertTriangle size={12} strokeWidth={1.75} aria-hidden="true" />{" "}
                        {activeEntry.result.cacheAlerts.length} 缓存预警
                      </Badge>
                    )}
                  </div>

                  {activeScenarioRuns.length > 0 && (
                    <div className="memory-tabs" role="tablist" aria-label="对话轮次">
                      {activeScenarioRuns.map((entry) => (
                        <button
                          key={entry.runId}
                          type="button"
                          role="tab"
                          className="memory-tab"
                          aria-selected={entry.runId === effectiveRunId}
                          onClick={() => setSelectedRunId(entry.runId)}
                        >
                          {entry.label}
                          {entry.run && entry.run.state !== "done"
                            ? ` · ${RUN_STATES[entry.run.state].label}`
                            : ""}
                        </button>
                      ))}
                    </div>
                  )}
                </div>

                {activeEntry.result && activeEntry.result.failures.length > 0 && (
                  <div className="regression-alert-list">
                    {activeEntry.result.failures.map((f, idx) => (
                      <div className="regression-alert" key={idx}>
                        <strong style={{ color: "var(--danger)" }}>失败：</strong>
                        {f}
                      </div>
                    ))}
                  </div>
                )}

                {activeEntry.result && activeEntry.result.cacheAlerts.length > 0 && (
                  <div className="regression-alert-list">
                    {activeEntry.result.cacheAlerts.map((a, idx) => (
                      <div className="regression-alert" key={idx}>
                        <strong>
                          [{a.code}] {a.title}
                        </strong>
                        ：{a.detail}
                        {a.suggestion ? `（建议：${a.suggestion}）` : ""}
                      </div>
                    ))}
                  </div>
                )}

                {activeEntry.result && activeEntry.result.metrics.userWait && (
                  <div className="regression-budget-strip caption numeric">
                    <span className="regression-budget-pill">
                      <code>外部用户等待</code>
                      <span>{activeEntry.result.metrics.userWait.turnCount} 轮</span>
                      <span>
                        均首响{" "}
                        {formatDuration(
                          activeEntry.result.metrics.userWait.avgFirstVisibleWaitMs ?? undefined,
                        )}
                      </span>
                      <span>
                        均终答{" "}
                        {formatDuration(
                          activeEntry.result.metrics.userWait.avgFinalAnswerWaitMs ?? undefined,
                        )}
                      </span>
                      <span>
                        峰值终答{" "}
                        {formatDuration(
                          activeEntry.result.metrics.userWait.maxFinalAnswerWaitMs ?? undefined,
                        )}
                      </span>
                      <span>
                        最大静默{" "}
                        {formatDuration(
                          activeEntry.result.metrics.userWait.maxSilenceGapMs ?? undefined,
                        )}
                      </span>
                    </span>
                    {activeEntry.result.turns
                      .filter((t) => t.expected === "reply")
                      .map((t, idx) => (
                        <span key={t.runId ?? idx} className="regression-budget-pill">
                          <code>R{idx + 1}</code>
                          <span>
                            首响 {formatDuration(t.firstVisibleWaitMs ?? t.deliveryMs ?? undefined)}
                          </span>
                          <span>
                            终答 {formatDuration(t.finalAnswerWaitMs ?? t.deliveryMs ?? undefined)}
                          </span>
                          {t.visibleReplyCount != null && t.visibleReplyCount > 1 && (
                            <span>{t.visibleReplyCount} 条</span>
                          )}
                        </span>
                      ))}
                  </div>
                )}

                {activeEntry.result && activeEntry.result.agentBreakdown.length > 0 && (
                  <div className="regression-budget-strip caption numeric">
                    {activeEntry.result.agentBreakdown.map((b) => (
                      <span key={b.agentId} className="regression-budget-pill">
                        <code>{b.agentId}</code>
                        <span>{fmtBudget(b.budget)}</span>
                        <span>
                          {formatTokens(b.inputTokens)}/{formatTokens(b.outputTokens)}
                        </span>
                        <span>{b.cacheHitRate != null ? formatPercent(b.cacheHitRate) : "—"}</span>
                        <span>{formatDuration(b.durationMs)}</span>
                      </span>
                    ))}
                  </div>
                )}
              </div>

              {detail.hasExecutionDb && effectiveRunId ? (
                <ExecutionInspector
                  api={api}
                  runId={effectiveRunId}
                  mode="panel"
                  loadRun={loadRegressionRun}
                  cacheKey={`reg:${reportId}`}
                />
              ) : (
                <Section title="执行链路">
                  <div className="surface-body">
                    <EmptyState
                      icon={Clock3}
                      title={
                        activeEntry.kind === "pending"
                          ? "该题尚未开始执行"
                          : detail.hasExecutionDb
                            ? "等待该题的首条执行记录…"
                            : "该历史报告未保留伴随执行库"
                      }
                      description={
                        activeEntry.result?.answer
                          ? activeEntry.result.answer.slice(0, 280)
                          : "执行开始后会自动在此实时呈现原生执行链路。"
                      }
                    />
                  </div>
                </Section>
              )}
            </>
          )}
        </div>
      </div>
    </div>
  );
}
