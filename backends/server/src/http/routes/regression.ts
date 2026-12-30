import { spawn, type ChildProcess } from "node:child_process";
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  unlinkSync,
} from "node:fs";
import { basename, join } from "node:path";
import { pathToFileURL } from "node:url";
import { z } from "zod";
import {
  executionViewSchema,
  regressionCatalogSchema,
  regressionReportDetailSchema,
  regressionReportSummarySchema,
  regressionRunRequestSchema,
  regressionRunStatusSchema,
  runViewSchema,
  type RegressionCatalog,
  type RegressionReportDetail,
  type RegressionReportSummary,
  type RegressionRunStatus,
} from "@agent-platform/api-contracts";
import { PlatformStore } from "@agent-platform/store";
import { projectRoot } from "../../config.js";
import { HttpError } from "../../errors.js";
import { buildExecutionViewFromStore, enrichRunsFromStore, type RouteContext } from "./shared.js";

const SAFE_REPORT_ID = /^[A-Za-z0-9._-]+\.json$/;
const SAFE_DB_FILE = /^[A-Za-z0-9._-]+\.sqlite$/;
const MAX_LOG_LINES = 160;

type RawRecord = Record<string, unknown>;

function asRecord(value: unknown): RawRecord {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as RawRecord) : {};
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function asNum(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function asStr(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

const STALE_RUNNING_MS = 10 * 60_000;

function isProcessAlive(pid: number | null): boolean {
  if (pid === null || !Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    return code === "EPERM";
  }
}

function resolveReportStatus(
  raw: RawRecord,
  pid: number | null,
  updatedAt: string | null,
): "running" | "done" | "interrupted" {
  const rawStatus = asStr(raw.status);
  if (rawStatus !== "running") return "done";
  if (pid !== null) {
    return isProcessAlive(pid) ? "running" : "interrupted";
  }
  if (updatedAt) {
    const ts = Date.parse(updatedAt);
    if (Number.isFinite(ts) && Date.now() - ts > STALE_RUNNING_MS) return "interrupted";
  }
  return "running";
}

function normalizeRunningScenarios(raw: unknown) {
  return asArray(raw).map((entry) => {
    const e = asRecord(entry);
    return {
      id: asStr(e.id) ?? "unknown",
      suite: asStr(e.suite) ?? "unknown",
      prompt: asStr(e.prompt) ?? "",
      startedAt: asStr(e.startedAt) ?? new Date(0).toISOString(),
      completedTurns: asNum(e.completedTurns) ?? 0,
      totalTurns: asNum(e.totalTurns) ?? 1,
      lastPhase: asStr(e.lastPhase),
      ...(asNum(e.toolCallsSoFar) !== null ? { toolCallsSoFar: asNum(e.toolCallsSoFar)! } : {}),
      ...(asNum(e.modelCallsSoFar) !== null ? { modelCallsSoFar: asNum(e.modelCallsSoFar)! } : {}),
    };
  });
}

function normalizePendingScenarios(raw: unknown) {
  return asArray(raw).map((entry) => {
    const e = asRecord(entry);
    return {
      id: asStr(e.id) ?? "unknown",
      suite: asStr(e.suite) ?? "unknown",
    };
  });
}

function normalizeScenarioResult(raw: unknown) {
  const r = asRecord(raw);
  const metrics = asRecord(r.metrics);
  const observations = asRecord(r.observations);
  const modelCalls = asArray(metrics.modelCalls);

  // Backward-compatible fallback for v1 reports that lacked `agentBreakdown` / `decisions`.
  const rawBreakdown = asArray(r.agentBreakdown);
  const agentBreakdown =
    rawBreakdown.length > 0
      ? rawBreakdown.map((entry) => {
          const e = asRecord(entry);
          return {
            agentId: asStr(e.agentId) ?? "unknown",
            modelCalls: asNum(e.modelCalls) ?? 0,
            toolCalls: asNum(e.toolCalls) ?? 0,
            inputTokens: asNum(e.inputTokens) ?? 0,
            outputTokens: asNum(e.outputTokens) ?? 0,
            cachedInputTokens: asNum(e.cachedInputTokens),
            cacheHitRate: asNum(e.cacheHitRate),
            durationMs: asNum(e.durationMs) ?? 0,
            ...(e.budget && typeof e.budget === "object" && !Array.isArray(e.budget)
              ? { budget: e.budget as Record<string, unknown> }
              : {}),
          };
        })
      : (() => {
          const map = new Map<
            string,
            {
              modelCalls: number;
              toolCalls: number;
              inputTokens: number;
              outputTokens: number;
              cached: number;
              measured: number;
              hasCached: boolean;
              durationMs: number;
            }
          >();
          const get = (agentId: string) => {
            let item = map.get(agentId);
            if (!item) {
              item = {
                modelCalls: 0,
                toolCalls: 0,
                inputTokens: 0,
                outputTokens: 0,
                cached: 0,
                measured: 0,
                hasCached: false,
                durationMs: 0,
              };
              map.set(agentId, item);
            }
            return item;
          };
          for (const mc of modelCalls) {
            const c = asRecord(mc);
            const item = get(asStr(c.agentId) ?? "chat.main");
            item.modelCalls++;
            item.durationMs += asNum(c.durationMs) ?? 0;
            const usage = asRecord(c.usage);
            const inp = asNum(usage.input) ?? 0;
            const out = asNum(usage.output) ?? 0;
            item.inputTokens += inp;
            item.outputTokens += out;
            const cached = asNum(usage.cachedInput);
            if (cached !== null) {
              item.hasCached = true;
              item.measured += inp;
              item.cached += cached;
            }
          }
          for (const t of asArray(r.tools)) {
            const tool = asRecord(t);
            get(asStr(tool.agentId) ?? "chat.main").toolCalls++;
          }
          return [...map.entries()].map(([agentId, s]) => ({
            agentId,
            modelCalls: s.modelCalls,
            toolCalls: s.toolCalls,
            inputTokens: s.inputTokens,
            outputTokens: s.outputTokens,
            cachedInputTokens: s.hasCached ? s.cached : null,
            cacheHitRate: s.measured > 0 ? Number((s.cached / s.measured).toFixed(4)) : null,
            durationMs: s.durationMs,
          }));
        })();

  const rawDecisions = asArray(r.decisions);
  const decisions =
    rawDecisions.length > 0
      ? rawDecisions.map((entry, idx) => {
          const e = asRecord(entry);
          const action = asStr(e.action);
          return {
            nodeId: asStr(e.nodeId) ?? `call-${idx + 1}`,
            agentId: asStr(e.agentId) ?? "chat.main",
            modelId: asStr(e.modelId),
            purpose: asStr(e.purpose),
            state: asStr(e.state) ?? "done",
            action: (action === "reply" ||
            action === "tool_calls" ||
            action === "dispatch" ||
            action === "failed"
              ? action
              : "reply") as "reply" | "tool_calls" | "dispatch" | "failed",
            requestedTools: asArray(e.requestedTools).filter(
              (v): v is string => typeof v === "string",
            ),
            ...(Array.isArray(e.dispatches)
              ? {
                  dispatches: e.dispatches.map((d) => {
                    const dr = asRecord(d);
                    return {
                      ...(asStr(dr.tier) ? { tier: asStr(dr.tier)! } : {}),
                      ...(asStr(dr.mode) ? { mode: asStr(dr.mode)! } : {}),
                      ...(dr.budget && typeof dr.budget === "object" && !Array.isArray(dr.budget)
                        ? { budget: dr.budget as Record<string, unknown> }
                        : {}),
                    };
                  }),
                }
              : {}),
            durationMs: asNum(e.durationMs),
            ttftMs: asNum(e.ttftMs),
            inputTokens: asNum(e.inputTokens),
            outputTokens: asNum(e.outputTokens),
            cachedInputTokens: asNum(e.cachedInputTokens),
            error: asStr(e.error),
          };
        })
      : modelCalls.map((mc, idx) => {
          const c = asRecord(mc);
          const usage = asRecord(c.usage);
          const state = asStr(c.state) ?? "done";
          return {
            nodeId: `call-${idx + 1}`,
            agentId: asStr(c.agentId) ?? "chat.main",
            modelId: asStr(c.modelId),
            purpose: asStr(c.purpose),
            state,
            action: (state === "failed" ? "failed" : "reply") as "reply" | "failed",
            requestedTools: [],
            durationMs: asNum(c.durationMs),
            ttftMs: asNum(c.ttftMs),
            inputTokens: asNum(usage.input),
            outputTokens: asNum(usage.output),
            cachedInputTokens: asNum(usage.cachedInput),
            error: asStr(c.error),
          };
        });

  return {
    id: asStr(r.id) ?? "unknown",
    suite: asStr(r.suite) ?? "unknown",
    agentId: asStr(r.agentId) ?? "chat.main",
    passed: Boolean(r.passed),
    failures: asArray(r.failures).filter((v): v is string => typeof v === "string"),
    runState: asStr(r.runState),
    runError: asStr(r.runError),
    answer: asStr(r.answer),
    finalModelId: asStr(r.finalModelId),
    guardEnabled: Boolean(r.guardEnabled),
    visibleTools: asArray(r.visibleTools).filter((v): v is string => typeof v === "string"),
    tools: asArray(r.tools).map((entry) => {
      const t = asRecord(entry);
      return {
        ...(asStr(t.agentId) ? { agentId: asStr(t.agentId)! } : {}),
        name: asStr(t.name) ?? "unknown",
        ...(asStr(t.kind) ? { kind: asStr(t.kind)! } : {}),
        state: asStr(t.state) ?? "done",
        error: asStr(t.error),
        durationMs: asNum(t.durationMs),
        guard: asStr(t.guard),
      };
    }),
    agentBreakdown,
    decisions,
    metrics: {
      deliveryMs: asNum(metrics.deliveryMs),
      agentMs: asNum(metrics.agentMs),
      firstModelTokenMs: asNum(metrics.firstModelTokenMs),
      inputTokens: asNum(metrics.inputTokens) ?? 0,
      outputTokens: asNum(metrics.outputTokens) ?? 0,
      outputTokensPerSec: asNum(metrics.outputTokensPerSec),
      cachedInputTokens: asNum(metrics.cachedInputTokens),
      cacheHitRate: asNum(metrics.cacheHitRate),
      ...(metrics.userWait && typeof metrics.userWait === "object"
        ? {
            userWait: {
              turnCount: asNum(asRecord(metrics.userWait).turnCount) ?? 0,
              avgFirstVisibleWaitMs: asNum(asRecord(metrics.userWait).avgFirstVisibleWaitMs),
              maxFirstVisibleWaitMs: asNum(asRecord(metrics.userWait).maxFirstVisibleWaitMs),
              avgFinalAnswerWaitMs: asNum(asRecord(metrics.userWait).avgFinalAnswerWaitMs),
              p95FinalAnswerWaitMs: asNum(asRecord(metrics.userWait).p95FinalAnswerWaitMs),
              maxFinalAnswerWaitMs: asNum(asRecord(metrics.userWait).maxFinalAnswerWaitMs),
              maxSilenceGapMs: asNum(asRecord(metrics.userWait).maxSilenceGapMs),
              totalFinalAnswerWaitMs: asNum(asRecord(metrics.userWait).totalFinalAnswerWaitMs) ?? 0,
            },
          }
        : {}),
    },
    cacheAlerts: asArray(r.cacheAlerts).map((entry) => {
      const a = asRecord(entry);
      return {
        code: asStr(a.code) ?? "CACHE",
        severity: asStr(a.severity) ?? "warn",
        title: asStr(a.title) ?? "",
        detail: asStr(a.detail) ?? "",
        ...(asStr(a.suggestion) ? { suggestion: asStr(a.suggestion)! } : {}),
        ...(asStr(a.scenarioId) ? { scenarioId: asStr(a.scenarioId)! } : {}),
      };
    }),
    failedSteps: asArray(observations.failedSteps).map((entry) => {
      const s = asRecord(entry);
      return {
        name: asStr(s.name) ?? "step",
        ...(asStr(s.kind) ? { kind: asStr(s.kind)! } : {}),
        error: asStr(s.error),
        durationMs: asNum(s.durationMs),
      };
    }),
    slowSteps: asArray(observations.slowSteps).map((entry) => {
      const s = asRecord(entry);
      return {
        name: asStr(s.name) ?? "step",
        ...(asStr(s.kind) ? { kind: asStr(s.kind)! } : {}),
        durationMs: asNum(s.durationMs),
      };
    }),
    turns: asArray(r.turns).map((entry) => {
      const t = asRecord(entry);
      const firstVisibleWaitMs = asNum(t.firstVisibleWaitMs);
      const finalAnswerWaitMs = asNum(t.finalAnswerWaitMs);
      const maxSilenceGapMs = asNum(t.maxSilenceGapMs);
      const visibleReplyCount = asNum(t.visibleReplyCount);
      return {
        runId: asStr(t.runId),
        expected: asStr(t.expected) ?? "reply",
        answer: asStr(t.answer),
        scene: asStr(t.scene),
        deliveryMs: asNum(t.deliveryMs),
        ...(firstVisibleWaitMs !== null ? { firstVisibleWaitMs } : {}),
        ...(finalAnswerWaitMs !== null ? { finalAnswerWaitMs } : {}),
        ...(maxSilenceGapMs !== null ? { maxSilenceGapMs } : {}),
        ...(visibleReplyCount !== null ? { visibleReplyCount } : {}),
        deliveryStates: asArray(t.deliveryStates).filter((v): v is string => typeof v === "string"),
        toolCount: asArray(t.tools).length,
        modelCallCount: asArray(t.modelCalls).length,
      };
    }),
  };
}

function resolveCompanionDbPath(
  regressionDir: string | undefined,
  reportId: string,
  raw?: RawRecord | null,
): string | null {
  if (!regressionDir || !SAFE_REPORT_ID.test(reportId)) return null;
  const declared = asStr(raw?.databaseFile);
  if (declared && SAFE_DB_FILE.test(declared)) {
    const candidate = join(regressionDir, declared);
    if (existsSync(candidate)) return candidate;
  }
  const fallback = join(regressionDir, `${reportId.slice(0, -5)}.sqlite`);
  return existsSync(fallback) ? fallback : null;
}

function withReadOnlyRegressionStore<T>(dbPath: string, fn: (store: PlatformStore) => T): T {
  const regStore = new PlatformStore(dbPath, { readOnly: true });
  try {
    return fn(regStore);
  } finally {
    regStore.close();
  }
}

function summarizeReport(
  id: string,
  raw: RawRecord,
  regressionDir?: string,
): RegressionReportSummary {
  const results = asArray(raw.results).map(normalizeScenarioResult);
  const blocked = asArray(raw.blocked);
  const executionErrors = asArray(raw.executionErrors);
  const binding = asRecord(raw.binding);
  const pid = asNum(raw.pid);
  const createdAt = asStr(raw.createdAt) ?? new Date(0).toISOString();
  const updatedAt = asStr(raw.updatedAt);
  const status = resolveReportStatus(raw, pid, updatedAt);
  const runningScenarios =
    status === "running" ? normalizeRunningScenarios(raw.runningScenarios) : [];
  const pendingScenarios =
    status === "running" ? normalizePendingScenarios(raw.pendingScenarios) : [];
  const totalPlanned =
    asNum(raw.totalPlanned) ??
    Math.max(
      results.length + blocked.length + executionErrors.length,
      results.length +
        blocked.length +
        executionErrors.length +
        runningScenarios.length +
        pendingScenarios.length,
    );
  const passed = results.filter((r) => r.passed).length;
  const failed = results.length - passed;
  let totalInputTokens = 0;
  let totalOutputTokens = 0;
  const cacheRates: number[] = [];
  const deliveryTimes: number[] = [];
  const firstVisibleWaits: number[] = [];
  const finalAnswerWaits: number[] = [];
  const maxFinalWaits: number[] = [];
  let cacheAlertCount = 0;
  for (const r of results) {
    totalInputTokens += r.metrics.inputTokens;
    totalOutputTokens += r.metrics.outputTokens;
    if (r.metrics.cacheHitRate !== null) cacheRates.push(r.metrics.cacheHitRate);
    if (r.metrics.deliveryMs !== null) deliveryTimes.push(r.metrics.deliveryMs);
    const uw = r.metrics.userWait;
    if (uw?.avgFirstVisibleWaitMs != null) firstVisibleWaits.push(uw.avgFirstVisibleWaitMs);
    if (uw?.avgFinalAnswerWaitMs != null) finalAnswerWaits.push(uw.avgFinalAnswerWaitMs);
    if (uw?.maxFinalAnswerWaitMs != null) maxFinalWaits.push(uw.maxFinalAnswerWaitMs);
    cacheAlertCount += r.cacheAlerts.length;
  }
  const topAlerts = asArray(raw.cacheAlerts).length;
  return {
    id,
    createdAt,
    updatedAt,
    status,
    pid,
    hasExecutionDb: Boolean(resolveCompanionDbPath(regressionDir, id, raw)),
    version: asNum(raw.version) ?? 1,
    transport: asStr(raw.transport) ?? "qq",
    modelIds: asArray(binding.modelIds).filter((v): v is string => typeof v === "string"),
    totalPlanned,
    total: results.length,
    runningCount: runningScenarios.length,
    passed,
    failed,
    blocked: blocked.length,
    executionErrors: executionErrors.length,
    totalInputTokens,
    totalOutputTokens,
    avgCacheHitRate: cacheRates.length
      ? Number((cacheRates.reduce((a, b) => a + b, 0) / cacheRates.length).toFixed(4))
      : null,
    avgDeliveryMs: deliveryTimes.length
      ? Math.round(deliveryTimes.reduce((a, b) => a + b, 0) / deliveryTimes.length)
      : null,
    avgFirstVisibleWaitMs: firstVisibleWaits.length
      ? Math.round(firstVisibleWaits.reduce((a, b) => a + b, 0) / firstVisibleWaits.length)
      : null,
    avgFinalAnswerWaitMs: finalAnswerWaits.length
      ? Math.round(finalAnswerWaits.reduce((a, b) => a + b, 0) / finalAnswerWaits.length)
      : null,
    maxFinalAnswerWaitMs: maxFinalWaits.length ? Math.max(...maxFinalWaits) : null,
    cacheAlertCount: Math.max(cacheAlertCount, topAlerts),
  };
}

function parseReportDetail(
  id: string,
  raw: RawRecord,
  regressionDir?: string,
): RegressionReportDetail {
  const summary = summarizeReport(id, raw, regressionDir);
  const results = asArray(raw.results).map(normalizeScenarioResult);
  return {
    ...summary,
    runningScenarios:
      summary.status === "running" ? normalizeRunningScenarios(raw.runningScenarios) : [],
    pendingScenarios:
      summary.status === "running" ? normalizePendingScenarios(raw.pendingScenarios) : [],
    agentBindings: asArray(raw.agentBindings).map((entry) => {
      const b = asRecord(entry);
      return {
        id: asStr(b.id) ?? "unknown",
        revision: asNum(b.revision) ?? 1,
        models: asArray(b.models).filter((v): v is string => typeof v === "string"),
      };
    }),
    mcpAssignments: asArray(raw.mcpAssignments).map((entry) => {
      const m = asRecord(entry);
      return {
        agentId: asStr(m.agentId) ?? "unknown",
        revision: asNum(m.revision) ?? 1,
        availableToolIds: asArray(m.availableToolIds).filter(
          (v): v is string => typeof v === "string",
        ),
      };
    }),
    results,
    blockedItems: asArray(raw.blocked).map((entry) => {
      const b = asRecord(entry);
      return {
        id: asStr(b.id) ?? "unknown",
        agentId: asStr(b.agentId) ?? "chat.main",
        reason: asStr(b.reason) ?? "",
      };
    }),
    executionErrorItems: asArray(raw.executionErrors).map((entry) => {
      const e = asRecord(entry);
      return {
        id: asStr(e.id) ?? "unknown",
        reason: asStr(e.reason) ?? "",
      };
    }),
    cacheAlerts: asArray(raw.cacheAlerts).map((entry) => {
      const a = asRecord(entry);
      return {
        code: asStr(a.code) ?? "CACHE",
        severity: asStr(a.severity) ?? "warn",
        title: asStr(a.title) ?? "",
        detail: asStr(a.detail) ?? "",
        ...(asStr(a.suggestion) ? { suggestion: asStr(a.suggestion)! } : {}),
        ...(asStr(a.scenarioId) ? { scenarioId: asStr(a.scenarioId)! } : {}),
      };
    }),
  };
}

function readJsonFile(path: string): RawRecord | null {
  try {
    return asRecord(JSON.parse(readFileSync(path, "utf8")));
  } catch {
    return null;
  }
}

export function registerRegressionRoutes({
  route,
  id,
  deps: { regressionDir, configuration },
}: RouteContext): void {
  const runnerScript = join(projectRoot, "tests/regression/run.ts");
  const scenariosModulePath = join(projectRoot, "tests/regression/scenarios.ts");
  const available = existsSync(runnerScript);

  let activeChild: ChildProcess | null = null;
  let activeLogPath: string | null = null;
  let activePid: number | null = null;
  const runState: Omit<RegressionRunStatus, "available"> = {
    running: false,
    startedAt: null,
    endedAt: null,
    targetSummary: null,
    lastExitCode: null,
    lastReportId: null,
    logs: [],
  };

  const readLogTail = (logPath: string | null): string[] => {
    if (!logPath || !existsSync(logPath)) return [];
    try {
      return readFileSync(logPath, "utf8")
        .split(/\r?\n/)
        .map((line) => line.trimEnd())
        .filter(Boolean)
        .slice(-MAX_LOG_LINES);
    } catch {
      return [];
    }
  };

  const findLiveRunningReport = (): {
    fileId: string;
    pid: number | null;
    createdAt: string | null;
    logPath: string;
  } | null => {
    if (!regressionDir || !existsSync(regressionDir)) return null;
    const candidates: {
      fileId: string;
      pid: number | null;
      createdAt: string | null;
      logPath: string;
    }[] = [];
    for (const fileName of readdirSync(regressionDir)) {
      if (!SAFE_REPORT_ID.test(fileName)) continue;
      const parsed = readJsonFile(join(regressionDir, fileName));
      if (!parsed) continue;
      const pid = asNum(parsed.pid);
      const status = resolveReportStatus(parsed, pid, asStr(parsed.updatedAt));
      if (status !== "running") continue;
      candidates.push({
        fileId: fileName,
        pid,
        createdAt: asStr(parsed.createdAt),
        logPath: join(regressionDir, `${fileName.slice(0, -5)}.log`),
      });
    }
    candidates.sort((a, b) => (b.createdAt ?? "").localeCompare(a.createdAt ?? ""));
    return candidates[0] ?? null;
  };

  const statusSnapshot = (): RegressionRunStatus => {
    const fileLogs = readLogTail(activeLogPath);
    if (runState.running && activePid !== null && !isProcessAlive(activePid)) {
      runState.running = false;
      runState.endedAt ??= new Date().toISOString();
      activePid = null;
      activeChild = null;
    }
    if (!runState.running) {
      const live = findLiveRunningReport();
      if (live) {
        const recoveredLogs = readLogTail(live.logPath);
        return {
          available,
          running: true,
          startedAt: live.createdAt,
          endedAt: null,
          targetSummary: runState.targetSummary ?? `后台运行中 (${live.fileId})`,
          lastExitCode: null,
          lastReportId: live.fileId,
          logs: recoveredLogs.length ? recoveredLogs : [...runState.logs],
        };
      }
    }
    return {
      available,
      running: runState.running,
      startedAt: runState.startedAt,
      endedAt: runState.endedAt,
      targetSummary: runState.targetSummary,
      lastExitCode: runState.lastExitCode,
      lastReportId: runState.lastReportId,
      logs: fileLogs.length ? fileLogs : [...runState.logs],
    };
  };

  route("GET", "/regression/reports", z.array(regressionReportSummarySchema), () => {
    if (!regressionDir || !existsSync(regressionDir)) return [];
    const summaries: RegressionReportSummary[] = [];
    for (const fileName of readdirSync(regressionDir)) {
      if (!SAFE_REPORT_ID.test(fileName)) continue;
      const parsed = readJsonFile(join(regressionDir, fileName));
      if (!parsed || !Array.isArray(parsed.results)) continue;
      summaries.push(summarizeReport(fileName, parsed, regressionDir));
    }
    return summaries.sort((a, b) => {
      const aRunning = a.status === "running" ? 0 : 1;
      const bRunning = b.status === "running" ? 0 : 1;
      if (aRunning !== bRunning) return aRunning - bRunning;
      return b.createdAt.localeCompare(a.createdAt);
    });
  });

  route("GET", "/regression/reports/:id", regressionReportDetailSchema, (request) => {
    const fileId = id(request);
    if (!SAFE_REPORT_ID.test(fileId) || !regressionDir) {
      throw new HttpError(404, "REPORT_NOT_FOUND", "回归报告不存在");
    }
    const fullPath = join(regressionDir, fileId);
    if (!existsSync(fullPath)) {
      throw new HttpError(404, "REPORT_NOT_FOUND", "回归报告不存在");
    }
    const parsed = readJsonFile(fullPath);
    if (!parsed || !Array.isArray(parsed.results)) {
      throw new HttpError(400, "INVALID_REPORT", "回归报告格式无效");
    }
    return parseReportDetail(fileId, parsed, regressionDir);
  });

  route("GET", "/regression/reports/:id/runs", z.array(runViewSchema), (request) => {
    const fileId = id(request);
    if (!SAFE_REPORT_ID.test(fileId) || !regressionDir) {
      throw new HttpError(404, "REPORT_NOT_FOUND", "回归报告不存在");
    }
    const fullPath = join(regressionDir, fileId);
    const parsed = existsSync(fullPath) ? readJsonFile(fullPath) : null;
    const dbPath = resolveCompanionDbPath(regressionDir, fileId, parsed);
    if (!dbPath) return [];
    try {
      return withReadOnlyRegressionStore(dbPath, (regStore) =>
        enrichRunsFromStore(regStore, configuration, regStore.runs.list()),
      );
    } catch {
      return [];
    }
  });

  route("GET", "/regression/reports/:id/runs/:runId", runViewSchema, (request) => {
    const params = z
      .object({ id: z.string().min(1), runId: z.string().min(1) })
      .parse(request.params);
    if (!SAFE_REPORT_ID.test(params.id) || !regressionDir) {
      throw new HttpError(404, "REPORT_NOT_FOUND", "回归报告不存在");
    }
    const parsed = readJsonFile(join(regressionDir, params.id));
    const dbPath = resolveCompanionDbPath(regressionDir, params.id, parsed);
    if (!dbPath) throw new HttpError(404, "NOT_FOUND", "该报告无伴随执行记录库");
    return withReadOnlyRegressionStore(dbPath, (regStore) => {
      const run = regStore.runs.get(params.runId);
      if (!run) throw new HttpError(404, "NOT_FOUND", "Run 不存在");
      return enrichRunsFromStore(regStore, configuration, [run])[0]!;
    });
  });

  route("GET", "/regression/reports/:id/runs/:runId/execution", executionViewSchema, (request) => {
    const params = z
      .object({ id: z.string().min(1), runId: z.string().min(1) })
      .parse(request.params);
    if (!SAFE_REPORT_ID.test(params.id) || !regressionDir) {
      throw new HttpError(404, "REPORT_NOT_FOUND", "回归报告不存在");
    }
    const parsed = readJsonFile(join(regressionDir, params.id));
    const dbPath = resolveCompanionDbPath(regressionDir, params.id, parsed);
    if (!dbPath) throw new HttpError(404, "NOT_FOUND", "该报告无伴随执行记录库");
    return withReadOnlyRegressionStore(dbPath, (regStore) =>
      buildExecutionViewFromStore(regStore, params.runId),
    );
  });

  route(
    "DELETE",
    "/regression/reports/:id",
    z.object({ deleted: z.boolean(), id: z.string() }),
    (request) => {
      const fileId = id(request);
      if (!SAFE_REPORT_ID.test(fileId) || !regressionDir) {
        throw new HttpError(404, "REPORT_NOT_FOUND", "回归报告不存在");
      }
      const fullPath = join(regressionDir, fileId);
      if (!existsSync(fullPath)) {
        throw new HttpError(404, "REPORT_NOT_FOUND", "回归报告不存在");
      }
      unlinkSync(fullPath);
      const stem = fullPath.slice(0, -5);
      for (const suffix of [".sqlite", ".sqlite-wal", ".sqlite-shm", ".log"]) {
        if (existsSync(`${stem}${suffix}`)) {
          try {
            unlinkSync(`${stem}${suffix}`);
          } catch {
            // Ignore companion file cleanup errors if locked.
          }
        }
      }
      return { deleted: true, id: fileId };
    },
  );

  let catalogCache: RegressionCatalog | null = null;
  route("GET", "/regression/catalog", regressionCatalogSchema, async () => {
    if (!available || !existsSync(scenariosModulePath)) {
      return { available: false, suites: [], scenarios: [] };
    }
    if (catalogCache) return catalogCache;
    try {
      const mod = (await import(pathToFileURL(scenariosModulePath).href)) as {
        scenarios?: ReadonlyArray<{
          id: string;
          suite: string;
          agentId: string;
          prompt: string;
          turns?: readonly unknown[];
          basic?: boolean;
          checkPersona?: boolean;
        }>;
      };
      const items = (mod.scenarios ?? []).map((s) => ({
        id: s.id,
        suite: s.suite,
        agentId: s.agentId,
        prompt: s.prompt,
        turnsCount: s.turns?.length ?? 1,
        basic: Boolean(s.basic),
        checkPersona: Boolean(s.checkPersona),
      }));
      const suites = [...new Set(items.map((item) => item.suite))];
      catalogCache = { available: true, suites, scenarios: items };
      return catalogCache;
    } catch {
      return { available, suites: [], scenarios: [] };
    }
  });

  route("GET", "/regression/status", regressionRunStatusSchema, () => statusSnapshot());

  route(
    "POST",
    "/regression/run",
    regressionRunStatusSchema,
    (request) => {
      if (!available) {
        throw new HttpError(400, "REGRESSION_UNAVAILABLE", "当前部署环境未包含回归测试脚本");
      }
      const currentStatus = statusSnapshot();
      if (currentStatus.running) {
        throw new HttpError(409, "REGRESSION_RUNNING", "已有回归任务正在运行，请等待完成或先停止");
      }
      const input = regressionRunRequestSchema.parse(request.body ?? {});
      const startedIso = new Date().toISOString();
      const reportFileName = `${startedIso.replace(/[:.]/g, "-")}-${crypto.randomUUID().slice(0, 8)}.json`;
      const targetDir = regressionDir ?? join(projectRoot, ".data/regression");
      mkdirSync(targetDir, { recursive: true });
      const reportOutputPath = join(targetDir, reportFileName);
      const logOutputPath = join(targetDir, `${reportFileName.slice(0, -5)}.log`);

      const args = [
        "--use-system-ca",
        "--conditions=development",
        "--import",
        "tsx",
        runnerScript,
        "--transport",
        input.transport,
        "--concurrency",
        String(input.concurrency),
        "--output",
        reportOutputPath,
      ];
      const summaryParts: string[] = [];
      for (const suite of input.suites ?? []) {
        args.push("--suite", suite);
        summaryParts.push(`suite:${suite}`);
      }
      for (const scenario of input.scenarios ?? []) {
        args.push("--scenario", scenario);
        summaryParts.push(scenario);
      }
      if (!summaryParts.length) summaryParts.push("suite:basic");

      runState.running = true;
      runState.startedAt = startedIso;
      runState.endedAt = null;
      runState.targetSummary = `${summaryParts.join(", ")} (${input.transport}, c=${input.concurrency})`;
      runState.lastExitCode = null;
      runState.lastReportId = reportFileName;
      runState.logs = [`启动回归：${runState.targetSummary}`];
      activeLogPath = logOutputPath;

      const logFd = openSync(logOutputPath, "a");
      let child: ChildProcess;
      try {
        // Spawn detached so server hot-reloads (dev-watch) never terminate or orphan an active regression.
        child = spawn(process.execPath, args, {
          cwd: projectRoot,
          env: process.env,
          detached: true,
          stdio: ["ignore", logFd, logFd],
          windowsHide: true,
        });
      } finally {
        closeSync(logFd);
      }
      child.unref();
      activeChild = child;
      activePid = child.pid ?? null;
      child.on("close", (code) => {
        if (activeChild === child) {
          activeChild = null;
          activePid = null;
        }
        runState.running = false;
        runState.endedAt = new Date().toISOString();
        runState.lastExitCode = code ?? 1;
        runState.logs = [
          ...readLogTail(logOutputPath),
          `回归进程结束（退出码 ${runState.lastExitCode}）`,
        ].slice(-MAX_LOG_LINES);
      });
      child.on("error", (err) => {
        if (activeChild === child) {
          activeChild = null;
          activePid = null;
        }
        runState.running = false;
        runState.endedAt = new Date().toISOString();
        runState.lastExitCode = 1;
        runState.logs = [...runState.logs, `启动失败：${err.message}`].slice(-MAX_LOG_LINES);
      });

      return statusSnapshot();
    },
    regressionRunRequestSchema,
  );

  route("POST", "/regression/stop", regressionRunStatusSchema, () => {
    const live = findLiveRunningReport();
    const targetPid = activePid ?? activeChild?.pid ?? live?.pid ?? null;
    if (activeChild) {
      activeChild.kill();
    } else if (targetPid !== null && isProcessAlive(targetPid)) {
      try {
        process.kill(targetPid);
      } catch {
        // Ignore if already exited.
      }
    }
    runState.logs = [...runState.logs, "已发送停止信号"].slice(-MAX_LOG_LINES);
    return statusSnapshot();
  });
}
