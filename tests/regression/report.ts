import type { ExecutionNode, RunRecord } from "@agent-platform/store";
import type { ModelRequest } from "@agent-platform/models";
import type { Scenario } from "./scenarios.js";

export function evaluate(
  scenario: Scenario,
  run: RunRecord,
  nodes: ExecutionNode[],
  deliveryMs: number | null,
  target?: { id: string; selector: string },
) {
  const root = nodes.find(({ kind, parentId }) => kind === "agent" && parentId === null);
  const calls = nodes.filter(({ kind }) => kind === "llm");
  const mainCalls = calls.filter(({ parentId }) => parentId === root?.id);
  const firstRequest = mainCalls.find(({ state }) => state === "done") ?? mainCalls[0];
  const visibleTools =
    (firstRequest?.request as ModelRequest | undefined)?.tools?.map(({ name }) => name) ?? [];
  const tools = nodes
    .filter(({ kind }) => kind === "tool" || kind === "dispatch")
    .map(({ id, agentId, name, state, durationMs, kind }) => ({
      agentId,
      name,
      kind,
      state,
      durationMs: durationMs ?? null,
      guard:
        nodes.find(
          (node) =>
            node.kind === "agent" && node.agentId === "system.guard" && node.parentId === id,
        )?.state ?? null,
    }));
  const answer = run.output ?? null;
  const failures: string[] = [];
  if (run.state !== "done" || !answer || deliveryMs === null)
    failures.push("未完成回答及 Mock 连接器投递");
  if (root?.agentId !== scenario.agentId) failures.push("未执行目标 Agent");
  if (!calls.some((call) => call.state === "done" && call.simulated === false))
    failures.push("没有成功的真实模型请求");
  if (calls.some((call) => call.simulated !== false)) failures.push("执行使用了 Mock 或来源未记录");
  const required = [...scenario.mustUse, ...(target ? [target.id] : [])];
  if (scenario.capability && !target) failures.push(`未解析预期能力：${scenario.capability}`);
  for (const name of required) {
    const executed = tools.find((tool) => tool.name === name && tool.state === "done");
    if (!executed) failures.push(`未成功调用必用工具：${name}`);
    if (tools.some((tool) => tool.name === name && tool.guard === "failed"))
      failures.push(`守卫请求失败：${name}`);
    else if (executed && executed.guard !== "done")
      failures.push(`未记录成功的 member 守卫：${name}`);
  }
  if (scenario.forbidOtherTools) {
    for (const tool of tools)
      if (!required.includes(tool.name)) failures.push(`调用了非预期工具：${tool.name}`);
  }
  if (answer)
    failures.push(
      ...scenario.checkAnswer(answer, {
        visibleTools,
        toolResults: nodes
          .filter(
            (node) => node.kind === "tool" && node.state === "done" && required.includes(node.name),
          )
          .map((node) => node.output),
      }),
    );
  return {
    id: scenario.id,
    version: scenario.version,
    agentId: scenario.agentId,
    passed: failures.length === 0,
    failures,
    runState: run.state,
    answer,
    finalModelId: run.modelId ?? null,
    target: target ?? null,
    visibleTools,
    tools,
    metrics: {
      deliveryMs,
      agentMs: root?.durationMs ?? null,
      firstModelTokenMs: mainCalls[0]?.ttftMs ?? null,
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
