import type { ExecutionNode, RunRecord } from "@agent-platform/store";
import type { ModelRequest } from "@agent-platform/models";
import { type ResearchPage, isContextRead, type SamplingTier, type Scenario } from "./scenario.js";
import { checkPersonaVoice } from "./scenarios/checks.js";
import type { ToolTarget } from "./tools.js";
import { loadedSkills } from "./trace.js";

function extractSamplingTier(run: RunRecord): SamplingTier | null {
  const entry = run.trace?.find(({ stage }) => stage === "sampling.route");
  const match = entry ? /\btier=(casual|lookup|deep)\b/.exec(entry.detail) : null;
  return match ? (match[1] as SamplingTier) : null;
}

function unwrapArchivedOutput(output: unknown): unknown {
  if (
    output &&
    typeof output === "object" &&
    !Array.isArray(output) &&
    "recordId" in output &&
    "result" in output
  ) {
    return (output as { result: unknown }).result;
  }
  return output;
}

function checkResearchPlan(
  plan: NonNullable<Scenario["research"]>,
  nodes: ExecutionNode[],
  mainCalls: ExecutionNode[],
) {
  const mainTurns = mainCalls.filter(({ state }) => state === "done").map(({ id }) => id);
  const mainTurn = (node: ExecutionNode) => mainTurns.indexOf(node.parentId ?? "");
  const discoveries = nodes.filter(
    (node) =>
      node.kind === "tool" &&
      node.name === plan.discoveryTool &&
      node.state === "done" &&
      mainTurn(node) >= 0,
  );
  const isWorkerAgent = (agentId: string | undefined) =>
    agentId === "worker.fast" ||
    agentId === "worker.heavy" ||
    agentId === "research.agent" ||
    agentId === "research.dig";
  const isDispatchTool = (name: string) =>
    name === "subagent_spawn" ||
    name === "subagent_control" ||
    name === "agent_delegate" ||
    name === "agent_resume";
  const dispatches = nodes.filter(
    (node) =>
      node.kind === "dispatch" &&
      isDispatchTool(node.name) &&
      mainTurn(node) >= 0 &&
      nodes.some(({ parentId, agentId }) => parentId === node.id && isWorkerAgent(agentId)),
  );
  const firstDispatch = dispatches[0];
  const sources = new Set<string>();
  let discoveryTurn = -1;
  for (let turn = 0; turn < (firstDispatch ? mainTurn(firstDispatch) : mainTurns.length); turn++) {
    for (const node of discoveries.filter((node) => mainTurn(node) === turn))
      for (const url of plan.discoverySources(unwrapArchivedOutput(node.output))) sources.add(url);
    if (discoveryTurn === -1 && sources.size >= plan.minimumSources) discoveryTurn = turn;
  }
  const children = dispatches.flatMap((dispatch) =>
    nodes
      .filter(
        ({ parentId, kind, agentId }) =>
          parentId === dispatch.id && kind === "agent" && isWorkerAgent(agentId),
      )
      .map((child) => {
        const turns = new Set(
          nodes
            .filter(({ parentId, kind }) => parentId === child.id && kind === "llm")
            .map(({ id }) => id),
        );
        const childTools = nodes.filter(
          ({ parentId, kind, state }) =>
            kind === "tool" && state === "done" && turns.has(parentId ?? ""),
        );
        const results = childTools.filter(({ name }) => plan.digTools.includes(name));
        const evidence = results.filter(({ output }) =>
          plan.hasDigEvidence(unwrapArchivedOutput(output)),
        );
        const childDiscovery = childTools.filter(({ name }) => name === plan.discoveryTool);
        for (const node of childDiscovery) {
          for (const url of plan.discoverySources(unwrapArchivedOutput(node.output)))
            sources.add(url);
        }
        const request = child.request as { input?: string } | undefined;
        return {
          agentId: child.agentId,
          dispatchId: dispatch.id,
          task: request?.input,
          state: child.state,
          error: child.error ?? null,
          verified: dispatch.state === "done" && child.state === "done" && evidence.length > 0,
          results: evidence,
        };
      }),
  );
  // Single-stage worker handles discovery + deep verification inside the subagent itself.
  const delegatedResearchMode =
    discoveries.length === 0 && children.some(({ agentId }) => isWorkerAgent(agentId));
  if (delegatedResearchMode) {
    for (const child of children) {
      for (const node of child.results) {
        for (const url of plan.discoverySources(unwrapArchivedOutput(node.output)))
          sources.add(url);
      }
    }
    if (discoveryTurn < 0 && sources.size >= plan.minimumSources) {
      discoveryTurn = firstDispatch ? mainTurn(firstDispatch) : 0;
    }
  }
  const verified = children.filter(({ verified }) => verified);
  const failures: string[] = [];
  if (discoveryTurn < 0) failures.push(`主 Agent 未通过 ${plan.discoveryTool} 找到足够的候选来源`);
  if (!firstDispatch) failures.push("主 Agent 未启动 Dig 子任务");
  else if (
    nodes.some(
      (node) =>
        node.kind === "tool" &&
        node.state === "done" &&
        plan.detailTools?.includes(node.name) &&
        mainTurn(node) >= 0 &&
        mainTurn(node) < mainTurn(firstDispatch),
    )
  )
    failures.push("主 Agent 在派发前已执行本应由 Dig 分支负责的深查");
  const firstBatch = children.filter(({ dispatchId }) => dispatchId === firstDispatch?.id);
  const minBranches = delegatedResearchMode ? 1 : 2;
  if (new Set(firstBatch.map(({ task }) => task?.trim()).filter(Boolean)).size < minBranches)
    failures.push("首批 Dig 派单没有并行分配至少两个独立任务");
  if (firstBatch.filter(({ verified }) => verified).length < minBranches)
    failures.push(`首批 Dig 中少于两个任务成功调用 ${plan.digTools.join(" / ")} 并交回结果`);
  const lastDispatch = dispatches.at(-1);
  if (!lastDispatch || mainTurn(lastDispatch) >= mainTurns.length - 1)
    failures.push("未在 Dig 返回后继续由主 Agent 综合回答");
  return {
    failures,
    toolResults: verified.flatMap(({ results }) =>
      results.map(({ output }) => unwrapArchivedOutput(output)),
    ),
    discoverySources: [...sources],
    digResults: verified.map(({ results }) =>
      results.map(({ output }) => unwrapArchivedOutput(output)),
    ),
    trace: {
      discoveryTurn: discoveryTurn < 0 ? null : discoveryTurn + 1,
      discoverySources: [...sources],
      dispatchTurns: dispatches.map((node) => mainTurn(node) + 1),
      children: children.map(({ results, dispatchId: _, agentId: _a, ...child }) => ({
        ...child,
        evidenceCalls: results.length,
      })),
    },
  };
}

/** Only completed first reads count. A cache hit must not manufacture another parallel request. */
export function researchPages(nodes: readonly ExecutionNode[]): ResearchPage[] {
  const pages = new Map<string, ResearchPage>();
  for (const node of nodes) {
    if (
      (node.agentId !== "worker.fast" &&
        node.agentId !== "worker.heavy" &&
        node.agentId !== "research.agent") ||
      node.kind !== "tool" ||
      node.name !== "web_fetch" ||
      node.state !== "done" ||
      !node.endedAt
    )
      continue;
    const result = unwrapArchivedOutput(node.output) as Record<string, unknown> | null;
    if (
      !result ||
      typeof result.url !== "string" ||
      typeof result.content !== "string" ||
      !result.content.trim() ||
      !["http", "browser"].includes(String(result.modeUsed))
    )
      continue;
    const url = URL.parse(result.url);
    if (!url || !["https:", "http:"].includes(url.protocol)) continue;
    url.hash = "";
    const start = Date.parse(node.startedAt),
      end = Date.parse(node.endedAt);
    const prev = pages.get(url.href);
    if (!prev || start < prev.start)
      pages.set(url.href, { url: url.href, content: result.content, start, end });
  }
  return [...pages.values()];
}

export function evaluate(
  scenario: Scenario,
  run: RunRecord,
  nodes: ExecutionNode[],
  deliveryMs: number | null,
  target?: ToolTarget,
  guardEnabled = false,
  outputFormat?: "markdown" | "plain_im",
) {
  const pages = scenario.mustUse.includes("web_fetch") ? researchPages(nodes) : [];
  const root = nodes.find(({ kind, parentId }) => kind === "agent" && parentId === null);
  const calls = nodes.filter(({ kind }) => kind === "llm");
  const mainCalls = calls.filter(({ parentId }) => parentId === root?.id);
  const firstRequest = mainCalls.find(({ state }) => state === "done") ?? mainCalls[0];
  const visibleTools =
    (firstRequest?.request as ModelRequest | undefined)?.tools?.map(({ name }) => name) ?? [];
  const toolParents = new Map(
    nodes.filter(({ kind }) => kind === "tool").map(({ id, parentId }) => [id, parentId]),
  );
  const tools = nodes
    .filter(({ kind }) => kind === "tool" || kind === "dispatch")
    .map(({ id, agentId, name, state, durationMs, kind, error, parentId }) => ({
      agentId,
      name,
      kind,
      state,
      error: error ?? null,
      durationMs: durationMs ?? null,
      modelTurnId: parentId ? (toolParents.get(parentId) ?? parentId) : null,
      guard:
        nodes.find(
          (node) =>
            node.kind === "agent" && node.agentId === "system.guard" && node.parentId === id,
        )?.state ?? null,
    }));
  const answer = run.output ?? null;
  const failures: string[] = [];
  if (run.state !== "done" || !answer || deliveryMs === null)
    failures.push("未完成回答及连接器投递回显");
  if (root?.agentId !== scenario.agentId) failures.push("未执行目标 Agent");
  const deterministicClarification =
    root?.state === "done" && run.trace.some(({ stage }) => stage === "turn.clarification");
  if (
    !deterministicClarification &&
    !mainCalls.some((call) => call.state === "done" && call.simulated === false)
  )
    failures.push("没有成功的真实模型请求");
  if (calls.some((call) => call.simulated !== false)) failures.push("执行使用了 Mock 或来源未记录");
  const required = scenario.mustUse.map((name) => [name]);
  if (target) required.push([target.id, ...(target.alternatives ?? [])]);
  const evidenceTools = required.flat();
  if (scenario.capability && !target) failures.push(`未解析预期能力：${scenario.capability}`);
  for (const names of required) {
    const matching = tools.filter((tool) => names.includes(tool.name));
    const executed = matching.filter(({ state }) => state === "done");
    if (!executed.length) failures.push(`未成功调用必用工具：${names.join(" / ")}`);
    for (const tool of matching.filter(({ guard }) => guard === "failed"))
      failures.push(`守卫请求失败：${tool.name}`);
    if (guardEnabled || scenario.requireGuard)
      for (const tool of executed.filter(({ guard }) => guard !== "done"))
        failures.push(`未记录成功的 member 守卫：${tool.name}`);
  }
  if (scenario.forbidOtherTools) {
    const executedEvidence = tools.some(
      (tool) => evidenceTools.includes(tool.name) && tool.state === "done",
    );
    for (const tool of tools)
      if (
        !evidenceTools.includes(tool.name) &&
        !(executedEvidence && tool.name === "tool_call") &&
        !(scenario.forbidOtherTools === "except-context-reads" && isContextRead(tool.name))
      )
        failures.push(`调用了非预期工具：${tool.name}`);
  }
  const maxCalls = scenario.toolPolicy?.maxCalls ?? scenario.maxToolCalls;
  // Do not double-count `tool_call` dispatch wrappers alongside their already-recorded inner tool calls.
  const effectiveToolCalls = tools.filter(
    (tool) =>
      tool.name !== "tool_call" ||
      !tools.some(
        (other) =>
          other !== tool &&
          other.agentId === tool.agentId &&
          other.modelTurnId === tool.modelTurnId &&
          other.name !== "tool_call",
      ),
  );
  if (maxCalls !== undefined && effectiveToolCalls.length > maxCalls)
    failures.push(`工具调用次数过多（${effectiveToolCalls.length} 次 > ${maxCalls}）`);
  if (scenario.toolPolicy) {
    const policy = scenario.toolPolicy;
    const matchTool = (name: string, pattern: string) =>
      pattern.endsWith("_") ? name.startsWith(pattern) : name === pattern;
    if (policy.mustMatchAny?.length) {
      const matched = tools.some(
        ({ name, state }) =>
          state === "done" && policy.mustMatchAny!.some((p) => matchTool(name, p)),
      );
      if (!matched) failures.push(`未调用预期工具类别：${policy.mustMatchAny.join(" / ")}`);
    }
    for (const prefix of policy.forbidPrefixes ?? []) {
      const hit = tools.find(({ name }) => name.startsWith(prefix));
      if (hit) failures.push(`调用了禁止类别的工具：${hit.name}`);
    }
    for (const [prefix, limit] of Object.entries(policy.maxByPrefix ?? {})) {
      const count = tools.filter(({ name }) => name.startsWith(prefix)).length;
      if (count > limit) failures.push(`工具前缀 ${prefix}* 调用过多（${count} 次 > ${limit}）`);
    }
  }
  const samplingTier = extractSamplingTier(run);
  if (
    scenario.expectedSamplingTier &&
    samplingTier !== null &&
    samplingTier !== scenario.expectedSamplingTier
  )
    failures.push(`语义采样路由不符：预期 ${scenario.expectedSamplingTier}，实际 ${samplingTier}`);
  const research = scenario.research
    ? checkResearchPlan(scenario.research, nodes, mainCalls)
    : null;
  if (research) failures.push(...research.failures);
  if (answer) {
    if (scenario.checkPersona) failures.push(...checkPersonaVoice(answer));
    failures.push(
      ...scenario.checkAnswer(answer, {
        visibleTools,
        toolCalls: tools.map(({ name, state, modelTurnId }) => ({ name, state, modelTurnId })),
        skillReads: [...new Set(nodes.flatMap(loadedSkills))],
        researchPages: pages,
        ...(outputFormat ? { outputFormat } : {}),
        samplingTier,
        ...(research
          ? { discoverySources: research.discoverySources, digResults: research.digResults }
          : {}),
        toolResults:
          research?.toolResults ??
          nodes
            .filter(
              (node) =>
                node.kind === "tool" && node.state === "done" && evidenceTools.includes(node.name),
            )
            .map((node) => unwrapArchivedOutput(node.output)),
      }),
    );
  }
  let inputTokens = 0;
  let outputTokens = 0;
  let outputGenMs = 0;
  let cachedInputTokens = 0;
  let cacheMeasuredInputTokens = 0;
  let cacheMeasuredCalls = 0;
  for (const call of calls) {
    if (!call.usage) continue;
    inputTokens += call.usage.input;
    outputTokens += call.usage.output;
    if (call.usage.output > 0 && typeof call.durationMs === "number" && call.durationMs > 0) {
      outputGenMs += call.durationMs;
    }
    if (typeof call.usage.cachedInput === "number") {
      cacheMeasuredCalls++;
      cacheMeasuredInputTokens += call.usage.input;
      cachedInputTokens += call.usage.cachedInput;
    }
  }
  const cacheHitRate =
    cacheMeasuredInputTokens > 0
      ? Number((cachedInputTokens / cacheMeasuredInputTokens).toFixed(4))
      : null;
  const outputTokensPerSec =
    outputTokens > 0 && outputGenMs > 0
      ? Number((outputTokens / (outputGenMs / 1000)).toFixed(1))
      : null;
  return {
    id: scenario.id,
    version: scenario.version,
    suite: scenario.suite,
    agentId: scenario.agentId,
    passed: failures.length === 0,
    failures,
    runState: run.state,
    runError: root?.error ?? null,
    samplingTier,
    answer,
    ...(outputFormat ? { outputFormat } : {}),
    finalModelId: run.modelId ?? null,
    target: target ?? null,
    guardEnabled,
    visibleTools,
    tools,
    ...(research ? { research: research.trace } : {}),
    ...(pages.length
      ? {
          fetchedPages: pages.map(({ url, content, start, end }) => ({
            url,
            start,
            end,
            characters: content.length,
          })),
        }
      : {}),
    metrics: {
      deliveryMs,
      agentMs: root?.durationMs ?? null,
      firstModelTokenMs: mainCalls[0]?.ttftMs ?? null,
      inputTokens,
      outputTokens,
      outputTokensPerSec,
      cachedInputTokens: cacheMeasuredCalls > 0 ? cachedInputTokens : null,
      cacheMeasuredInputTokens: cacheMeasuredCalls > 0 ? cacheMeasuredInputTokens : null,
      cacheHitRate,
      modelCalls: calls.map((call) => ({
        agentId: call.agentId,
        purpose: call.purpose ?? null,
        modelId: call.modelId ?? null,
        providerId: call.providerId ?? null,
        remoteModelId: call.remoteModelId ?? null,
        state: call.state,
        durationMs: call.durationMs ?? null,
        ttftMs: call.ttftMs ?? null,
        usage: call.usage ?? null,
        simulated: call.simulated ?? null,
        // The runner stores a sanitized failure summary, not the upstream error payload.
        error: call.error ?? null,
      })),
    },
  };
}

type Result = ReturnType<typeof evaluate>;
type Comparable = Pick<
  Result,
  "id" | "version" | "agentId" | "passed" | "finalModelId" | "visibleTools" | "metrics" | "tools"
>;

export function compare(current: Comparable, baseline: Comparable, sameConfig = true) {
  const route = (result: Comparable) =>
    result.metrics.modelCalls.map(({ providerId, remoteModelId, state }) => [
      providerId,
      remoteModelId,
      state,
    ]);
  const sameScenario =
    current.id === baseline.id &&
    current.version === baseline.version &&
    current.agentId === baseline.agentId;
  const comparable =
    sameScenario &&
    sameConfig &&
    current.passed &&
    baseline.passed &&
    current.finalModelId === baseline.finalModelId &&
    JSON.stringify(current.visibleTools) === JSON.stringify(baseline.visibleTools) &&
    JSON.stringify(route(current)) === JSON.stringify(route(baseline));
  const delta = (a: number | null, b: number | null) =>
    comparable && a !== null && b !== null ? a - b : null;
  return {
    comparable,
    behavior: sameScenario
      ? `${baseline.passed ? "pass" : "fail"} → ${current.passed ? "pass" : "fail"}`
      : null,
    addedVisibleTools: current.visibleTools.filter((name) => !baseline.visibleTools.includes(name)),
    removedVisibleTools: baseline.visibleTools.filter(
      (name) => !current.visibleTools.includes(name),
    ),
    beforeToolCalls: baseline.tools.map(({ name, state }) => ({ name, state })),
    afterToolCalls: current.tools.map(({ name, state }) => ({ name, state })),
    deliveryDeltaMs: delta(current.metrics.deliveryMs, baseline.metrics.deliveryMs),
    agentDeltaMs: delta(current.metrics.agentMs, baseline.metrics.agentMs),
    firstModelTokenDeltaMs: delta(
      current.metrics.firstModelTokenMs,
      baseline.metrics.firstModelTokenMs,
    ),
  };
}
