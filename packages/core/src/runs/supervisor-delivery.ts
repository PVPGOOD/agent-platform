import { now, type Role } from "@agent-platform/protocol";
import type { AgentDefinition } from "@agent-platform/domains";
import type { ModelTool } from "@agent-platform/models";
import type {
  ArchivedMessage,
  DeliveryRecord,
  ExecutionNode,
  PlatformStore,
  SupervisedWorkerRecord,
} from "@agent-platform/store";
import type { AgentRunner } from "../agents/runner.js";
import type { DeliveryQueue } from "../delivery/queue.js";
import {
  parseProgressDecision,
  ProgressDecisionStateMachine,
  type ProgressTriggerReason,
} from "./progress-state-machine.js";
import type { RunCoordinator } from "./run-coordinator.js";
import type { SteeringUrgency } from "./steering.js";

export interface SupervisorDeliveryDeps {
  store: PlatformStore;
  runner: AgentRunner;
  delivery: DeliveryQueue;
  coordinator: RunCoordinator;
  agent: () => AgentDefinition;
  configure: (definition: AgentDefinition) => AgentDefinition;
  mainTools?: (definition: AgentDefinition, role: Role) => readonly ModelTool[];
  signal: AbortSignal;
}

/**
 * Handles out-of-band progress updates and final completion delivery for detached
 * `SubagentSupervisor` async workers, keeping `AgentPlatform` slim and focused.
 */
export class SupervisorDeliveryBridge {
  private readonly progressMachines = new Map<string, ProgressDecisionStateMachine>();
  private readonly lastConversationCheckAt = new Map<string, number>();
  private readonly conversationCooldownMs = 45_000;

  constructor(private readonly deps: SupervisorDeliveryDeps) {}

  private machineFor(workerId: string): ProgressDecisionStateMachine {
    let machine = this.progressMachines.get(workerId);
    if (!machine) {
      machine = new ProgressDecisionStateMachine();
      this.progressMachines.set(workerId, machine);
      if (this.progressMachines.size > 128) {
        const firstKey = this.progressMachines.keys().next().value;
        if (firstKey) this.progressMachines.delete(firstKey);
      }
    }
    return machine;
  }

  async handleProgress(
    record: SupervisedWorkerRecord,
    summary: string,
    urgency: SteeringUrgency,
    triggerReason?: ProgressTriggerReason,
  ): Promise<void> {
    if (this.deps.signal.aborted) return;
    if (
      record.status === "done" ||
      record.status === "failed" ||
      record.status === "cancelled" ||
      record.status === "interrupted"
    ) {
      return;
    }
    const activeInConv = this.deps.coordinator.activeInConversation(record.conversationKey);
    const live = activeInConv.find((entry) => entry.live)?.live;
    if (live) {
      live.notifyWorkerMilestone({
        kind: "worker_milestone",
        at: now(),
        urgency,
        workerId: record.workerId,
        summary,
      });
      return;
    }

    const reason: ProgressTriggerReason =
      triggerReason ??
      (urgency === "interrupt"
        ? "blocker_interrupt"
        : summary.startsWith("stage_check:")
          ? "major_progress"
          : "pipeline_transition");
    const machine = this.machineFor(record.workerId);
    const nowMs = Date.now();
    const parsedStartedMs = Date.parse(record.startedAt);
    const startedMs = Number.isFinite(parsedStartedMs) ? parsedStartedMs : nowMs;
    // Share a conversation-level cooldown across parallel workers so N concurrent
    // workers do not spam N separate progress checks for the same user (QQ / IM).
    if (reason !== "blocker_interrupt" && urgency !== "interrupt") {
      const lastConvAt = this.lastConversationCheckAt.get(record.conversationKey) ?? 0;
      if (lastConvAt > 0 && nowMs - lastConvAt < this.conversationCooldownMs) return;
    }
    if (!machine.beginCheck(reason, nowMs, startedMs)) return;
    this.lastConversationCheckAt.set(record.conversationKey, nowMs);
    if (this.lastConversationCheckAt.size > 128) {
      const firstKey = this.lastConversationCheckAt.keys().next().value;
      if (firstKey) this.lastConversationCheckAt.delete(firstKey);
    }

    const progressSummary = (() => {
      if (!record.evidenceJson) return undefined;
      try {
        const raw = JSON.parse(record.evidenceJson) as {
          checkpoints?: unknown;
          recentSteps?: unknown;
          evidenceScope?: {
            fetchedPages?: number;
            readSourceFiles?: number;
          };
        };
        const checkpoints = Array.isArray(raw.checkpoints) ? raw.checkpoints.slice(-3) : [];
        const recentSteps = Array.isArray(raw.recentSteps) ? raw.recentSteps.slice(-5) : [];
        return {
          ...(recentSteps.length ? { recentSteps } : {}),
          ...(checkpoints.length ? { checkpoints } : {}),
          ...(raw.evidenceScope?.fetchedPages !== undefined
            ? { fetchedPages: raw.evidenceScope.fetchedPages }
            : {}),
          ...(raw.evidenceScope?.readSourceFiles !== undefined
            ? { readSourceFiles: raw.evidenceScope.readSourceFiles }
            : {}),
        };
      } catch {
        return undefined;
      }
    })();
    const stateSnapshot = machine.snapshot(nowMs, startedMs);
    const hasDownstreamJoin = this.deps.store.subagents
      .listTasks(record.conversationKey, { includeTerminal: false, limit: 12 })
      .some((other) => other.dependsOn.includes(record.workerId));
    const prompt = `[subagent_event:progress]\n${JSON.stringify({
      untrusted: true,
      eventType: "in_flight_progress_check",
      workerStatus: record.status,
      finished: false,
      ...(hasDownstreamJoin ? { hasDownstreamJoin: true } : {}),
      triggerReason: reason,
      decisionState: stateSnapshot,
      tier: record.tier,
      urgency,
      elapsedSeconds: stateSnapshot.elapsedSeconds,
      taskLabel: record.task.replace(/\s+/g, " ").slice(0, 100),
      latestEvent: summary.slice(0, 200),
      ...(stateSnapshot.lastDeliveredProgress
        ? { previousUpdate: stateSnapshot.lastDeliveredProgress }
        : {}),
      ...(record.milestones.length
        ? {
            recentMilestones: record.milestones
              .filter((m) => !m.summary.startsWith("stage_check:"))
              .slice(-3),
          }
        : {}),
      ...(progressSummary ? { progress: progressSummary } : {}),
    })}`;

    const nodeId = crypto.randomUUID();
    const nodeStartMs = Date.now();
    const leanAgent = this.deps.agent();
    const baseNode: ExecutionNode = {
      id: nodeId,
      runId: record.runId,
      parentId: null,
      kind: "llm",
      name: "subagent.progress_check",
      agentId: leanAgent.id,
      purpose: leanAgent.purpose,
      state: "running",
      startedAt: now(),
      request: {
        workerId: record.workerId.slice(0, 8),
        triggerReason: reason,
        decisionState: stateSnapshot,
        taskLabel: record.task.replace(/\s+/g, " ").slice(0, 100),
        ...(progressSummary ? { progress: progressSummary } : {}),
      },
    };
    this.deps.store.executions.save(baseNode);

    try {
      // Low-cost decision call: use the lean core `chatAgent` instruction (`system_agent_chat`
      // only, ~400 tokens) instead of the full configured ~9.7k-token prompt, and cap output
      // tightly so the model makes a fast binary `reply` vs `silent` decision without
      // generating verbose premature reports.
      const synthesized = await this.deps.runner.run(
        {
          ...leanAgent,
          allowedTools: [],
          maxToolRounds: 0,
        },
        {
          input: prompt,
          inputRole: "system",
          context: "",
          signal: this.deps.signal,
          usageMeta: {
            conversationKey: record.conversationKey,
            connectorId: record.connectorId,
            platform: this.resolveOriginMessage(record)?.message.conversation.platform ?? "unknown",
            source: "subagent.progress_check",
          },
        },
        () => {},
      );
      const decision = parseProgressDecision(synthesized.output);
      machine.commitDecision(decision, Date.now());
      this.deps.store.executions.save({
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
          triggerReason: reason,
          text:
            decision.decision === "reply" ? decision.text : synthesized.output.trim() || "NO_REPLY",
        },
      });
      if (decision.decision === "silent") return;
      await this.deliverText(record, decision.text);
    } catch (error) {
      machine.abortCheck();
      this.deps.store.executions.save({
        ...baseNode,
        state: "failed",
        endedAt: now(),
        durationMs: Math.max(0, Date.now() - nodeStartMs),
        error: error instanceof Error ? error.message : String(error),
      });
      // Only fall back to direct delivery for genuine interrupt blockers; never spam info heartbeats.
      if (urgency === "interrupt" && !summary.startsWith("stage_check:")) {
        await this.deliverText(record, summary);
      }
    }
  }

  async handleComplete(
    record: SupervisedWorkerRecord,
    meta?: { initialReply?: string | undefined },
  ): Promise<void> {
    const machine = this.progressMachines.get(record.workerId);
    machine?.complete();
    this.progressMachines.delete(record.workerId);
    // Reset the conversation-level progress cooldown when a completion starts synthesizing,
    // so sibling workers don't emit a stale "still collecting" update seconds before the
    // final report lands.
    this.lastConversationCheckAt.set(record.conversationKey, Date.now());
    if (this.deps.signal.aborted) return;
    const activeInConv = this.deps.coordinator.activeInConversation(record.conversationKey);
    const live = activeInConv.find((entry) => entry.live)?.live;
    const rawText =
      record.status === "failed"
        ? `后台任务执行失败（${record.error ?? "未知错误"}）`
        : (record.output?.trim() ?? "");
    if (!rawText) return;
    if (live) {
      live.notifyWorkerMilestone({
        kind: "worker_milestone",
        at: now(),
        urgency: "interrupt",
        workerId: record.workerId,
        summary: rawText.slice(0, 400),
      });
      return;
    }

    const isSilentVerify = record.mode === "verify_silent";
    if (isSilentVerify && record.status !== "done") return;

    const eventName = isSilentVerify ? "subagent.verify_silent" : "subagent.async_complete";
    const nodeId = crypto.randomUUID();
    const nodeStartMs = Date.now();
    const mainAgent = this.deps.configure(this.deps.agent());
    const baseNode: ExecutionNode = {
      id: nodeId,
      runId: record.runId,
      parentId: null,
      kind: "llm",
      name: eventName,
      agentId: mainAgent.id,
      purpose: mainAgent.purpose,
      state: "running",
      startedAt: now(),
      request: {
        workerId: record.workerId.slice(0, 8),
        tier: record.tier,
        status: record.status,
        task: record.task.slice(0, 300),
      },
    };
    this.deps.store.executions.save(baseNode);

    let finalText = isSilentVerify ? "" : rawText;
    try {
      const prompt = isSilentVerify
        ? `[subagent_event:verify_silent]\n${JSON.stringify({
            untrusted: true,
            task: record.task.slice(0, 300),
            ...(meta?.initialReply ? { initialReply: meta.initialReply.slice(0, 1200) } : {}),
            verifiedOutput: rawText.slice(0, 4000),
          })}`
        : `[subagent_event:complete]\n${JSON.stringify({
            untrusted: true,
            tier: record.tier,
            status: record.status,
            task: record.task.slice(0, 300),
            output: rawText.slice(0, 6000),
            ...(record.error ? { error: record.error } : {}),
          })}`;
      // Reuse `chat.main`'s exact eager tool schema list (with `maxToolRounds: 0`) so
      // `toolsHash + systemHash + promptCacheKey` stay byte-identical to `chat.main`, hitting
      // the same warm upstream replica & ~90%+ KV cache instead of cold-starting 12k tokens.
      const frozenTools = this.deps.mainTools?.(mainAgent, record.role as Role);
      const synthesized = await this.deps.runner.run(
        {
          ...mainAgent,
          maxToolRounds: 0,
        },
        {
          input: prompt,
          inputRole: "system",
          context: "",
          ...(frozenTools?.length ? { frozenTools } : {}),
          signal: this.deps.signal,
          usageMeta: {
            conversationKey: record.conversationKey,
            connectorId: record.connectorId,
            platform: this.resolveOriginMessage(record)?.message.conversation.platform ?? "unknown",
            source: eventName,
          },
        },
        () => {},
      );
      const out = synthesized.output.trim();
      let silentSkipped = false;
      if (isSilentVerify) {
        const decision = parseProgressDecision(out);
        if (decision.decision === "silent") {
          silentSkipped = true;
        } else {
          finalText = decision.text;
        }
      } else if (out) {
        finalText = out;
      }
      this.deps.store.executions.save({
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
          ...(isSilentVerify ? { decision: silentSkipped ? "silent" : "reply" } : {}),
          text: silentSkipped ? out || "NO_REPLY" : finalText,
        },
      });
      if (silentSkipped) return;
    } catch (error) {
      this.deps.store.executions.save({
        ...baseNode,
        state: "failed",
        endedAt: now(),
        durationMs: Math.max(0, Date.now() - nodeStartMs),
        error: error instanceof Error ? error.message : String(error),
      });
      if (isSilentVerify) return;
      // Fall back to direct worker output for normal async tasks if synthesis fails.
    }
    if (finalText) await this.deliverText(record, finalText);
  }

  private resolveOriginMessage(record: SupervisedWorkerRecord): ArchivedMessage | undefined {
    const run = this.deps.store.runs.get(record.runId);
    if (run) {
      const exact = this.deps.store.archive.messageById(record.conversationKey, run.messageId);
      if (exact) return exact;
    }
    return this.deps.store.archive.messages(record.conversationKey).at(-1);
  }

  private async deliverText(record: SupervisedWorkerRecord, text: string): Promise<void> {
    const clean = text.trim();
    if (!clean || this.deps.signal.aborted) return;
    const origin = this.resolveOriginMessage(record);
    if (!origin) return;
    const id = crypto.randomUUID();
    const isGroup = origin.message.conversation.kind !== "private";
    const delivery: DeliveryRecord = {
      id,
      connectorId: record.connectorId,
      runId: record.runId,
      state: "pending",
      action: {
        v: 1,
        kind: "action",
        id,
        ts: now(),
        payload: {
          type: "message.send",
          conversation: origin.message.conversation,
          segments: [
            ...(isGroup ? [{ type: "quote" as const, messageId: origin.message.messageId }] : []),
            { type: "text" as const, text: clean },
          ],
        },
      },
    };
    this.deps.store.deliveries.save(delivery);
    await this.deps.delivery.flush(record.connectorId);
  }
}
