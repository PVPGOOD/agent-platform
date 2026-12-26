import { now } from "@agent-platform/protocol";

export type SteeringUrgency = "info" | "interrupt";

export type SteeringEvent =
  | {
      kind: "user_steer";
      at: string;
      urgency: SteeringUrgency;
      actorId: string;
      text: string;
      messageId?: string | undefined;
    }
  | {
      kind: "worker_milestone";
      at: string;
      urgency: SteeringUrgency;
      workerId: string;
      summary: string;
      reason?: string | undefined;
    }
  | {
      kind: "worker_done";
      at: string;
      urgency: "interrupt";
      workerId: string;
      status: "done" | "failed" | "aborted";
      summary: string;
    }
  | {
      kind: "verify_diff";
      at: string;
      urgency: "interrupt";
      targetMessageId: string;
      correction: string;
    };

export type SteeringEventInput =
  | Omit<Extract<SteeringEvent, { kind: "user_steer" }>, "at">
  | Omit<Extract<SteeringEvent, { kind: "worker_milestone" }>, "at">
  | Omit<Extract<SteeringEvent, { kind: "worker_done" }>, "at">
  | Omit<Extract<SteeringEvent, { kind: "verify_diff" }>, "at">;

type InterruptListener = (event: SteeringEvent) => void;

/**
 * Unified typed mid-run event bus replacing ad-hoc mailboxes across
 * `RunCoordinator.pendingEvents`, `LiveRun.handoffs`, and `WorkerControl.inbox`.
 * Supports immediate `interrupt` wakeups for blockers, forks, user steering, and `verify_diff`.
 */
export class SteeringChannel {
  private readonly queue: SteeringEvent[] = [];
  private readonly listeners = new Set<InterruptListener>();

  constructor(private readonly maxQueueSize = 32) {}

  emit(input: SteeringEventInput): SteeringEvent {
    const event = { ...input, at: now() } as SteeringEvent;
    if (this.queue.length >= this.maxQueueSize) {
      // Preserve interrupt events by dropping the oldest info event first.
      const infoIdx = this.queue.findIndex((item) => item.urgency === "info");
      this.queue.splice(infoIdx >= 0 ? infoIdx : 0, 1);
    }
    this.queue.push(event);
    if (event.urgency === "interrupt") {
      for (const listener of [...this.listeners]) {
        try {
          listener(event);
        } catch {
          // Listener errors must never block event propagation.
        }
      }
    }
    return event;
  }

  hasPending(): boolean {
    return this.queue.length > 0;
  }

  hasInterrupt(): boolean {
    return this.queue.some((item) => item.urgency === "interrupt");
  }

  drain(filter?: (event: SteeringEvent) => boolean): SteeringEvent[] {
    if (!filter) return this.queue.splice(0, this.queue.length);
    const matched: SteeringEvent[] = [];
    const remaining: SteeringEvent[] = [];
    for (const event of this.queue) {
      if (filter(event)) matched.push(event);
      else remaining.push(event);
    }
    this.queue.length = 0;
    this.queue.push(...remaining);
    return matched;
  }

  onInterrupt(listener: InterruptListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  waitForInterrupt(signal: AbortSignal): Promise<SteeringEvent | null> {
    if (signal.aborted) return Promise.resolve(null);
    const existing = this.queue.find((item) => item.urgency === "interrupt");
    if (existing) return Promise.resolve(existing);
    return new Promise<SteeringEvent | null>((resolve) => {
      const done = (event: SteeringEvent | null) => {
        unsubscribe();
        signal.removeEventListener("abort", onAbort);
        resolve(event);
      };
      const onAbort = () => done(null);
      const unsubscribe = this.onInterrupt((event) => done(event));
      signal.addEventListener("abort", onAbort, { once: true });
    });
  }
}

/**
 * Formats drained steering events as compact JSONL for injection into the trailing context
 * (never breaking prefix KV Cache).
 */
export function formatSteeringJsonl(events: readonly SteeringEvent[]): string {
  return events.map((event) => JSON.stringify(event)).join("\n");
}
