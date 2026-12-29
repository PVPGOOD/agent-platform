import { withRegressionEnvironment } from "./environment.js";
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { configureSkillsOverlay } from "@agent-platform/domains";
import type { CacheAlert, CacheAlertOptions } from "@agent-platform/models";
import { projectRoot } from "../../backends/server/src/config.js";
import { compare } from "./report.js";
import { runScenario } from "./run-scenario.js";
import { regressionSuites, type RegressionSuite } from "./scenario.js";
import { scenarios } from "./scenarios.js";
import { parseToolMappings, resolveTool } from "./tools.js";
import { executionObservations } from "./trace.js";

type Result = Awaited<ReturnType<typeof runScenario>>;
interface Report {
  version: 1;
  createdAt: string;
  withMcp: boolean;
  transport?: "qq" | "mock";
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
      "with-mcp": { type: "boolean" },
      "without-mcp": { type: "boolean" },
      transport: { type: "string", default: "qq" },
      tool: { type: "string", multiple: true },
      model: { type: "string" },
      "slow-step-ms": { type: "string", default: "10000" },
      "warn-cache-below": { type: "string", default: "60" },
      "max-scenario-tokens": { type: "string", default: "120000" },
      "strict-cache": { type: "boolean" },
      "skills-dir": { type: "string" },
      "mcp-catalog": { type: "string" },
    },
  });
  if (values["skills-dir"]) {
    const resolvedSkills = resolve(values["skills-dir"]);
    process.env.EXTENSIONS_SKILLS_DIR = resolvedSkills;
    configureSkillsOverlay({ localDir: resolvedSkills });
  } else {
    const defaultSkillsPack = join(projectRoot, ".data/extensions/skills/current/skills");
    if (existsSync(defaultSkillsPack)) {
      configureSkillsOverlay({ packDir: defaultSkillsPack });
    }
  }
  if (values["mcp-catalog"]) {
    process.env.EXTENSIONS_MCP_CATALOG = resolve(values["mcp-catalog"]);
  } else {
    const defaultMcpCatalog = join(projectRoot, ".data/extensions/mcp/current/mcp");
    if (existsSync(defaultMcpCatalog)) {
      process.env.EXTENSIONS_MCP_CATALOG = defaultMcpCatalog;
    }
  }
  const concurrency = Math.max(1, Math.min(4, Number.parseInt(values.concurrency ?? "1", 10) || 1));
  if (values.list) {
    for (const scenario of scenarios)
      console.log(
        `${scenario.id}\t${scenario.suite}\t${scenario.agentId}${scenario.expectedSamplingTier ? `\ttier=${scenario.expectedSamplingTier}` : ""}`,
      );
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
  if (values["with-mcp"] && values["without-mcp"])
    throw new Error("不能同时指定 --with-mcp 和 --without-mcp");
  const withMcp = !values["without-mcp"];
  const slowStepMs = Number(values["slow-step-ms"]);
  if (!Number.isSafeInteger(slowStepMs) || slowStepMs < 1)
    throw new Error("--slow-step-ms 必须是正整数（毫秒）");
  const warnCacheBelowPct = Number(values["warn-cache-below"]);
  if (!Number.isFinite(warnCacheBelowPct) || warnCacheBelowPct < 0 || warnCacheBelowPct > 100)
    throw new Error("--warn-cache-below 必须在 0–100 之间");
  const maxScenarioTokens = Number(values["max-scenario-tokens"]);
  if (!Number.isSafeInteger(maxScenarioTokens) || maxScenarioTokens < 1)
    throw new Error("--max-scenario-tokens 必须是正整数");
  const strictCache = Boolean(values["strict-cache"]);
  const cacheAlertOptions: CacheAlertOptions = {
    minCacheHitRate: warnCacheBelowPct / 100,
    maxScenarioTokens,
  };
  const mappings = parseToolMappings(values.tool ?? []);
  if (mappings.size && !withMcp) throw new Error("--tool 需要同时启用 --with-mcp");
  const baseline = values.baseline
    ? (JSON.parse(await readFile(values.baseline, "utf8")) as Report)
    : null;
  if (baseline && (baseline.version !== 1 || !Array.isArray(baseline.results)))
    throw new Error("基线文件不是受支持的回归报告");
  await withRegressionEnvironment(transport, withMcp, async (environment) => {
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
    const candidates = active.configuration.router().options(active.configuration.agent().purpose);
    if (!candidates.length || candidates[0]?.provider.simulated)
      throw new Error("当前主 Agent 首个可用模型不是实际供应商模型，请先在调试台调整绑定");

    const memoryCandidates = active.configuration.router().options("memory", "system.memory");
    const hasRealMemoryModel =
      memoryCandidates.length > 0 && !memoryCandidates[0]?.provider.simulated;

    const report: Report = {
      version: 1,
      createdAt: new Date().toISOString(),
      withMcp,
      transport,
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
    const catalog = report.withMcp ? await api.agentMcp(agent.id) : null;
    const fastCatalog = report.withMcp ? await api.agentMcp("worker.fast") : null;
    const heavyCatalog = report.withMcp ? await api.agentMcp("worker.heavy") : null;
    report.agentBindings = active.configuration.agents().map(({ id, binding }) => ({
      id,
      revision: binding.revision,
      models: binding.models,
    }));
    report.mcpAssignments = [
      { agentId: agent.id, catalog },
      { agentId: "worker.fast", catalog: fastCatalog },
      { agentId: "worker.heavy", catalog: heavyCatalog },
    ].flatMap(({ agentId, catalog: assignment }) =>
      assignment
        ? [
            {
              agentId,
              revision: assignment.revision,
              availableToolIds: assignment.tools
                .filter(({ id, available }) => available && assignment.toolIds.includes(id))
                .map(({ id }) => id)
                .sort(),
            },
          ]
        : [],
    );
    const orderedResults: (Report["results"][number] | undefined)[] = Array.from({
      length: selected.length,
    });
    let nextIndex = 0;
    const executeScenario = async (scenarioIndex: number) => {
      const scenario = selected[scenarioIndex]!;
      const capabilityCatalog =
        scenario.capability === "sandbox"
          ? (heavyCatalog ?? fastCatalog ?? catalog)
          : scenario.capability
            ? (fastCatalog ?? heavyCatalog ?? catalog)
            : catalog;
      const capabilityAgentId =
        scenario.capability === "sandbox"
          ? "worker.heavy"
          : scenario.capability
            ? "worker.fast"
            : scenario.agentId;
      const target = scenario.capability
        ? resolveTool(scenario.capability, capabilityAgentId, mappings, capabilityCatalog)
        : undefined;
      const missing = scenario.research
        ? [
            {
              id: "worker.fast",
              tools: [scenario.research.discoveryTool],
              catalog: fastCatalog,
            },
            { id: "worker.fast", tools: scenario.research.digTools, catalog: fastCatalog },
          ].filter(
            ({ tools, catalog }) =>
              !catalog?.tools.some(
                ({ id, available }) =>
                  available && tools.includes(id) && catalog.toolIds.includes(id),
              ),
          )
        : [];
      const reason =
        scenario.requireGuard && !guardEnabled
          ? "未启用工具守卫"
          : scenario.requireMemoryModel && !hasRealMemoryModel
            ? "未给 system.memory 绑定真实模型"
            : target && "reason" in target
              ? target.reason
              : missing.length
                ? report.withMcp
                  ? missing
                      .map(({ id, tools }) => `${id} 缺少已启用并分配的 ${tools.join(" / ")}`)
                      .join("；")
                  : "未启用 --with-mcp"
                : undefined;
      if (reason) {
        report.blocked.push({ id: scenario.id, agentId: scenario.agentId, reason });
        console.log(`BLOCKED ${scenario.id}  ${reason}`);
        return;
      }
      const result = await runScenario(
        scenario,
        environment,
        guardEnabled,
        target && "id" in target ? target : undefined,
        cacheAlertOptions,
        strictCache,
      );
      const previous = baseline?.results.find(({ id }) => id === result.id);
      const observations = executionObservations(
        result.turns.flatMap((turn) => [turn, ...turn.midRunMessages]),
        slowStepMs,
      );
      const sameConfig =
        baseline?.withMcp === report.withMcp &&
        baseline.transport === report.transport &&
        JSON.stringify(baseline.agentBindings) === JSON.stringify(report.agentBindings) &&
        JSON.stringify(baseline.mcpAssignments) === JSON.stringify(report.mcpAssignments) &&
        previous?.guardEnabled === result.guardEnabled &&
        JSON.stringify(baseline.binding) === JSON.stringify(report.binding) &&
        JSON.stringify(previous?.target ?? null) === JSON.stringify(result.target);
      orderedResults[scenarioIndex] = {
        ...result,
        observations,
        ...(previous ? { comparison: compare(result, previous, sameConfig) } : {}),
      };
      const cacheLabel =
        result.metrics.cacheHitRate === null
          ? "n/a"
          : `${(result.metrics.cacheHitRate * 100).toFixed(1)}%`;
      const tpsLabel =
        result.metrics.outputTokensPerSec === null
          ? "n/a"
          : `${result.metrics.outputTokensPerSec} tok/s`;
      const tierLabel = result.samplingTier ? `  tier=${result.samplingTier}` : "";
      const toolSummary = result.tools.length
        ? ` [${result.tools.map((t) => `${t.name}${t.state === "done" ? "" : `:${t.state}`}`).join(",")}]`
        : "";
      console.log(
        `${result.passed ? "PASS" : "FAIL"} [${scenario.suite}] ${scenario.id}${tierLabel}  tools=${result.tools.length}${toolSummary}  TTFT=${result.metrics.firstModelTokenMs ?? "n/a"}ms  delivery=${result.metrics.deliveryMs ?? "n/a"}ms  cache=${cacheLabel}  ${tpsLabel}`,
      );
      if (result.memories) {
        console.log(
          `  [memory] items=${result.memories.length} organized=${result.memoryStats?.organizeCount ?? 0} failed=${result.memoryStats?.organizeFailedCount ?? 0}`,
        );
        for (const m of result.memories) {
          const w = m.weight !== undefined ? ` w=${m.weight}(${m.heat})` : "";
          const meta = [m.horizon, m.activation, m.status === "retired" ? "RETIRED" : ""]
            .filter(Boolean)
            .join("/");
          console.log(
            `    - [${m.subject}/${m.kind}${meta ? ` ${meta}` : ""}] ${m.slot} (v${m.revision}${w}): ${m.content.slice(0, 120)}`,
          );
        }
      }
      for (const failure of result.failures) console.log(`  ${failure}`);
      for (const alert of result.cacheAlerts ?? [])
        console.log(
          `  [cache ${alert.severity}] ${alert.title} · ${alert.detail}（${alert.suggestion}）`,
        );
      for (const step of observations.failedSteps)
        console.log(
          `  [step failed] ${step.kind} ${step.name} · ${step.durationMs ?? "n/a"}ms${step.error ? ` · ${step.error}` : ""}`,
        );
      for (const step of observations.slowSteps)
        console.log(`  [step slow] ${step.kind} ${step.name} · ${step.durationMs}ms`);
    };
    const worker = async () => {
      while (nextIndex < selected.length) {
        const idx = nextIndex++;
        try {
          await executeScenario(idx);
        } catch (error) {
          const { id } = selected[idx]!;
          const detail =
            error instanceof Error && error.message
              ? error.message.replace(/\s+/g, " ").trim().slice(0, 200)
              : String(error).replace(/\s+/g, " ").trim().slice(0, 200);
          const reason =
            error instanceof Error && error.message === "Condition timed out"
              ? "等待连接器入站或 Run 完成超时"
              : detail
                ? `场景执行未完成：${detail}`
                : "场景执行未完成";
          executionErrors.push({ id, reason });
          console.log(`FAIL ${id}  ${reason}`);
        }
      }
    };
    await Promise.all(
      Array.from({ length: Math.min(concurrency, selected.length) }, () => worker()),
    );
    await active.platform.idle({ flushMemory: false });
    report.results.push(
      ...orderedResults.filter((r): r is NonNullable<typeof r> => r !== undefined),
    );
    report.cacheAlerts = report.results.flatMap((r) =>
      (r.cacheAlerts ?? []).map((alert) => ({ scenarioId: r.id, ...alert })),
    );
    const passedCount = report.results.filter(({ passed }) => passed).length;
    report.executionErrors = executionErrors;
    const failedCount = report.results.length - passedCount + executionErrors.length;
    const cacheRates = report.results
      .map((r) => r.metrics.cacheHitRate)
      .filter((v): v is number => v !== null);
    const avgCache = cacheRates.length
      ? `${((cacheRates.reduce((a, b) => a + b, 0) / cacheRates.length) * 100).toFixed(1)}%`
      : "n/a";
    let totalOutboundTokens = 0;
    let totalUncachedInput = 0;
    for (const r of report.results) {
      for (const call of r.outboundModelCalls ?? []) {
        if (call.usage) {
          totalOutboundTokens += call.usage.input + call.usage.output;
          totalUncachedInput += Math.max(0, call.usage.input - (call.usage.cachedInput ?? 0));
        }
      }
    }
    const alertSummary = report.cacheAlerts.length ? `  缓存预警=${report.cacheAlerts.length}` : "";
    console.log(
      `\n汇总：${passedCount} PASS / ${failedCount} FAIL / ${report.blocked.length} BLOCKED  平均缓存命中=${avgCache}  总出站=${totalOutboundTokens.toLocaleString()} tok（未缓存入=${totalUncachedInput.toLocaleString()}）${alertSummary}`,
    );
    const output = resolve(
      values.output ?? join(projectRoot, ".data", "regression", `${Date.now()}.json`),
    );
    await mkdir(dirname(output), { recursive: true });
    await writeFile(output, `${JSON.stringify(report, null, 2)}\n`, { flag: "wx", mode: 0o600 });
    console.log(`报告：${output}`);
    if (failedCount > 0) process.exitCode = 1;
    else if (report.blocked.length) process.exitCode = 2;
  });
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : "回归执行失败");
  process.exitCode = 1;
});
