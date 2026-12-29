import { memoryAgent, type AgentDefinition } from "@agent-platform/domains";
import type { ModelRouter } from "@agent-platform/models";
import { messageText, now } from "@agent-platform/protocol";
import type { ArchivedMessage, PlatformStore } from "@agent-platform/store";
import {
  estimateMemoryMessageTokens,
  isLowSignalMemoryBatch,
  MEMORY_BATCH_DEBOUNCE_MS,
  MEMORY_BATCH_MAX_WAIT_MS,
  MEMORY_BATCH_MESSAGES,
  MEMORY_BATCH_TOKENS,
} from "../agents/memory-organizer.js";
import type { MemoryService } from "../agents/memory-service.js";
import type { AgentRunner } from "../agents/runner.js";

export interface MemoryBatchSchedulerDeps {
  store: PlatformStore;
  runner: AgentRunner;
  memory: MemoryService;
  router: () => ModelRouter;
  configure: (definition: AgentDefinition) => AgentDefinition;
  signal: AbortSignal;
  trackBackgroundTask: (task: Promise<void>) => void;
}

/**
 * Owns per-conversation background memory batching, debounce/max-wait timers,
 * pre-compaction flushes, and the runtime enable/disable toggle.
 */
export class MemoryBatchScheduler {
  private readonly jobs = new Map<string, Promise<void>>();
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly firstSeen = new Map<string, number>();
  private readonly organizingIds = new Set<string>();
  private enabled = true;

  constructor(private readonly deps: MemoryBatchSchedulerDeps) {}

  isEnabled(): boolean {
    return this.enabled;
  }

  setEnabled(enabled: boolean): void {
    this.enabled = enabled;
    if (!enabled) {
      this.clearTimers();
    }
  }

  hasPendingTimers(): boolean {
    return this.timers.size > 0;
  }

  isOrganizing(messageId: string): boolean {
    return this.organizingIds.has(messageId);
  }

  flushAllTimers(): void {
    for (const key of this.timers.keys()) this.flushBatch(key);
  }

  clearTimers(): void {
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
    this.firstSeen.clear();
  }

  discardPending(conversationKey: string): void {
    const key = `memory.pending:${conversationKey}`;
    clearTimeout(this.timers.get(key));
    this.timers.delete(key);
    this.firstSeen.delete(key);
    const pending = this.deps.store.settings.get<string[]>(key) ?? [];
    for (const id of pending) this.organizingIds.delete(id);
    this.deps.store.settings.delete(key);
  }

  schedule(archived: ArchivedMessage): void {
    if (this.deps.signal.aborted || !this.enabled) return;
    if (archived.self || !messageText(archived.message).trim()) return;
    if (!this.deps.router().options("memory", memoryAgent.id).length) return;
    const key = `memory.pending:${archived.conversationKey}`;
    const pending = this.deps.store.settings.get<string[]>(key) ?? [];
    if (!pending.includes(archived.id)) {
      this.deps.store.settings.set(key, [...pending, archived.id]);
    }
    this.armBatch(key);
  }

  resumePending(): void {
    if (!this.enabled) return;
    for (const key of this.deps.store.settings.keys("memory.pending:")) this.armBatch(key);
  }

  async flushPending(conversationKey: string): Promise<void> {
    if (!this.enabled) return;
    const key = `memory.pending:${conversationKey}`;
    if (!this.deps.router().options("memory", memoryAgent.id).length) return;
    for (let attempt = 0; attempt < 8; attempt++) {
      if (this.deps.signal.aborted) return;
      const hasPending =
        this.timers.has(key) || (this.deps.store.settings.get<string[]>(key)?.length ?? 0) > 0;
      if (!hasPending && !this.jobs.has(key)) return;
      if (!this.jobs.has(key)) this.flushBatch(key);
      const job = this.jobs.get(key);
      if (!job) return;
      await job.catch(() => {});
    }
  }

  private armBatch(key: string): void {
    if (this.deps.signal.aborted || !this.enabled) return;
    const pending = this.deps.store.settings.get<string[]>(key) ?? [];
    if (!pending.length || !this.deps.router().options("memory", memoryAgent.id).length) {
      this.firstSeen.delete(key);
      return;
    }
    const nowMs = Date.now();
    const firstSeen = this.firstSeen.get(key) ?? nowMs;
    if (!this.firstSeen.has(key)) this.firstSeen.set(key, firstSeen);
    for (const id of pending) this.organizingIds.add(id);
    if (this.jobs.has(key)) return;
    const candidates = this.deps.store.archive.messagesByRawIds(
      pending.slice(0, MEMORY_BATCH_MESSAGES),
    );
    const tokens = [...candidates.values()].reduce(
      (total, message) => total + estimateMemoryMessageTokens(message),
      0,
    );
    const remainingMaxWait = Math.max(0, MEMORY_BATCH_MAX_WAIT_MS - (nowMs - firstSeen));
    if (
      pending.length >= MEMORY_BATCH_MESSAGES ||
      tokens >= MEMORY_BATCH_TOKENS ||
      remainingMaxWait === 0
    ) {
      this.flushBatch(key);
    } else {
      clearTimeout(this.timers.get(key));
      const delay = Math.min(MEMORY_BATCH_DEBOUNCE_MS, remainingMaxWait);
      const timer = setTimeout(() => this.flushBatch(key), delay);
      timer.unref();
      this.timers.set(key, timer);
    }
  }

  private flushBatch(key: string): void {
    clearTimeout(this.timers.get(key));
    this.timers.delete(key);
    if (this.deps.signal.aborted || this.jobs.has(key)) return;
    if (!this.deps.router().options("memory", memoryAgent.id).length) return;
    const pending = this.deps.store.settings.get<string[]>(key) ?? [];
    const candidates = pending.slice(0, MEMORY_BATCH_MESSAGES);
    const archivedMessages = this.deps.store.archive.messagesByRawIds(candidates);
    const batch: ArchivedMessage[] = [];
    let tokens = 0;
    for (const archived of archivedMessages.values()) {
      const cost = estimateMemoryMessageTokens(archived);
      if (batch.length && tokens + cost > MEMORY_BATCH_TOKENS) break;
      batch.push(archived);
      tokens += cost;
    }
    const completed = new Set([
      ...batch.map(({ id }) => id),
      ...candidates.filter((id) => !archivedMessages.has(id)),
    ]);
    const removeCompleted = () => {
      const outstanding = (this.deps.store.settings.get<string[]>(key) ?? []).filter(
        (id) => !completed.has(id),
      );
      if (outstanding.length) this.deps.store.settings.set(key, outstanding);
      else this.deps.store.settings.delete(key);
      for (const id of completed) this.organizingIds.delete(id);
    };
    const current = batch.at(-1);
    if (!current) {
      removeCompleted();
      this.armBatch(key);
      return;
    }
    if (isLowSignalMemoryBatch(batch)) {
      for (const { id } of batch) {
        this.deps.store.settings.audit("memory.skipped_low_signal", {
          messageId: id,
          batchId: current.id,
          batchSize: batch.length,
        });
      }
      removeCompleted();
      this.firstSeen.delete(key);
      this.armBatch(key);
      return;
    }
    const startedAt = now();
    const started = performance.now();
    const job = Promise.resolve()
      .then(async () => {
        this.deps.signal.throwIfAborted();
        const configuredMemory = this.deps.configure(memoryAgent);
        const result = await this.deps.memory.organize(
          this.deps.runner,
          configuredMemory,
          current,
          this.deps.signal,
          batch,
        );
        const { accepted, ...metrics } = result;
        for (const { id } of batch)
          this.deps.store.settings.audit("memory.organized", {
            messageId: id,
            batchId: current.id,
            batchSize: batch.length,
            startedAt,
            durationMs: Math.round(performance.now() - started),
            accepted: accepted.get(id) ?? 0,
            ...metrics,
          });
      })
      .catch((error) => {
        if (!this.deps.signal.aborted) {
          const reason = (error instanceof Error ? error.message : String(error))
            .replace(/(?:Bearer|token|key|secret|password)\s*[:=]?\s*\S+/gi, "[REDACTED]")
            .slice(0, 200);
          for (const { id } of batch)
            this.deps.store.settings.audit("memory.organize_failed", {
              messageId: id,
              batchId: current.id,
              batchSize: batch.length,
              startedAt,
              durationMs: Math.round(performance.now() - started),
              error: reason,
            });
        }
      })
      .finally(() => {
        if (!this.deps.signal.aborted) removeCompleted();
        this.firstSeen.delete(key);
        this.jobs.delete(key);
        this.armBatch(key);
      });
    this.jobs.set(key, job);
    this.deps.trackBackgroundTask(job);
  }
}
