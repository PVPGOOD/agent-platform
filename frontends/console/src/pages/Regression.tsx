import { useCallback, useEffect, useState } from "react";
import { Play, RefreshCw } from "lucide-react";
import type { ApiClient } from "@agent-platform/api-contracts";
import { ActionFeedback, PageHeader } from "../components/Layout.js";
import { Button } from "../components/ui/Button.js";
import { useAction } from "../hooks/useAction.js";
import { useResource } from "../hooks/useResource.js";
import { RegressionDetailView } from "./regression/RegressionDetailView.js";
import { RegressionListView } from "./regression/RegressionListView.js";

export function Regression({ api }: { api: ApiClient }) {
  const reportsRes = useResource(
    useCallback(() => api.regressionReports(), [api]),
    2500,
    { scope: api, key: "regression-reports" },
  );
  const catalogRes = useResource(
    useCallback(() => api.regressionCatalog(), [api]),
    undefined,
    { scope: api, key: "regression-catalog" },
  );
  const statusRes = useResource(
    useCallback(() => api.regressionStatus(), [api]),
    2500,
    { scope: api, key: "regression-status" },
  );

  const [openReportId, setOpenReportId] = useState<string | null>(null);
  const [showManualLauncher, setShowManualLauncher] = useState(false);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const runAction = useAction();

  const reports = reportsRes.data ?? [];
  const hasRunning = reports.some((r) => r.status === "running");
  const openSummary = openReportId ? (reports.find((r) => r.id === openReportId) ?? null) : null;
  const openIsRunning = openSummary?.status === "running";

  const detailRes = useResource(
    useCallback(async () => {
      if (!openReportId) return null;
      return api.regressionReport(openReportId);
    }, [api, openReportId]),
    openIsRunning ? 2000 : undefined,
    { scope: api, key: `regression-detail:${openReportId ?? "none"}` },
  );

  useEffect(() => {
    if (!hasRunning) return;
    const timer = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [hasRunning]);

  const runStatus = statusRes.data;
  const lastReportId = runStatus?.lastReportId ?? null;
  useEffect(() => {
    if (!runStatus?.running && lastReportId && !reports.some((r) => r.id === lastReportId)) {
      reportsRes.refresh();
    }
  }, [runStatus?.running, lastReportId, reports, reportsRes]);

  const startSuiteRun = async (suites: string[], transport: "qq" | "mock", concurrency: number) => {
    const res = await runAction.execute(
      () =>
        api.startRegressionRun({
          suites: suites as Parameters<ApiClient["startRegressionRun"]>[0]["suites"],
          transport,
          concurrency,
        }),
      "已启动回归任务，列表将自动刷新并可点进查看实时执行链路。",
    );
    if (res.ok) {
      statusRes.refresh();
      reportsRes.refresh();
    }
  };

  const startSingleScenario = async (scenarioId: string, transport: "qq" | "mock") => {
    const res = await runAction.execute(
      () =>
        api.startRegressionRun({
          scenarios: [scenarioId],
          transport,
          concurrency: 1,
        }),
      `已启动单题回归：${scenarioId}`,
    );
    if (res.ok) {
      statusRes.refresh();
      reportsRes.refresh();
    }
  };

  const stopRun = async () => {
    const res = await runAction.execute(() => api.stopRegressionRun(), "已发送停止信号。");
    if (res.ok) statusRes.refresh();
  };

  const deleteReport = async (id: string) => {
    const res = await runAction.execute(
      () => api.deleteRegressionReport(id),
      `已删除回归报告 ${id}。`,
    );
    if (res.ok) {
      if (openReportId === id) setOpenReportId(null);
      reportsRes.refresh();
    }
  };

  return (
    <>
      <PageHeader
        title="回归评测"
        action={
          <div className="row" style={{ gap: "var(--space-2)" }}>
            {!openReportId && (
              <Button variant="ghost" onClick={() => setShowManualLauncher((prev) => !prev)}>
                <Play size={15} strokeWidth={1.75} aria-hidden="true" />
                {showManualLauncher ? "收起手动发起" : "手动发起回归"}
              </Button>
            )}
            <Button
              variant="ghost"
              onClick={() => {
                reportsRes.refresh();
                catalogRes.refresh();
                statusRes.refresh();
                detailRes.refresh();
              }}
            >
              <RefreshCw size={16} strokeWidth={1.75} aria-hidden="true" />
              刷新
            </Button>
          </div>
        }
      />

      <div className="stack">
        {(runAction.error || runAction.success) && (
          <ActionFeedback error={runAction.error} success={runAction.success} />
        )}

        {openReportId ? (
          <RegressionDetailView
            api={api}
            reportId={openReportId}
            detail={detailRes.data}
            detailLoading={detailRes.loading}
            detailError={detailRes.error}
            onRetryDetail={detailRes.refresh}
            onBack={() => setOpenReportId(null)}
            nowMs={nowMs}
          />
        ) : (
          <RegressionListView
            reports={reports}
            reportsLoading={reportsRes.loading}
            reportsError={reportsRes.error}
            onRetryReports={reportsRes.refresh}
            catalog={catalogRes.data}
            runStatus={runStatus}
            showManualLauncher={showManualLauncher}
            nowMs={nowMs}
            actionPending={runAction.pending}
            onOpenReport={(id) => setOpenReportId(id)}
            onDeleteReport={(id) => void deleteReport(id)}
            onStartSuiteRun={(suites, transport, concurrency) =>
              void startSuiteRun(suites, transport, concurrency)
            }
            onStartSingleScenario={(scenarioId, transport) =>
              void startSingleScenario(scenarioId, transport)
            }
            onStopRun={() => void stopRun()}
          />
        )}
      </div>
    </>
  );
}
