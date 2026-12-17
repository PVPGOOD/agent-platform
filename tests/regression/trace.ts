import type { ModelRequest, ModelToolCall } from "@agent-platform/models";
import type { ExecutionNode } from "@agent-platform/store";

export function loadedSkills(node: ExecutionNode): string[] {
  if (node.kind !== "tool" || node.name !== "skills_read" || node.state !== "done") return [];
  const output = node.output as
    { skills?: { name: string }[]; references?: { skill: string }[] } | undefined;
  return [
    ...(output?.skills?.map(({ name }) => name) ?? []),
    ...(output?.references?.map(({ skill }) => skill) ?? []),
  ];
}

export function executionSteps(nodes: readonly ExecutionNode[]) {
  return nodes.map((node) => {
    const modelRequest =
      node.kind === "llm" ? (node.request as ModelRequest | undefined) : undefined;
    const modelOutput =
      node.kind === "llm"
        ? (node.output as { toolCalls?: ModelToolCall[] } | undefined)
        : undefined;
    const toolRequest =
      node.kind === "tool" || node.kind === "dispatch"
        ? (node.request as { callId?: string; args?: Record<string, unknown> } | undefined)
        : undefined;
    return {
      id: node.id,
      parentId: node.parentId,
      kind: node.kind,
      agentId: node.agentId,
      name: node.name,
      state: node.state,
      startedAt: node.startedAt,
      endedAt: node.endedAt ?? null,
      durationMs: node.durationMs ?? null,
      ttftMs: node.ttftMs ?? null,
      error: node.error ?? null,
      ...(modelRequest
        ? {
            modelId: node.modelId,
            remoteModelId: node.remoteModelId,
            availableTools: modelRequest.tools?.map(({ name }) => name) ?? [],
            requestedTools: modelOutput?.toolCalls?.map(({ id, name }) => ({ id, name })) ?? [],
          }
        : {}),
      ...(toolRequest
        ? { callId: toolRequest.callId ?? null, argumentNames: Object.keys(toolRequest.args ?? {}) }
        : {}),
      ...(node.name === "skills_read" ? { loadedSkills: loadedSkills(node) } : {}),
    };
  });
}

export function executionObservations(
  turns: readonly { runId: string | null; steps: ReturnType<typeof executionSteps> }[],
  slowStepMs: number,
) {
  const steps = turns.flatMap(({ runId, steps }) =>
    steps.map(({ id, kind, name, state, durationMs, error }) => ({
      runId,
      id,
      kind,
      name,
      state,
      durationMs,
      error,
    })),
  );
  return {
    failedSteps: steps.filter(({ state }) => state === "failed"),
    slowSteps: steps
      .flatMap((step) =>
        step.durationMs !== null && step.durationMs >= slowStepMs
          ? [{ ...step, durationMs: step.durationMs }]
          : [],
      )
      .sort((a, b) => b.durationMs - a.durationMs),
  };
}
