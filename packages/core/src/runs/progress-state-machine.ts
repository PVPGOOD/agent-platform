import {
  PROGRESS_MACHINE_DEFAULTS,
  ProgressDecisionKind,
  ProgressDecisionStateEnum,
  ProgressTriggerReasonEnum,
} from "../agents/supervisor-enums.js";

export type ProgressDecisionState = `${ProgressDecisionStateEnum}`;

export type ProgressTriggerReason = `${ProgressTriggerReasonEnum}`;

export type ProgressDecision =
  | {
      decision: ProgressDecisionKind.Reply | "reply";
      text: string;
      nextCheckSeconds?: number | undefined;
    }
  | { decision: ProgressDecisionKind.Silent | "silent"; nextCheckSeconds?: number | undefined };

export interface ProgressStateMachineConfig {
  initialWaitMs?: number | undefined;
  replyCooldownMs?: number | undefined;
  silentBackoffMs?: readonly number[] | undefined;
  progressCooldownMs?: number | undefined;
  maxChecks?: number | undefined;
  maxReplies?: number | undefined;
}

export interface ProgressStateSnapshot {
  state: ProgressDecisionState;
  elapsedSeconds: number;
  secondsSinceLastReply?: number | undefined;
  checkCount: number;
  replyCount: number;
  consecutiveSilences: number;
  lastTriggerReason?: ProgressTriggerReason | undefined;
  lastDeliveredProgress?: string | undefined;
}

const DEFAULT_INITIAL_WAIT_MS = PROGRESS_MACHINE_DEFAULTS.initialWaitMs;
const DEFAULT_REPLY_COOLDOWN_MS = PROGRESS_MACHINE_DEFAULTS.replyCooldownMs;
const DEFAULT_PROGRESS_COOLDOWN_MS = PROGRESS_MACHINE_DEFAULTS.progressCooldownMs;
const DEFAULT_SILENT_BACKOFF_MS = PROGRESS_MACHINE_DEFAULTS.silentBackoffMs;
const DEFAULT_MAX_CHECKS = PROGRESS_MACHINE_DEFAULTS.maxChecks;
const DEFAULT_MAX_REPLIES = PROGRESS_MACHINE_DEFAULTS.maxReplies;
const MIN_ADAPTIVE_CHECK_SECONDS = PROGRESS_MACHINE_DEFAULTS.minAdaptiveCheckSeconds;
const MAX_ADAPTIVE_CHECK_SECONDS = PROGRESS_MACHINE_DEFAULTS.maxAdaptiveCheckSeconds;

function stripCodeFence(raw: string): string {
  const match = raw.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  return match ? match[1]!.trim() : raw;
}

function parseNextCheckSeconds(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value)) return undefined;
  return Math.min(
    MAX_ADAPTIVE_CHECK_SECONDS,
    Math.max(MIN_ADAPTIVE_CHECK_SECONDS, Math.round(value)),
  );
}

/**
 * Parses the model's progress-check output into an explicit binary decision:
 * `reply` (deliver text to user) or `silent` (stay quiet), plus optional adaptive
 * `nextCheckSeconds` cadence chosen by the model.
 *
 * Supports:
 * - Structured JSON: `{"decision":"silent","nextCheckSeconds":25}` /
 *   `{"decision":"reply","message":"...","nextCheckSeconds":40}`
 *   (also accepts `action` / `text` aliases)
 * - Sentinel tokens: `NO_REPLY`, `[SILENT]`, `SILENT`
 * - Plain natural language reply text (backward-compatible)
 */
export function parseProgressDecision(raw: string): ProgressDecision {
  const trimmed = raw.trim();
  if (!trimmed) return { decision: "silent" };
  if (/^(?:NO_REPLY|\[?SILENT\]?)$/i.test(trimmed)) return { decision: "silent" };

  const candidate = stripCodeFence(trimmed);
  if (candidate.startsWith("{") && candidate.endsWith("}")) {
    try {
      const parsed = JSON.parse(candidate) as Record<string, unknown>;
      const nextCheckSeconds = parseNextCheckSeconds(parsed.nextCheckSeconds);
      const kind =
        typeof parsed.decision === "string"
          ? parsed.decision.toLowerCase()
          : typeof parsed.action === "string"
            ? parsed.action.toLowerCase()
            : "";
      if (kind === "silent" || kind === "no_reply" || kind === "skip") {
        return nextCheckSeconds === undefined
          ? { decision: "silent" }
          : { decision: "silent", nextCheckSeconds };
      }
      if (kind === "reply" || kind === "notify") {
        const msg =
          typeof parsed.message === "string"
            ? parsed.message.trim()
            : typeof parsed.text === "string"
              ? parsed.text.trim()
              : "";
        if (!msg) {
          return nextCheckSeconds === undefined
            ? { decision: "silent" }
            : { decision: "silent", nextCheckSeconds };
        }
        return nextCheckSeconds === undefined
          ? { decision: "reply", text: msg }
          : { decision: "reply", text: msg, nextCheckSeconds };
      }
    } catch {
      // Fall through to plain text reply.
    }
  }

  return { decision: "reply", text: trimmed };
}

/**
 * Per-worker state machine governing when to ask the main model whether to
 * emit a staged progress reply (`reply`) or stay quiet (`silent`).
 *
 * Transitions:
 *   observing -> check_pending -> notified | suppressed
 *   notified | suppressed -> check_pending (when trigger satisfies cooldown/backoff)
 *   check_pending -> previousState (on abort / synthesis failure)
 *   any -> completed (terminal)
 */
export class ProgressDecisionStateMachine {
  private currentState: ProgressDecisionState = "observing";
  private previousState: Exclude<ProgressDecisionState, "check_pending" | "completed"> =
    "observing";
  private lastCheckAt = 0;
  private lastNotifiedAt = 0;
  private lastDecisionAt = 0;
  private adaptiveWaitMs?: number | undefined;
  private lastTrigger?: ProgressTriggerReason | undefined;
  private lastDeliveredText?: string | undefined;
  private checks = 0;
  private replies = 0;
  private silences = 0;

  private readonly initialWaitMs: number;
  private readonly replyCooldownMs: number;
  private readonly progressCooldownMs: number;
  private readonly silentBackoffMs: readonly number[];
  private readonly maxChecks: number;
  private readonly maxReplies: number;

  constructor(config: ProgressStateMachineConfig = {}) {
    this.initialWaitMs = config.initialWaitMs ?? DEFAULT_INITIAL_WAIT_MS;
    this.replyCooldownMs = config.replyCooldownMs ?? DEFAULT_REPLY_COOLDOWN_MS;
    this.progressCooldownMs = config.progressCooldownMs ?? DEFAULT_PROGRESS_COOLDOWN_MS;
    this.silentBackoffMs = config.silentBackoffMs ?? DEFAULT_SILENT_BACKOFF_MS;
    this.maxChecks = config.maxChecks ?? DEFAULT_MAX_CHECKS;
    this.maxReplies = config.maxReplies ?? DEFAULT_MAX_REPLIES;
  }

  get state(): ProgressDecisionState {
    return this.currentState;
  }

  get checkCount(): number {
    return this.checks;
  }

  get replyCount(): number {
    return this.replies;
  }

  get consecutiveSilences(): number {
    return this.silences;
  }

  get lastDeliveredProgress(): string | undefined {
    return this.lastDeliveredText;
  }

  canTrigger(reason: ProgressTriggerReason, nowMs: number, startedMs: number): boolean {
    if (
      this.currentState === ProgressDecisionStateEnum.Completed ||
      this.currentState === ProgressDecisionStateEnum.CheckPending
    )
      return false;
    if (reason === ProgressTriggerReasonEnum.BlockerInterrupt) return true;
    if (this.checks >= this.maxChecks || this.replies >= this.maxReplies) return false;

    const elapsedMs = Math.max(0, nowMs - startedMs);
    if (reason === ProgressTriggerReasonEnum.LongWait) {
      if (elapsedMs < this.initialWaitMs) return false;
      if (this.currentState === ProgressDecisionStateEnum.Notified) {
        const wait = Math.max(this.replyCooldownMs, this.adaptiveWaitMs ?? 0);
        return nowMs - this.lastNotifiedAt >= wait;
      }
      if (this.currentState === ProgressDecisionStateEnum.Suppressed) {
        const idx = Math.min(Math.max(0, this.silences - 1), this.silentBackoffMs.length - 1);
        const fallback = this.silentBackoffMs[idx] ?? DEFAULT_INITIAL_WAIT_MS;
        const wait = this.adaptiveWaitMs ?? fallback;
        return nowMs - this.lastDecisionAt >= wait;
      }
      return true;
    }

    // `major_progress`, `batch_partial`, and `pipeline_transition` can wake immediately
    // after a silent `long_wait`, subject only to a short cooldown so rapid bursts don't spam.
    if (this.currentState === ProgressDecisionStateEnum.Notified) {
      return nowMs - this.lastNotifiedAt >= this.replyCooldownMs;
    }
    if (this.lastCheckAt > 0 && nowMs - this.lastCheckAt < this.progressCooldownMs) {
      return false;
    }
    return true;
  }

  beginCheck(reason: ProgressTriggerReason, nowMs: number, startedMs: number): boolean {
    if (!this.canTrigger(reason, nowMs, startedMs)) return false;
    this.previousState = this.currentState as Exclude<
      ProgressDecisionState,
      "check_pending" | "completed"
    >;
    this.currentState = "check_pending";
    this.lastCheckAt = nowMs;
    this.lastTrigger = reason;
    this.checks += 1;
    return true;
  }

  commitDecision(decision: ProgressDecision, nowMs: number): void {
    if (this.currentState === "completed") return;
    this.lastDecisionAt = nowMs;
    this.adaptiveWaitMs =
      decision.nextCheckSeconds !== undefined ? decision.nextCheckSeconds * 1000 : undefined;
    if (decision.decision === "reply") {
      this.currentState = "notified";
      this.lastNotifiedAt = nowMs;
      this.lastDeliveredText = decision.text;
      this.replies += 1;
      this.silences = 0;
    } else {
      this.currentState = "suppressed";
      this.silences += 1;
    }
  }

  abortCheck(): void {
    if (this.currentState === "check_pending") {
      this.currentState = this.previousState;
    }
  }

  /**
   * Transitions a failed non-aborted progress check (e.g. upstream 429/5xx) into
   * `suppressed` backoff so watchdogs never spin in a zero-cooldown retry storm.
   */
  failCheck(nowMs: number): void {
    if (this.currentState === "completed") return;
    this.lastDecisionAt = nowMs;
    this.adaptiveWaitMs = undefined;
    this.currentState = "suppressed";
    this.silences += 1;
  }

  complete(): void {
    this.currentState = "completed";
  }

  snapshot(nowMs: number, startedMs: number): ProgressStateSnapshot {
    const elapsedSeconds = Math.max(1, Math.round((nowMs - startedMs) / 1000));
    const secondsSinceLastReply =
      this.lastNotifiedAt > 0
        ? Math.max(0, Math.round((nowMs - this.lastNotifiedAt) / 1000))
        : undefined;
    return {
      state: this.currentState === "check_pending" ? this.previousState : this.currentState,
      elapsedSeconds,
      ...(secondsSinceLastReply !== undefined ? { secondsSinceLastReply } : {}),
      checkCount: this.checks,
      replyCount: this.replies,
      consecutiveSilences: this.silences,
      ...(this.lastTrigger ? { lastTriggerReason: this.lastTrigger } : {}),
      ...(this.lastDeliveredText
        ? { lastDeliveredProgress: this.lastDeliveredText.slice(0, 300) }
        : {}),
    };
  }
}
