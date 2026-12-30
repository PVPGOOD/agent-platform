import type { ModelRequest } from "@agent-platform/models";
import type { ExecutionNode, RunRecord } from "@agent-platform/store";
import { checkPersonaVoice } from "./scenarios/checks.js";
import type { ResearchPage, Scenario } from "./scenario.js";

function unwrapArchivedOutput(output: unknown): unknown {
  if (
    output &&
    typeof output === "object" &&
    "archivedLocally" in output &&
    "result" in output &&
    (output as { archivedLocally?: unknown }).archivedLocally === true
  ) {
    return (output as { result: unknown }).result;
  }
  return output;
}

function loadedSkills(node: ExecutionNode): string[] {
  if (node.kind !== "tool" || node.name !== "skills_read" || node.state !== "done") return [];
  const raw = unwrapArchivedOutput(node.output);
  if (!raw || typeof raw !== "object") return [];
  const skills = (raw as { skills?: unknown }).skills;
  if (!Array.isArray(skills)) return [];
  return skills.flatMap((entry) =>
    entry && typeof entry === "object" && typeof (entry as { name?: unknown }).name === "string"
      ? [(entry as { name: string }).name]
      : [],
  );
}

export function researchPages(nodes: readonly ExecutionNode[]): ResearchPage[] {
  const pages: ResearchPage[] = [];
  const seenUrls = new Set<string>();
  for (const node of nodes) {
    if (node.kind !== "tool" || node.state !== "done" || node.name !== "web_fetch") continue;
    if (node.agentId === "chat.main") continue;
    const raw = unwrapArchivedOutput(node.output);
    const wrapped =
      raw && typeof raw === "object" && "result" in raw ? (raw as { result: unknown }).result : raw;
    if (!wrapped || typeof wrapped !== "object") continue;
    const item = wrapped as { url?: unknown; content?: unknown; text?: unknown; sources?: unknown };
    const start = Date.parse(node.startedAt);
    const end = node.endedAt ? Date.parse(node.endedAt) : start;
    if (typeof item.url === "string" && typeof item.content === "string" && item.content.trim()) {
      if (seenUrls.has(item.url)) continue;
      seenUrls.add(item.url);
      pages.push({
        url: item.url,
        content: item.content,
        start: Number.isFinite(start) ? start : 0,
        end: Number.isFinite(end) ? end : 0,
      });
    } else if (typeof item.text === "string" && item.text.trim() && Array.isArray(item.sources)) {
      const firstUrl = item.sources.find((s): s is { url: string } =>
        Boolean(s && typeof s === "object" && typeof (s as { url?: unknown }).url === "string"),
      )?.url;
      if (firstUrl && !seenUrls.has(firstUrl)) {
        seenUrls.add(firstUrl);
        pages.push({
          url: firstUrl,
          content: item.text,
          start: Number.isFinite(start) ? start : 0,
          end: Number.isFinite(end) ? end : 0,
        });
      }
    }
  }
  return pages;
}

export interface AgentDebugBreakdown {
  agentId: string;
  modelCalls: number;
  toolCalls: number;
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens: number | null;
  cacheHitRate: number | null;
  durationMs: number;
  budget?: Record<string, unknown> | null;
}

export interface ModelDecisionTrace {
  nodeId: string;
  agentId: string;
  modelId: string | null;
  purpose: string | null;
  state: string;
  action: "reply" | "tool_calls" | "dispatch" | "failed";
  requestedTools: string[];
  dispatches?: { tier?: string; mode?: string; budget?: Record<string, unknown> }[];
  durationMs: number | null;
  ttftMs: number | null;
  inputTokens: number | null;
  outputTokens: number | null;
  cachedInputTokens: number | null;
  error: string | null;
}

function buildAgentBreakdown(nodes: readonly ExecutionNode[]): AgentDebugBreakdown[] {
  const byAgent = new Map<
    string,
    {
      modelCalls: number;
      toolCalls: number;
      inputTokens: number;
      outputTokens: number;
      cachedInputTokens: number;
      cacheMeasuredInput: number;
      hasCached: boolean;
      durationMs: number;
      budget: Record<string, unknown> | null;
    }
  >();
  const ensure = (agentId: string) => {
    let entry = byAgent.get(agentId);
    if (!entry) {
      entry = {
        modelCalls: 0,
        toolCalls: 0,
        inputTokens: 0,
        outputTokens: 0,
        cachedInputTokens: 0,
        cacheMeasuredInput: 0,
        hasCached: false,
        durationMs: 0,
        budget: null,
      };
      byAgent.set(agentId, entry);
    }
    return entry;
  };
  for (const node of nodes) {
    const entry = ensure(node.agentId);
    if (node.kind === "agent" && node.request && typeof node.request === "object") {
      const budget = (node.request as { budget?: unknown }).budget;
      if (budget && typeof budget === "object" && !Array.isArray(budget)) {
        entry.budget = budget as Record<string, unknown>;
      }
      if (typeof node.durationMs === "number") entry.durationMs += node.durationMs;
    } else if (node.kind === "llm") {
      entry.modelCalls++;
      if (node.usage) {
        entry.inputTokens += node.usage.input;
        entry.outputTokens += node.usage.output;
        if (typeof node.usage.cachedInput === "number") {
          entry.hasCached = true;
          entry.cacheMeasuredInput += node.usage.input;
          entry.cachedInputTokens += node.usage.cachedInput;
        }
      }
    } else if (node.kind === "tool" || node.kind === "dispatch") {
      entry.toolCalls++;
    }
  }
  return [...byAgent.entries()].map(([agentId, stats]) => ({
    agentId,
    modelCalls: stats.modelCalls,
    toolCalls: stats.toolCalls,
    inputTokens: stats.inputTokens,
    outputTokens: stats.outputTokens,
    cachedInputTokens: stats.hasCached ? stats.cachedInputTokens : null,
    cacheHitRate:
      stats.cacheMeasuredInput > 0
        ? Number((stats.cachedInputTokens / stats.cacheMeasuredInput).toFixed(4))
        : null,
    durationMs: stats.durationMs,
    ...(stats.budget ? { budget: stats.budget } : {}),
  }));
}

function buildModelDecisions(calls: readonly ExecutionNode[]): ModelDecisionTrace[] {
  return calls.map((call) => {
    const out =
      call.output && typeof call.output === "object"
        ? (call.output as Record<string, unknown>)
        : null;
    const rawToolCalls = Array.isArray(out?.toolCalls)
      ? (out.toolCalls as Array<{ name?: unknown; args?: unknown }>)
      : [];
    const requestedTools = rawToolCalls
      .map((tc) => (typeof tc?.name === "string" ? tc.name : ""))
      .filter(Boolean);
    const dispatches = rawToolCalls
      .filter((tc) => tc?.name === "subagent_spawn" && tc.args && typeof tc.args === "object")
      .map((tc) => {
        const args = tc.args as { tier?: unknown; mode?: unknown; budget?: unknown };
        return {
          ...(typeof args.tier === "string" ? { tier: args.tier } : {}),
          ...(typeof args.mode === "string" ? { mode: args.mode } : {}),
          ...(args.budget && typeof args.budget === "object" && !Array.isArray(args.budget)
            ? { budget: args.budget as Record<string, unknown> }
            : {}),
        };
      });
    const action: ModelDecisionTrace["action"] =
      call.state === "failed"
        ? "failed"
        : dispatches.length > 0
          ? "dispatch"
          : requestedTools.length > 0
            ? "tool_calls"
            : "reply";
    return {
      nodeId: call.id,
      agentId: call.agentId,
      modelId: call.modelId ?? null,
      purpose: call.purpose ?? null,
      state: call.state,
      action,
      requestedTools,
      ...(dispatches.length ? { dispatches } : {}),
      durationMs: call.durationMs ?? null,
      ttftMs: call.ttftMs ?? null,
      inputTokens: call.usage?.input ?? null,
      outputTokens: call.usage?.output ?? null,
      cachedInputTokens:
        typeof call.usage?.cachedInput === "number" ? call.usage.cachedInput : null,
      error: call.error ?? null,
    };
  });
}

export function evaluate(
  scenario: Scenario,
  run: RunRecord,
  nodes: readonly ExecutionNode[],
  deliveryMs: number | null,
  guardEnabled = false,
  outputFormat?: "markdown" | "plain_im",
) {
  const pages = researchPages(nodes);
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
  if (run.state !== "done" || !answer || deliveryMs === null) {
    failures.push("未完成回答及连接器投递回显");
  }
  if (root?.agentId !== scenario.agentId) failures.push("未执行目标 Agent");
  const deterministicClarification =
    root?.state === "done" && run.trace.some(({ stage }) => stage === "turn.clarification");
  if (
    !deterministicClarification &&
    !mainCalls.some((call) => call.state === "done" && call.simulated === false)
  ) {
    failures.push("没有成功的真实模型请求");
  }
  if (
    calls.some(
      (call) => call.simulated === true || (call.state === "done" && call.simulated !== false),
    )
  ) {
    failures.push("执行使用了 Mock 或来源未记录");
  }
  for (const tool of tools.filter(({ guard }) => guard === "failed")) {
    failures.push(`守卫请求失败：${tool.name}`);
  }
  if (scenario.requireGuard && !guardEnabled) {
    failures.push("未启用工具守卫");
  }

  if (answer) {
    if (scenario.checkPersona) failures.push(...checkPersonaVoice(answer));
    const allToolResults = nodes
      .filter((node) => node.kind === "tool" && node.state === "done")
      .map((node) => unwrapArchivedOutput(node.output));
    failures.push(
      ...scenario.checkAnswer(answer, {
        visibleTools,
        toolCalls: tools.map(({ name, state, modelTurnId }) => ({ name, state, modelTurnId })),
        skillReads: [...new Set(nodes.flatMap(loadedSkills))],
        researchPages: pages,
        ...(outputFormat ? { outputFormat } : {}),
        toolResults: allToolResults,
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
    answer,
    ...(outputFormat ? { outputFormat } : {}),
    finalModelId: run.modelId ?? null,
    guardEnabled,
    visibleTools,
    tools,
    agentBreakdown: buildAgentBreakdown(nodes),
    decisions: buildModelDecisions(calls),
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
        error: call.error ?? null,
      })),
    },
  };
}

type Result = ReturnType<typeof evaluate>;
type UserWaitMetrics = {
  avgFirstVisibleWaitMs: number | null;
  avgFinalAnswerWaitMs: number | null;
  maxFinalAnswerWaitMs: number | null;
  maxSilenceGapMs: number | null;
};
type Comparable = Pick<
  Result,
  "id" | "version" | "agentId" | "passed" | "finalModelId" | "visibleTools" | "tools"
> & {
  metrics: Result["metrics"] & { userWait?: UserWaitMetrics | undefined };
};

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
  const delta = (a: number | null | undefined, b: number | null | undefined) =>
    comparable && a !== null && a !== undefined && b !== null && b !== undefined ? a - b : null;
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
    firstVisibleWaitDeltaMs: delta(
      current.metrics.userWait?.avgFirstVisibleWaitMs,
      baseline.metrics.userWait?.avgFirstVisibleWaitMs,
    ),
    finalAnswerWaitDeltaMs: delta(
      current.metrics.userWait?.avgFinalAnswerWaitMs,
      baseline.metrics.userWait?.avgFinalAnswerWaitMs,
    ),
    agentDeltaMs: delta(current.metrics.agentMs, baseline.metrics.agentMs),
    firstModelTokenDeltaMs: delta(
      current.metrics.firstModelTokenMs,
      baseline.metrics.firstModelTokenMs,
    ),
  };
}
