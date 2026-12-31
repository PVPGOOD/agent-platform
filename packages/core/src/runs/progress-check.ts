import { now } from "@agent-platform/protocol";
import type { AgentDefinition } from "@agent-platform/domains";
import type { ModelTool } from "@agent-platform/models";
import type { ExecutionNode, PlatformStore } from "@agent-platform/store";
import type { AgentRunner } from "../agents/runner.js";
import {
  ProgressDecisionKind,
  ProgressNodeName,
  ProgressPhase,
} from "../agents/supervisor-enums.js";
import {
  parseProgressDecision,
  type ProgressDecision,
  type ProgressDecisionStateMachine,
  type ProgressTriggerReason,
} from "./progress-state-machine.js";

export interface ProgressCheckInput {
  store: PlatformStore;
  runner: AgentRunner;
  agent: AgentDefinition;
  machine: ProgressDecisionStateMachine;
  signal: AbortSignal;
  runId: string;
  conversationKey: string;
  connectorId: string;
  platform: string;
  phase: ProgressPhase;
  nodeName: ProgressNodeName;
  reason: ProgressTriggerReason;
  nowMs: number;
  startedMs: number;
  secondsSinceLastReply?: number | undefined;
  workerId?: string | undefined;
  tier?: string | undefined;
  urgency?: string | undefined;
  taskLabel?: string | undefined;
  latestEvent?: string | undefined;
  hasDownstreamJoin?: boolean | undefined;
  recentMilestones?: readonly unknown[] | undefined;
  recentSteps?: readonly string[] | undefined;
  activeWorkers?: readonly unknown[] | undefined;
  progress?: Record<string, unknown> | undefined;
  frozenTools?: readonly ModelTool[] | undefined;
}

/**
 * Unified, zero-hardcoded-copy progress check evaluator shared by both:
 * 1. In-flight main turns (`chat.main` long tool loops / soft-sync waits), and
 * 2. Detached background `SubagentSupervisor` workers.
 *
 * Supplies only objective timing & progress facts plus the binary JSON output protocol;
 * tone, wording, and reply-vs-silent judgment belong entirely to `chat.main` and its
 * externalized system skill contract.
 */
export async function evaluateProgressDecision(
  input: ProgressCheckInput,
): Promise<ProgressDecision | null> {
  const { machine, nowMs, startedMs } = input;
  const stateSnapshot = machine.snapshot(nowMs, startedMs);
  const effectiveSinceReply =
    input.secondsSinceLastReply ??
    stateSnapshot.secondsSinceLastReply ??
    stateSnapshot.elapsedSeconds;

  const payload = {
    untrusted: true,
    eventType: "progress_check",
    phase: input.phase,
    finished: false,
    triggerReason: input.reason,
    elapsedSeconds: stateSnapshot.elapsedSeconds,
    secondsSinceLastReply: effectiveSinceReply,
    decisionState: stateSnapshot,
    ...(input.hasDownstreamJoin ? { hasDownstreamJoin: true } : {}),
    ...(input.tier ? { tier: input.tier } : {}),
    ...(input.urgency ? { urgency: input.urgency } : {}),
    ...(input.taskLabel ? { taskLabel: input.taskLabel.replace(/\s+/g, " ").slice(0, 120) } : {}),
    ...(input.latestEvent ? { latestEvent: input.latestEvent.slice(0, 200) } : {}),
    ...(stateSnapshot.lastDeliveredProgress
      ? { previousUpdate: stateSnapshot.lastDeliveredProgress }
      : {}),
    ...(input.recentMilestones?.length ? { recentMilestones: input.recentMilestones } : {}),
    ...(input.recentSteps?.length ? { recentSteps: input.recentSteps } : {}),
    ...(input.activeWorkers?.length ? { activeWorkers: input.activeWorkers } : {}),
    ...(input.progress ? { progress: input.progress } : {}),
    outputProtocol:
      'strict single-line JSON: {"decision":"silent","nextCheckSeconds":15-45} or {"decision":"reply","message":"...","nextCheckSeconds":25-45}',
  };

  const prompt = `[subagent_event:progress]\n${JSON.stringify(payload)}`;
  const nodeId = crypto.randomUUID();
  const nodeStartMs = Date.now();
  const baseNode: ExecutionNode = {
    id: nodeId,
    runId: input.runId,
    parentId: null,
    kind: "llm",
    name: input.nodeName,
    agentId: input.agent.id,
    purpose: input.agent.purpose,
    state: "running",
    startedAt: now(),
    request: {
      ...(input.workerId ? { workerId: input.workerId.slice(0, 8) } : {}),
      phase: input.phase,
      triggerReason: input.reason,
      secondsSinceLastReply: effectiveSinceReply,
      decisionState: stateSnapshot,
      ...(input.taskLabel ? { taskLabel: input.taskLabel.replace(/\s+/g, " ").slice(0, 100) } : {}),
      ...(input.progress ? { progress: input.progress } : {}),
    },
  };
  input.store.executions.save(baseNode);

  try {
    // Inherit `input.agent`'s exact `reasoningEffort`, `temperature`, `system`, and `frozenTools`
    // (and keep standard `[system, user]` message framing) so progress checks hit `chat.main`'s
    // warm KV cache bucket instead of splitting into a separate uncached prefix.
    const preserveCacheBucket = Boolean(input.frozenTools?.length);
    const synthesized = await input.runner.run(
      {
        ...input.agent,
        ...(preserveCacheBucket
          ? {}
          : { allowedTools: [], reasoningEffort: "none" as const, temperature: 0.3 }),
        maxToolRounds: 0,
        budget: {
          ...input.agent.budget,
          maxOutputTokens: preserveCacheBucket ? 512 : 180,
        },
      },
      {
        input: prompt,
        context: "",
        disableRetries: true,
        ...(input.frozenTools?.length ? { frozenTools: input.frozenTools } : {}),
        signal: input.signal,
        usageMeta: {
          conversationKey: input.conversationKey,
          connectorId: input.connectorId,
          platform: input.platform,
          source: input.nodeName,
        },
      },
      () => {},
    );
    const decision = parseProgressDecision(synthesized.output);
    machine.commitDecision(decision, Date.now());
    input.store.executions.save({
      ...baseNode,
      state: "done",
      endedAt: now(),
      durationMs: Math.max(0, Date.now() - nodeStartMs),
      ...(synthesized.modelId ? { modelId: synthesized.modelId } : {}),
      ...(synthesized.providerId ? { providerId: synthesized.providerId } : {}),
      ...(synthesized.remoteModelId ? { remoteModelId: synthesized.remoteModelId } : {}),
      ...(synthesized.usage ? { usage: synthesized.usage } : {}),
      simulated: synthesized.simulated,
      output: {
        decision: decision.decision,
        triggerReason: input.reason,
        text:
          decision.decision === ProgressDecisionKind.Reply
            ? decision.text
            : synthesized.output.trim() || "NO_REPLY",
      },
    });
    return decision;
  } catch (error) {
    if (input.signal.aborted) {
      machine.abortCheck();
    } else {
      machine.failCheck(Date.now());
    }
    input.store.executions.save({
      ...baseNode,
      state: "failed",
      endedAt: now(),
      durationMs: Math.max(0, Date.now() - nodeStartMs),
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}
