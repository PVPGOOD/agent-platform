import type { DeliveryRecord, PlatformStore } from "@agent-platform/store";
import type { DeliveryQueue } from "./queue.js";

/**
 * Default human-like IM bubble cadence limits (ms).
 * At high generation speeds (~150–200 tok/s), consecutive `<msg>` segments otherwise
 * arrive in ~100–200ms and feel robotic. Subtracting real generation elapsed time keeps
 * slow turns snappy (0ms extra lag) while pacing fast bursts naturally.
 */
export const BUBBLE_CADENCE_DEFAULTS = {
  baseMs: 360,
  msPerChar: 22,
  minDelayMs: 450,
  maxDelayMs: 1_650,
  maxBurstBubbles: 4,
} as const;

export interface BubbleCadenceOptions {
  baseMs?: number;
  msPerChar?: number;
  minDelayMs?: number;
  maxDelayMs?: number;
  maxBurstBubbles?: number;
  /** Set false in deterministic fast tests or recovery replies to skip inter-bubble sleeps. */
  enabled?: boolean;
}

export function isSilentReplyText(text: string): boolean {
  return /^(?:NO_REPLY|\[?SILENT\]?)$/i.test(text.trim());
}

/**
 * Computes how long (ms) to pause before sending a follow-up bubble so multi-bubble
 * replies land at a natural human typing/reading rhythm rather than machine-gunning.
 */
export function computeBubbleCadenceDelayMs(
  segmentText: string,
  elapsedSincePrevMs: number,
  options?: BubbleCadenceOptions,
): number {
  if (options?.enabled === false) return 0;
  const baseMs = options?.baseMs ?? BUBBLE_CADENCE_DEFAULTS.baseMs;
  const msPerChar = options?.msPerChar ?? BUBBLE_CADENCE_DEFAULTS.msPerChar;
  const minDelayMs = options?.minDelayMs ?? BUBBLE_CADENCE_DEFAULTS.minDelayMs;
  const maxDelayMs = options?.maxDelayMs ?? BUBBLE_CADENCE_DEFAULTS.maxDelayMs;
  const visibleChars = segmentText.trim().length;
  const targetMs = Math.max(
    minDelayMs,
    Math.min(maxDelayMs, Math.round(baseMs + visibleChars * msPerChar)),
  );
  const elapsed = Math.max(0, elapsedSincePrevMs);
  return Math.max(0, Math.round(targetMs - elapsed));
}

/**
 * Caps runaway multi-bubble splits by merging overflow segments into the final bubble
 * so a single turn never floods a chat with excessive messages.
 */
export function coalesceSegments(
  segments: readonly string[],
  maxBubbles: number = BUBBLE_CADENCE_DEFAULTS.maxBurstBubbles,
): string[] {
  const clean = segments.map((s) => s.trim()).filter((s) => s && !isSilentReplyText(s));
  const limit = Math.max(1, Math.floor(maxBubbles));
  if (clean.length <= limit) return clean;
  return [...clean.slice(0, limit - 1), clean.slice(limit - 1).join("\n\n")];
}

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0 || signal?.aborted) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    timer.unref?.();
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export interface SegmentDispatcherDeps {
  store: PlatformStore;
  delivery: DeliveryQueue;
  connectorId: string;
  signal?: AbortSignal;
  cadence?: BubbleCadenceOptions;
  createDelivery: (text: string, index: number) => DeliveryRecord;
  onDelivered?: (index: number, text: string) => void;
}

/**
 * Single source of truth for ordered, human-paced multi-bubble delivery shared across
 * live streaming (`AgentPlatform`) and async completions (`SupervisorDeliveryBridge`).
 *
 * - First bubble dispatches immediately (zero added TTFT).
 * - Follow-up bubbles wait only the remaining human typing cadence after subtracting
 *   actual generation elapsed time.
 * - Oversized individual bubbles still split safely along connector max-length limits.
 */
export class SegmentDeliveryDispatcher {
  private chain: Promise<void> = Promise.resolve();
  private deliveredCount = 0;
  private lastSentAtMs: number | null = null;

  constructor(private readonly deps: SegmentDispatcherDeps) {}

  get count(): number {
    return this.deliveredCount;
  }

  /** Enqueues a single completed segment (e.g. from streaming `onSegment`). */
  enqueue(rawSegment: string): void {
    const trimmed = rawSegment.trim();
    if (!trimmed || isSilentReplyText(trimmed)) return;
    const chunks = this.deps.delivery.splitText(this.deps.connectorId, trimmed);
    for (const chunk of chunks) {
      this.enqueueChunk(chunk);
    }
  }

  /** Enqueues a finalized batch of segments, coalescing bursts above `maxBurstBubbles`. */
  enqueueBatch(segments: readonly string[]): void {
    const maxBubbles =
      this.deps.cadence?.maxBurstBubbles ?? BUBBLE_CADENCE_DEFAULTS.maxBurstBubbles;
    const remainingSlots = Math.max(1, maxBubbles - this.deliveredCount);
    const bounded = coalesceSegments(segments, remainingSlots);
    for (const segment of bounded) {
      this.enqueue(segment);
    }
  }

  /** Waits until all queued bubbles have been paced, persisted, and flushed. */
  async flushAll(): Promise<number> {
    await this.chain;
    return this.deliveredCount;
  }

  private enqueueChunk(chunk: string): void {
    this.chain = this.chain
      .then(async () => {
        if (this.deps.signal?.aborted) return;
        if (this.lastSentAtMs !== null) {
          const elapsedMs = performance.now() - this.lastSentAtMs;
          const waitMs = computeBubbleCadenceDelayMs(chunk, elapsedMs, this.deps.cadence);
          if (waitMs > 0) {
            await sleepAbortable(waitMs, this.deps.signal);
            if (this.deps.signal?.aborted) return;
          }
        }
        const index = this.deliveredCount;
        const delivery = this.deps.createDelivery(chunk, index);
        this.deliveredCount++;
        this.deps.store.deliveries.save(delivery);
        this.deps.onDelivered?.(index, chunk);
        await this.deps.delivery.flush(this.deps.connectorId);
        this.lastSentAtMs = performance.now();
      })
      .catch(() => {});
  }
}
