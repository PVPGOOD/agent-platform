import { useMemo, useState } from "react";
import { Activity, ChevronRight, FlaskConical, Play, Square, Trash2 } from "lucide-react";
import type {
  RegressionCatalog,
  RegressionReportSummary,
  RegressionRunStatus,
} from "@agent-platform/api-contracts";
import { Section } from "../../components/Layout.js";
import { Button } from "../../components/ui/Button.js";
import { Badge, EmptyState, LoadError, Skeleton } from "../../components/ui/Feedback.js";
import { Select } from "../../components/ui/Select.js";
import { dateTime, formatDuration, formatPercent, formatTokens } from "../../lib/format.js";
import { fmtElapsed, reportProgressCount, SUITE_LABELS } from "./regression-helpers.js";

export function RegressionListView({
  reports,
  reportsLoading,
  reportsError,
  onRetryReports,
  catalog,
  runStatus,
  showManualLauncher,
  nowMs,
  actionPending,
  onOpenReport,
  onDeleteReport,
  onStartSuiteRun,
  onStartSingleScenario,
  onStopRun,
}: {
  reports: readonly RegressionReportSummary[];
  reportsLoading: boolean;
  reportsError: string | null;
  onRetryReports(): void;
  catalog: RegressionCatalog | null | undefined;
  runStatus: RegressionRunStatus | null | undefined;
  showManualLauncher: boolean;
  nowMs: number;
  actionPending: boolean;
  onOpenReport(id: string): void;
  onDeleteReport(id: string): void;
  onStartSuiteRun(suites: string[], transport: "qq" | "mock", concurrency: number): void;
  onStartSingleScenario(scenarioId: string, transport: "qq" | "mock"): void;
  onStopRun(): void;
}) {
  const [tab, setTab] = useState<"reports" | "catalog">("reports");
  const [runSuite, setRunSuite] = useState<string>("domains");
  const [runTransport, setRunTransport] = useState<"qq" | "mock">("qq");
  const [runConcurrency, setRunConcurrency] = useState<string>("2");
  const [catalogSuiteFilter, setCatalogSuiteFilter] = useState<string>("all");

  const suiteOptions = useMemo(() => {
    const suites = catalog?.suites ?? [
      "domains",
      "github",
      "basic",
      "agentic-bench",
      "research",
      "tools",
      "group",
      "memory",
      "persona",
      "skills",
      "leakage",
    ];
    return [
      { value: "all", label: SUITE_LABELS.all ?? "全部套件" },
      ...suites.map((s) => ({ value: s, label: SUITE_LABELS[s] ?? s })),
    ];
  }, [catalog]);

  const catalogScenarios = useMemo(() => {
    const all = catalog?.scenarios ?? [];
    if (catalogSuiteFilter === "all") return all;
    return all.filter((s) => s.suite === catalogSuiteFilter);
  }, [catalog, catalogSuiteFilter]);

  const runningCount = reports.filter((r) => r.status === "running").length;

  return (
    <div className="stack">
      {(showManualLauncher || runStatus?.running) && (
        <Section
          title="从控制台手动发起回归"
          description="外部 Agent 通常直接运行 corepack pnpm test:regression；如需从页面触发，也可在此启动。"
          action={
            runStatus?.running ? (
              <Badge tone="warning">控制台任务运行中</Badge>
            ) : runStatus?.available ? (
              <Badge tone="success">就绪</Badge>
            ) : (
              <Badge>仅源码开发环境可发起</Badge>
            )
          }
        >
          <div className="surface-body">
            <div className="regression-runbar">
              <Select
                label="目标套件"
                value={runSuite}
                onValueChange={setRunSuite}
                options={suiteOptions}
                disabled={!runStatus?.available || runStatus?.running}
              />
              <Select
                label="回归连接器"
                value={runTransport}
                onValueChange={(v) => setRunTransport(v as "qq" | "mock")}
                options={[
                  { value: "qq", label: "QQ 群聊夹具 (qq)" },
                  { value: "mock", label: "标准 Mock (mock)" },
                ]}
                disabled={!runStatus?.available || runStatus?.running}
              />
              <Select
                label="并发数"
                value={runConcurrency}
                onValueChange={setRunConcurrency}
                options={[
                  { value: "1", label: "1" },
                  { value: "2", label: "2" },
                  { value: "3", label: "3" },
                  { value: "4", label: "4" },
                  { value: "6", label: "6" },
                  { value: "8", label: "8" },
                ]}
                disabled={!runStatus?.available || runStatus?.running}
              />
              {runStatus?.running ? (
                <Button variant="danger" onClick={onStopRun} loading={actionPending}>
                  <Square size={15} strokeWidth={1.75} aria-hidden="true" />
                  停止回归
                </Button>
              ) : (
                <Button
                  variant="primary"
                  disabled={!runStatus?.available || actionPending}
                  loading={actionPending}
                  onClick={() =>
                    onStartSuiteRun([runSuite], runTransport, Number(runConcurrency) || 1)
                  }
                >
                  <Play size={15} strokeWidth={1.75} aria-hidden="true" />
                  运行回归
                </Button>
              )}
            </div>
            {runStatus && runStatus.logs.length > 0 && (
              <div className="regression-log-box" aria-live="polite">
                {runStatus.logs.join("\n")}
              </div>
            )}
          </div>
        </Section>
      )}

      <Section
        title={
          tab === "reports"
            ? `回归记录 (${reports.length})`
            : `场景题库 (${catalogScenarios.length})`
        }
        description={
          tab === "reports"
            ? "自动同步外部 Agent 与本地 CLI 回归进度；点击任意一条进入全宽实时执行链路详情。"
            : "按垂直领域与 GitHub 专项收束后的真实回归场景，支持单题运行。"
        }
        action={
          <div className="row" style={{ gap: "var(--space-2)" }}>
            {runningCount > 0 && (
              <Badge tone="warning">
                <Activity size={12} strokeWidth={1.75} aria-hidden="true" /> {runningCount} 个进行中
              </Badge>
            )}
            <div className="memory-tabs" role="tablist" aria-label="回归视图">
              <button
                type="button"
                role="tab"
                className="memory-tab"
                aria-selected={tab === "reports"}
                onClick={() => setTab("reports")}
              >
                回归记录
              </button>
              <button
                type="button"
                role="tab"
                className="memory-tab"
                aria-selected={tab === "catalog"}
                onClick={() => setTab("catalog")}
              >
                场景题库
              </button>
            </div>
          </div>
        }
      >
        {tab === "reports" ? (
          reportsError ? (
            <div className="surface-body">
              <LoadError message={reportsError} retry={onRetryReports} />
            </div>
          ) : reportsLoading && !reports.length ? (
            <div className="surface-body">
              <Skeleton rows={4} />
            </div>
          ) : reports.length === 0 ? (
            <div className="surface-body">
              <EmptyState
                icon={FlaskConical}
                title="暂无回归记录"
                description="外部 Agent 执行 corepack pnpm test:regression 或点击右上角「手动发起回归」后，记录会自动出现在这里。"
              />
            </div>
          ) : (
            <div className="regression-index-list">
              {reports.map((report) => {
                const isRunning = report.status === "running";
                const isInterrupted = report.status === "interrupted";
                const done = reportProgressCount(report);
                const pct =
                  report.totalPlanned > 0
                    ? Math.min(100, Math.round((done / report.totalPlanned) * 100))
                    : 0;
                return (
                  <div
                    key={report.id}
                    className={`regression-index-row ${isRunning ? "is-running" : ""}`}
                    role="button"
                    tabIndex={0}
                    onClick={() => onOpenReport(report.id)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" || e.key === " ") onOpenReport(report.id);
                    }}
                  >
                    <div className="regression-index-main">
                      <div className="row wrap" style={{ gap: "var(--space-2)" }}>
                        {isRunning && <span className="regression-live-dot" aria-hidden="true" />}
                        <strong className="numeric">{dateTime(report.createdAt)}</strong>
                        <code className="caption">{report.id}</code>
                        {isRunning ? (
                          <Badge tone="warning">
                            运行中 {done}/{report.totalPlanned} · {report.runningCount} 执行中
                          </Badge>
                        ) : isInterrupted ? (
                          <Badge tone="danger">
                            已中断 {done}/{report.totalPlanned}
                          </Badge>
                        ) : (
                          <Badge
                            tone={
                              report.failed === 0 && report.executionErrors === 0
                                ? "success"
                                : "danger"
                            }
                          >
                            {report.passed}/{report.total} 通过
                          </Badge>
                        )}
                        {report.pid && isRunning && <Badge>PID {report.pid}</Badge>}
                        {report.hasExecutionDb && <Badge tone="accent">实时执行链路</Badge>}
                      </div>

                      {isRunning && (
                        <div className="regression-progress-track" aria-label={`进度 ${pct}%`}>
                          <div className="regression-progress-fill" style={{ width: `${pct}%` }} />
                        </div>
                      )}

                      <div className="row wrap caption numeric" style={{ gap: "var(--space-3)" }}>
                        <span>连接器 {report.transport}</span>
                        <span>
                          Token {formatTokens(report.totalInputTokens)} /{" "}
                          {formatTokens(report.totalOutputTokens)}
                        </span>
                        <span>
                          缓存{" "}
                          {report.avgCacheHitRate != null
                            ? formatPercent(report.avgCacheHitRate)
                            : "—"}
                        </span>
                        <span>
                          用户等待{" "}
                          {report.avgFinalAnswerWaitMs != null
                            ? `首响 ${formatDuration(report.avgFirstVisibleWaitMs ?? undefined)} / 终答 ${formatDuration(report.avgFinalAnswerWaitMs)}`
                            : formatDuration(report.avgDeliveryMs ?? undefined)}
                        </span>
                        {report.maxFinalAnswerWaitMs != null && (
                          <span>峰值 {formatDuration(report.maxFinalAnswerWaitMs)}</span>
                        )}
                        {report.cacheAlertCount > 0 && <span>⚠ {report.cacheAlertCount} 预警</span>}
                        {isRunning && <span>已运行 {fmtElapsed(report.createdAt, nowMs)}</span>}
                      </div>
                    </div>

                    <div className="row" style={{ gap: "var(--space-1)", flexShrink: 0 }}>
                      {!isRunning && (
                        <Button
                          variant="ghost"
                          iconOnly
                          aria-label={`删除报告 ${report.id}`}
                          onClick={(e) => {
                            e.stopPropagation();
                            onDeleteReport(report.id);
                          }}
                        >
                          <Trash2 size={15} strokeWidth={1.75} aria-hidden="true" />
                        </Button>
                      )}
                      <ChevronRight size={16} strokeWidth={1.75} aria-hidden="true" />
                    </div>
                  </div>
                );
              })}
            </div>
          )
        ) : (
          <div>
            <div className="surface-body">
              <Select
                label="按套件筛选"
                value={catalogSuiteFilter}
                onValueChange={setCatalogSuiteFilter}
                options={suiteOptions}
              />
            </div>
            <div className="regression-catalog-grid">
              {catalogScenarios.map((scenario) => (
                <div className="regression-catalog-card" key={scenario.id}>
                  <div
                    className="row"
                    style={{ justifyContent: "space-between", gap: "var(--space-2)" }}
                  >
                    <code className="caption">{scenario.id}</code>
                    <div className="row" style={{ gap: "var(--space-1)" }}>
                      <Badge>{scenario.suite}</Badge>
                      {scenario.turnsCount > 1 && <Badge>{scenario.turnsCount} 轮</Badge>}
                    </div>
                  </div>
                  <p className="caption word-wrap">{scenario.prompt}</p>
                  <div className="row" style={{ justifyContent: "flex-end" }}>
                    <Button
                      variant="ghost"
                      disabled={!runStatus?.available || runStatus?.running}
                      onClick={() => onStartSingleScenario(scenario.id, runTransport)}
                    >
                      <Play size={13} strokeWidth={1.75} aria-hidden="true" />
                      单题运行
                    </Button>
                  </div>
                </div>
              ))}
            </div>
          </div>
        )}
      </Section>
    </div>
  );
}
