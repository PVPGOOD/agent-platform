import { existsSync, statSync } from "node:fs";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { configureSkillsOverlay } from "@agent-platform/domains";
import type { CacheAlert, CacheAlertOptions } from "@agent-platform/models";
import { projectRoot } from "../../backends/server/src/config.js";
import { withRegressionEnvironment, type RegressionSandboxMode } from "./environment.js";
import { compare } from "./report.js";
import { runScenario } from "./run-scenario.js";
import { regressionSuites, type RegressionSuite } from "./scenario.js";
import { scenarios } from "./scenarios.js";
import { executionObservations } from "./trace.js";

type Result = Awaited<ReturnType<typeof runScenario>>;
interface RunningScenarioEntry {
  id: string;
  suite: string;
  prompt: string;
  startedAt: string;
  completedTurns: number;
  totalTurns: number;
  lastPhase: string;
  toolCallsSoFar: number;
  modelCallsSoFar: number;
}
interface Report {
  version: 2;
  status: "running" | "done";
  pid: number;
  createdAt: string;
  updatedAt: string;
  transport: "qq" | "mock";
  databaseFile?: string;
  totalPlanned: number;
  runningScenarios: RunningScenarioEntry[];
  pendingScenarios: { id: string; suite: string }[];
  agentBindings?: { id: string; revision: number; models: string[] }[];
  mcpAssignments?: { agentId: string; revision: number; availableToolIds: string[] }[];
  binding: { agentId: string; revision: number; modelIds: string[] };
  slowStepMs?: number;
  cacheAlerts?: (CacheAlert & { scenarioId: string })[];
  results: (Result & {
    observations?: ReturnType<typeof executionObservations>;
    comparison?: ReturnType<typeof compare>;
  })[];
  executionErrors?: { id: string; reason: string }[];
  blocked: { id: string; agentId: string; reason: string }[];
}

async function main() {
  const { values } = parseArgs({
    options: {
      list: { type: "boolean" },
      suite: { type: "string", multiple: true },
      scenario: { type: "string", multiple: true },
      concurrency: { type: "string" },
      baseline: { type: "string" },
      output: { type: "string" },
      transport: { type: "string", default: "qq" },
      model: { type: "string" },
      "slow-step-ms": { type: "string", default: "10000" },
      "warn-cache-below": { type: "string", default: "60" },
      "max-scenario-tokens": { type: "string" },
      "strict-cache": { type: "boolean" },
      "skills-dir": { type: "string" },
      "mcp-catalog": { type: "string" },
      "source-data-dir": { type: "string" },
      "sandbox-mode": { type: "string", default: "auto" },
    },
  });
  const sourceDataDir = values["source-data-dir"]?.trim()
    ? resolve(values["source-data-dir"].trim())
    : process.env.REGRESSION_SOURCE_DATA_DIR?.trim()
      ? resolve(process.env.REGRESSION_SOURCE_DATA_DIR.trim())
      : undefined;
  const extensionsDataRoot = sourceDataDir ?? join(projectRoot, ".data");
  if (values["skills-dir"]) {
    const resolvedSkills = resolve(values["skills-dir"]);
    process.env.EXTENSIONS_SKILLS_DIR = resolvedSkills;
    configureSkillsOverlay({ localDir: resolvedSkills });
  } else {
    const defaultSkillsPack = join(extensionsDataRoot, "extensions/skills/current/skills");
    if (existsSync(defaultSkillsPack)) {
      configureSkillsOverlay({ packDir: defaultSkillsPack });
    }
  }
  if (values["mcp-catalog"]) {
    let resolvedCatalog = resolve(values["mcp-catalog"]);
    if (existsSync(resolvedCatalog) && statSync(resolvedCatalog).isDirectory()) {
      resolvedCatalog = join(resolvedCatalog, "catalog.json");
    }
    process.env.EXTENSIONS_MCP_CATALOG = resolvedCatalog;
  } else {
    const defaultMcpCatalog = join(extensionsDataRoot, "extensions/mcp/current/mcp/catalog.json");
    if (existsSync(defaultMcpCatalog)) {
      process.env.EXTENSIONS_MCP_CATALOG = defaultMcpCatalog;
    }
  }
  const sandboxMode = values["sandbox-mode"];
  if (sandboxMode !== "auto" && sandboxMode !== "host" && sandboxMode !== "docker") {
    throw new Error("--sandbox-mode 可选 auto、host 或 docker");
  }
  const concurrency = Math.max(1, Math.min(8, Number.parseInt(values.concurrency ?? "1", 10) || 1));
  if (values.list) {
    for (const scenario of scenarios) {
      console.log(`${scenario.id}\t${scenario.suite}\t${scenario.agentId}`);
    }
    return;
  }
  const byScenario = values.scenario?.map((id) => {
    const scenario = scenarios.find((entry) => entry.id === id);
    if (!scenario) throw new Error(`未知场景：${id}`);
    return scenario;
  });
  const bySuite = values.suite?.flatMap((name) => {
    if (name === "all") return [...scenarios];
    if (!regressionSuites.includes(name as RegressionSuite))
      throw new Error(`未知套件：${name}（可选：${[...regressionSuites, "all"].join(" / ")}）`);
    return scenarios.filter((entry) => entry.suite === name);
  });
  const selected =
    byScenario || bySuite
      ? [...new Map([...(bySuite ?? []), ...(byScenario ?? [])].map((s) => [s.id, s])).values()]
      : scenarios.filter((scenario) => scenario.basic);
  const transport = values.transport;
  if (transport !== "qq" && transport !== "mock") throw new Error("--transport 可选 qq 或 mock");
  const slowStepMs = Number(values["slow-step-ms"]);
  if (!Number.isSafeInteger(slowStepMs) || slowStepMs < 1)
    throw new Error("--slow-step-ms 必须是正整数（毫秒）");
  const warnCacheBelowPct = Number(values["warn-cache-below"]);
  if (!Number.isFinite(warnCacheBelowPct) || warnCacheBelowPct < 0 || warnCacheBelowPct > 100)
    throw new Error("--warn-cache-below 必须在 0–100 之间");
  const maxScenarioTokens = values["max-scenario-tokens"]
    ? Number(values["max-scenario-tokens"])
    : undefined;
  if (
    maxScenarioTokens !== undefined &&
    (!Number.isSafeInteger(maxScenarioTokens) || maxScenarioTokens < 1)
  )
    throw new Error("--max-scenario-tokens 必须是正整数");
  const strictCache = Boolean(values["strict-cache"]);
  const cacheAlertOptions: CacheAlertOptions = {
    minCacheHitRate: warnCacheBelowPct / 100,
    ...(maxScenarioTokens !== undefined ? { maxScenarioTokens } : {}),
  };

  const baseline = values.baseline
    ? (JSON.parse(await readFile(values.baseline, "utf8")) as Report)
    : null;
  if (baseline && !Array.isArray(baseline.results)) throw new Error("基线文件不是受支持的回归报告");

  const createdAt = new Date().toISOString();
  const outputPath = resolve(
    values.output ??
      join(
        projectRoot,
        `.data/regression/${createdAt.replace(/[:.]/g, "-")}-${crypto.randomUUID().slice(0, 8)}.json`,
      ),
  );
  const companionDbPath = outputPath.endsWith(".json")
    ? `${outputPath.slice(0, -5)}.sqlite`
    : `${outputPath}.sqlite`;
  const databaseFile = basename(companionDbPath);

  await withRegressionEnvironment(
    transport,
    async (environment) => {
      const { application: active, api } = environment;
      const guardEnabled = active.configuration.guardEnabled();
      const [configuredAgent] = active.configuration.agents();
      if (!configuredAgent || selected.some(({ agentId }) => agentId !== configuredAgent.id))
        throw new Error("场景指定的 Agent 不是当前连接器可路由的主 Agent");
      let agent = configuredAgent;
      if (values.model) {
        const models = active.configuration.models();
        const exact = models.find(({ id }) => id === values.model);
        const matches = exact
          ? [exact]
          : models.filter(({ remoteModelId }) => remoteModelId === values.model);
        if (matches.length !== 1)
          throw new Error("--model 必须匹配一个已保存的模型；有重名时请使用平台模型 ID");
        agent = active.configuration.bind(agent.id, { ...agent.binding, models: [matches[0]!.id] });
      }
      const candidates = active.configuration
        .router()
        .options(active.configuration.agent().purpose);
      if (!candidates.length || candidates[0]?.provider.simulated)
        throw new Error("当前主 Agent 首个可用模型不是实际供应商模型，请先在调试台调整绑定");

      const memoryCandidates = active.configuration.router().options("memory", "system.memory");
      const hasRealMemoryModel =
        memoryCandidates.length > 0 && !memoryCandidates[0]?.provider.simulated;

      await mkdir(dirname(outputPath), { recursive: true });

      const runningMap = new Map<string, RunningScenarioEntry>();
      const pendingSet = new Set(selected.map((s) => s.id));
      const report: Report = {
        version: 2,
        status: "running",
        pid: process.pid,
        createdAt,
        updatedAt: createdAt,
        transport,
        databaseFile,
        totalPlanned: selected.length,
        runningScenarios: [],
        pendingScenarios: selected.map((s) => ({ id: s.id, suite: s.suite })),
        binding: {
          agentId: agent.id,
          revision: agent.binding.revision,
          modelIds: agent.binding.models,
        },
        results: [],
        blocked: [],
        slowStepMs,
      };
      const executionErrors: NonNullable<Report["executionErrors"]> = [];
      const [catalog, fastCatalog, heavyCatalog] = await Promise.all([
        api.agentMcp(agent.id),
        api.agentMcp("worker.fast"),
        api.agentMcp("worker.heavy"),
      ]);
      report.agentBindings = active.configuration.agents().map(({ id, binding }) => ({
        id,
        revision: binding.revision,
        models: binding.models,
      }));
      report.mcpAssignments = [
        { agentId: agent.id, catalog },
        { agentId: "worker.fast", catalog: fastCatalog },
        { agentId: "worker.heavy", catalog: heavyCatalog },
      ].map(({ agentId, catalog: assignment }) => ({
        agentId,
        revision: assignment.revision,
        availableToolIds: assignment.tools
          .filter(({ id, available }) => available && assignment.toolIds.includes(id))
          .map(({ id }) => id)
          .sort(),
      }));

      const orderedResults: (Report["results"][number] | undefined)[] = Array.from({
        length: selected.length,
      });

      let writeChain = Promise.resolve();
      const flushReport = (finalStatus: "running" | "done" = "running") => {
        report.status = finalStatus;
        report.updatedAt = new Date().toISOString();
        report.runningScenarios = [...runningMap.values()];
        report.pendingScenarios = selected
          .filter((s) => pendingSet.has(s.id))
          .map((s) => ({ id: s.id, suite: s.suite }));
        report.results = orderedResults.filter((r): r is NonNullable<typeof r> => r !== undefined);
        const allAlerts = report.results.flatMap((r) =>
          (r.cacheAlerts ?? []).map((alert) => ({ scenarioId: r.id, ...alert })),
        );
        if (allAlerts.length) report.cacheAlerts = allAlerts;
        else delete report.cacheAlerts;
        if (executionErrors.length) report.executionErrors = [...executionErrors];
        const payload = JSON.stringify(report, null, 2);
        const tmpPath = `${outputPath}.${crypto.randomUUID().slice(0, 8)}.tmp`;
        writeChain = writeChain
          .then(async () => {
            await writeFile(tmpPath, payload, { mode: 0o600 });
            await rename(tmpPath, outputPath);
          })
          .catch(() => {});
        return writeChain;
      };

      await flushReport("running");
      console.log(`Live report: ${outputPath}`);

      let nextIndex = 0;
      const executeScenario = async (scenarioIndex: number) => {
        const scenario = selected[scenarioIndex]!;
        pendingSet.delete(scenario.id);
        const reason =
          scenario.requireGuard && !guardEnabled
            ? "未启用工具守卫"
            : scenario.requireMemoryModel && !hasRealMemoryModel
              ? "未给 system.memory 绑定真实模型"
              : undefined;
        if (reason) {
          report.blocked.push({ id: scenario.id, agentId: scenario.agentId, reason });
          console.log(`BLOCKED ${scenario.id}  ${reason}`);
          void flushReport("running");
          return;
        }
        const liveEntry: RunningScenarioEntry = {
          id: scenario.id,
          suite: scenario.suite,
          prompt: scenario.prompt.slice(0, 240),
          startedAt: new Date().toISOString(),
          completedTurns: 0,
          totalTurns: scenario.turns?.length ?? 1,
          lastPhase: "初始化场景",
          toolCallsSoFar: 0,
          modelCallsSoFar: 0,
        };
        runningMap.set(scenario.id, liveEntry);
        void flushReport("running");
        try {
          const result = await runScenario(
            scenario,
            environment,
            guardEnabled,
            cacheAlertOptions,
            strictCache,
            (progress) => {
              liveEntry.completedTurns = progress.completedTurns;
              liveEntry.totalTurns = progress.totalTurns;
              liveEntry.lastPhase = progress.lastPhase;
              liveEntry.toolCallsSoFar = progress.toolCallsSoFar;
              liveEntry.modelCallsSoFar = progress.modelCallsSoFar;
              void flushReport("running");
            },
          );
          const observations = executionObservations(result.turns, slowStepMs);
          const previous = baseline?.results.find(({ id }) => id === scenario.id);
          const sameConfig =
            !baseline ||
            (baseline.transport === report.transport &&
              JSON.stringify(baseline.agentBindings ?? baseline.binding) ===
                JSON.stringify(report.agentBindings ?? report.binding) &&
              JSON.stringify(baseline.mcpAssignments ?? []) ===
                JSON.stringify(report.mcpAssignments ?? []));
          const comparison = previous ? compare(result, previous, sameConfig) : undefined;
          orderedResults[scenarioIndex] = {
            ...result,
            observations,
            ...(comparison ? { comparison } : {}),
          };
          const tps =
            result.metrics.outputTokensPerSec !== null
              ? ` ${result.metrics.outputTokensPerSec} tok/s`
              : "";
          const cacheStr =
            result.metrics.cacheHitRate !== null
              ? ` cache=${Math.round(result.metrics.cacheHitRate * 100)}%`
              : "";
          const wait = result.metrics.userWait;
          const waitStr =
            wait && (wait.avgFirstVisibleWaitMs !== null || wait.avgFinalAnswerWaitMs !== null)
              ? `  userWait=first:${wait.avgFirstVisibleWaitMs ?? "?"}ms/final:${wait.avgFinalAnswerWaitMs ?? "?"}ms(max:${wait.maxFinalAnswerWaitMs ?? "?"}ms,gap:${wait.maxSilenceGapMs ?? "?"}ms)`
              : "";
          const delta = comparison?.comparable
            ? `  Δwait=${comparison.finalAnswerWaitDeltaMs ?? comparison.deliveryDeltaMs ?? "?"}ms`
            : comparison
              ? `  baseline=${comparison.behavior ?? "mismatch"} (不可比)`
              : "";
          console.log(
            `${result.passed ? "PASS" : "FAIL"} ${result.id}  delivery=${result.metrics.deliveryMs ?? "?"}ms${waitStr}  ttft=${result.metrics.firstModelTokenMs ?? "?"}ms  tokens=${result.metrics.inputTokens}/${result.metrics.outputTokens}${tps}${cacheStr}${delta}`,
          );
          if (!result.passed) console.log(`  ${result.failures.join("；")}`);
          if (result.cacheAlerts?.length) {
            for (const alert of result.cacheAlerts) {
              console.log(`  [${alert.severity.toUpperCase()} CACHE:${alert.code}] ${alert.title}`);
            }
          }
          if (observations.slowSteps.length) {
            console.log(
              `  慢步骤: ${observations.slowSteps.map(({ name, durationMs }) => `${name} ${durationMs}ms`).join("，")}`,
            );
          }
        } finally {
          runningMap.delete(scenario.id);
          void flushReport("running");
        }
      };

      const workers = Array.from({ length: Math.min(concurrency, selected.length) }, async () => {
        while (true) {
          const current = nextIndex++;
          if (current >= selected.length) break;
          const scenario = selected[current]!;
          try {
            await executeScenario(current);
          } catch (error) {
            runningMap.delete(scenario.id);
            const reason = error instanceof Error ? error.message : String(error);
            executionErrors.push({ id: scenario.id, reason });
            console.log(`ERROR ${scenario.id}  ${reason}`);
            void flushReport("running");
          }
        }
      });
      await Promise.all(workers);
      await flushReport("done");
      console.log(`Report: ${outputPath}`);
      const passed = report.results.filter((entry) => entry.passed).length;
      const failed = report.results.length - passed + executionErrors.length;
      console.log(`Summary: ${passed} passed, ${failed} failed, ${report.blocked.length} blocked`);
      if (failed) process.exitCode = 1;
      else if (report.blocked.length) process.exitCode = 2;
    },
    {
      databasePath: companionDbPath,
      ...(sourceDataDir ? { sourceDataDir } : {}),
      sandboxMode: sandboxMode as RegressionSandboxMode,
    },
  );
}

main()
  .then(() => {
    // Exit promptly after RegressionEnvironment cleanup finishes so idle HTTP proxy keep-alive
    // sockets never hold the regression CLI open after printing Summary.
    process.exit(process.exitCode ?? 0);
  })
  .catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  });
