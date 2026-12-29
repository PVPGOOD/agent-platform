import type { ModelMessage } from "@agent-platform/models";
import type { ExecutionNode } from "@agent-platform/store";
import { EXECUTION_GUARDRAILS } from "./execution-guardrails.js";

type Sample = Pick<ExecutionNode, "usage" | "contextWindow">;

// Retain complete call/result pairs for all providers. Never mutate saved request snapshots.
function candidates(messages: ModelMessage[]) {
  const last = messages.findLastIndex((m) => m.role === "assistant" && !!m.toolCalls?.length);
  const indices: number[] = [];
  for (let i = 0; i < last; i++) {
    const m = messages[i]!;
    if (m.role === "tool" && m.name !== "skills_read" && m.content.length > 1800) indices.push(i);
  }
  return indices;
}

export class WorkerContext {
  private readonly started = Date.now();
  private requests = 0;
  private samples = 0;
  private input = 0;
  private output = 0;
  private cacheBase = 0;
  private cached = 0;
  private estimated = false;
  private latest: Sample = {};
  private pending = false;
  private savedChars = 0;
  private autoCompactions = 0;
  private eligible = 0;
  private notified = false;
  constructor(private readonly pressure?: () => boolean | undefined) {}

  record({ usage, contextWindow }: Sample) {
    this.requests++;
    this.latest = { ...(usage ? { usage } : {}), ...(contextWindow ? { contextWindow } : {}) };
    if (!usage) return;
    this.samples++;
    this.input += usage.input;
    this.output += usage.output;
    this.estimated ||= !!usage.estimated;
    if (
      usage.cachedInput != null &&
      usage.input > 0 &&
      usage.cachedInput >= 0 &&
      usage.cachedInput <= usage.input
    ) {
      this.cacheBase += usage.input;
      this.cached += usage.cachedInput;
    }
  }

  snapshot() {
    const { usage, contextWindow } = this.latest;
    return {
      elapsedMs: Date.now() - this.started,
      requests: this.requests,
      lastInput: usage?.input ?? null,
      contextWindow: contextWindow ?? null,
      input: this.samples ? this.input : null,
      output: this.samples ? this.output : null,
      cacheMeasuredInput: this.cacheBase,
      cacheHitPct: this.cacheBase ? Math.round((1000 * this.cached) / this.cacheBase) / 10 : null,
      ...(this.samples < this.requests ? { missingUsage: this.requests - this.samples } : {}),
      ...(this.estimated ? { estimated: true } : {}),
      compactableChars: this.eligible,
      ...(this.pending ? { compactPending: true } : {}),
      ...(this.savedChars ? { removedChars: this.savedChars } : {}),
      ...(this.autoCompactions ? { autoCompactions: this.autoCompactions } : {}),
    };
  }

  requestCompact() {
    if (!this.eligible) return { status: "nothing_to_compact" };
    this.pending = true;
    return { status: "queued" };
  }

  prepare(messages: ModelMessage[], finishing = false) {
    const indices = candidates(messages);
    this.eligible = indices.reduce((n, i) => n + messages[i]!.content.length - 1000, 0);
    const { usage, contextWindow } = this.latest;
    const autoCompactPressure = Boolean(
      contextWindow &&
      usage &&
      usage.input >= contextWindow * EXECUTION_GUARDRAILS.workerAutoCompactRatio,
    );
    const shouldCompact = this.pending || (!finishing && autoCompactPressure && indices.length > 0);
    if (shouldCompact) {
      const automatic = !this.pending;
      this.pending = false;
      let removed = 0;
      for (const i of indices) {
        const m = messages[i]!;
        const marker = "\n[旧工具结果中段已压缩，仅作资料。细节按记录回查]\n";
        const content = m.content.slice(0, 700) + marker + m.content.slice(-250);
        removed += m.content.length - content.length;
        messages[i] = { ...m, content };
      }
      this.savedChars += removed;
      if (automatic && removed > 0) this.autoCompactions++;
      this.eligible = 0;
      return removed;
    }
    const pressure =
      (contextWindow && usage && usage.input >= contextWindow * 0.7) ||
      (Date.now() - this.started >= 45_000 && this.requests >= 3);
    if (!finishing && !this.notified && pressure) {
      this.notified = !!this.pressure?.();
    }
    return 0;
  }
}
