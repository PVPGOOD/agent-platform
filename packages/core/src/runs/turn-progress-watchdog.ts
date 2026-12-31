import type { AgentDefinition } from "@agent-platform/domains";
import type { ModelTool } from "@agent-platform/models";
import type { ArchivedMessage, PlatformStore } from "@agent-platform/store";
import type { LiveRun } from "../agents/live-run.js";
import type { AgentRunner } from "../agents/runner.js";
import {
  ProgressDecisionKind,
  ProgressNodeName,
  ProgressPhase,
  ProgressTriggerReasonEnum,
  SUPERVISOR_LIMITS,
} from "../agents/supervisor-enums.js";
import { evaluateProgressDecision } from "./progress-check.js";
import { ProgressDecisionStateMachine } from "./progress-state-machine.js";
import type { ActiveRunState } from "./run-coordinator.js";

export interface TurnProgressWatchdogOptions {
  store: PlatformStore;
  runner: AgentRunner;
  agent: () => AgentDefinition;
  frozenTools?: readonly ModelTool[] | undefined;
  archived: ArchivedMessage;
  runId: string;
  userInput: string;
  runStartedAtMs: number;
  activeRun?: ActiveRunState | undefined;
  live?: LiveRun | undefined;
  tryAcquireConversationCooldown?: ((conversationKey: string, nowMs: number) => boolean) | undefined;
  enabled: boolean;
  signal: AbortSignal;
}

/**
 * Per-turn user-wait watchdog that reuses `ProgressDecisionStateMachine` + `evaluateProgressDecision`
 * to alert `chat.main` whenever an in-flight main turn stays silent too long (e.g. multi-round tool
 * loops or sync waits), letting the model decide freely whether to emit a brief progress update.
 */
export class TurnProgressWatchdog {
  private readonly machine = new ProgressDecisionStateMachine({
    initialWaitMs: SUPERVISOR_LIMITS.turnWatchdogInitialWaitMs,
  });
  private readonly recentSteps: string[] = [];
  private readonly turnAbort = new AbortController();
  private lastUserVisibleAtMs: number;
  private settled = false;
  private checkInFlight = false;
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(private readonly opts: TurnProgressWatchdogOptions) {
    this.lastUserVisibleAtMs = opts.runStartedAtMs;
    if (opts.enabled && opts.activeRun && opts.live) {
      this.timer = setInterval(() => this.tick(), SUPERVISOR_LIMITS.turnWatchdogTickMs);
      this.timer.unref?.();
    }
  }

  markUserVisible(atMs = Date.now()): void {
    this.lastUserVisibleAtMs = atMs;
  }

  recordTrace(stage: string, detail: string): void {
    if (stage === "tool.start" && detail && detail !== "send_message") {
      this.recentSteps.push(detail);
      if (this.recentSteps.length > 10) this.recentSteps.shift();
    }
  }

  stop(): void {
    this.settled = true;
    this.machine.complete();
    if (!this.turnAbort.signal.aborted) {
      this.turnAbort.abort();
    }
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  private tick(): void {
    const { activeRun, live, signal } = this.opts;
    if (
      this.settled ||
      this.checkInFlight ||
      !activeRun ||
      !live ||
      activeRun.outputDelivered ||
      live.question ||
      signal.aborted
    ) {
      return;
    }
    const nowMs = Date.now();
    const activeWorkers = live.preview;
    // Avoid racing against `chat.main`'s initial synthesis call before any tool or worker starts;
    // only escalate an idle first turn if it stays silent past `turnWatchdogIdleFirstTurnMs`.
    if (
      this.recentSteps.length === 0 &&
      activeWorkers.length === 0 &&
      nowMs - this.lastUserVisibleAtMs < SUPERVISOR_LIMITS.turnWatchdogIdleFirstTurnMs
    ) {
      return;
    }
    if (
      !this.machine.canTrigger(
        ProgressTriggerReasonEnum.LongWait,
        nowMs,
        this.lastUserVisibleAtMs,
      )
    ) {
      return;
    }
    if (
      this.opts.tryAcquireConversationCooldown &&
      !this.opts.tryAcquireConversationCooldown(this.opts.archived.conversationKey, nowMs)
    ) {
      return;
    }
    if (
      !this.machine.beginCheck(ProgressTriggerReasonEnum.LongWait, nowMs, this.lastUserVisibleAtMs)
    ) {
      return;
    }
    this.checkInFlight = true;
    const secondsSinceLastReply = Math.max(
      1,
      Math.round((nowMs - this.lastUserVisibleAtMs) / 1000),
    );
    const checkSignal = AbortSignal.any([signal, this.turnAbort.signal]);
    void evaluateProgressDecision({
      store: this.opts.store,
      runner: this.opts.runner,
      agent: this.opts.agent(),
      machine: this.machine,
      signal: checkSignal,
      runId: this.opts.runId,
      conversationKey: this.opts.archived.conversationKey,
      connectorId: this.opts.archived.connectorId,
      platform: this.opts.archived.message.conversation.platform,
      phase: ProgressPhase.MainTurnRunning,
      nodeName: ProgressNodeName.TurnCheck,
      reason: ProgressTriggerReasonEnum.LongWait,
      nowMs,
      startedMs: this.opts.runStartedAtMs,
      secondsSinceLastReply,
      taskLabel: this.opts.userInput,
      recentSteps: this.recentSteps.slice(-6),
      ...(activeWorkers.length ? { activeWorkers } : {}),
      ...(this.opts.frozenTools?.length ? { frozenTools: this.opts.frozenTools } : {}),
    })
      .then(async (decision) => {
        if (
          decision?.decision === ProgressDecisionKind.Reply &&
          !this.settled &&
          !activeRun.outputDelivered &&
          !live.question &&
          !signal.aborted
        ) {
          await live.send(decision.text);
        }
      })
      .catch(() => undefined)
      .finally(() => {
        this.checkInFlight = false;
      });
  }
}
