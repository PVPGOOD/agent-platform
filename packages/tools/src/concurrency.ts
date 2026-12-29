/**
 * Zero-business-logic host concurrency primitives:
 * - `AsyncSemaphore`: bounded concurrency limiter with AbortSignal support
 * - `KeyedRwLock`: writer-fair per-key read/write lock (e.g. per `repoDir` to prevent `.git/index.lock` races)
 * - `SingleflightMap`: in-flight Promise deduplication for identical concurrent read work
 * - `ConversationConcurrencyLimiter`: per-conversation global in-flight tool semaphore
 */

export class AsyncSemaphore {
  private active = 0;
  private readonly waiters: Array<{
    resolve: () => void;
    reject: (err: unknown) => void;
    cleanup?: () => void;
  }> = [];

  constructor(private readonly maxConcurrent: number) {
    if (!Number.isFinite(maxConcurrent) || maxConcurrent < 1) {
      throw new Error(`AsyncSemaphore maxConcurrent must be >= 1, got ${maxConcurrent}`);
    }
  }

  get activeCount(): number {
    return this.active;
  }

  get pendingCount(): number {
    return this.waiters.length;
  }

  async acquire(signal?: AbortSignal): Promise<() => void> {
    signal?.throwIfAborted();
    if (this.active < this.maxConcurrent) {
      this.active += 1;
      return this.makeRelease();
    }
    await new Promise<void>((resolve, reject) => {
      const waiter: {
        resolve: () => void;
        reject: (err: unknown) => void;
        cleanup?: () => void;
      } = { resolve, reject };
      if (signal) {
        const onAbort = () => {
          const idx = this.waiters.indexOf(waiter);
          if (idx >= 0) this.waiters.splice(idx, 1);
          reject(signal.reason ?? new Error("Aborted while waiting for semaphore"));
        };
        signal.addEventListener("abort", onAbort, { once: true });
        waiter.cleanup = () => signal.removeEventListener("abort", onAbort);
      }
      this.waiters.push(waiter);
    });
    return this.makeRelease();
  }

  async run<T>(fn: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    const release = await this.acquire(signal);
    try {
      return await fn();
    } finally {
      release();
    }
  }

  private makeRelease(): () => void {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const next = this.waiters.shift();
      if (next) {
        next.cleanup?.();
        next.resolve();
      } else {
        this.active = Math.max(0, this.active - 1);
      }
    };
  }
}

interface RwEntry {
  readers: number;
  writerActive: boolean;
  queue: Array<{
    kind: "read" | "write";
    resolve: () => void;
    reject: (err: unknown) => void;
    cleanup?: () => void;
  }>;
}

export class KeyedRwLock {
  private readonly entries = new Map<string, RwEntry>();

  private normalize(key: string): string {
    return key.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
  }

  private getOrCreate(key: string): RwEntry {
    let entry = this.entries.get(key);
    if (!entry) {
      entry = { readers: 0, writerActive: false, queue: [] };
      this.entries.set(key, entry);
    }
    return entry;
  }

  private pump(normKey: string, entry: RwEntry): void {
    while (entry.queue.length > 0) {
      const head = entry.queue[0]!;
      if (head.kind === "read") {
        if (entry.writerActive) break;
        entry.queue.shift();
        entry.readers += 1;
        head.cleanup?.();
        head.resolve();
      } else {
        if (entry.writerActive || entry.readers > 0) break;
        entry.queue.shift();
        entry.writerActive = true;
        head.cleanup?.();
        head.resolve();
        break;
      }
    }
    if (!entry.writerActive && entry.readers === 0 && entry.queue.length === 0) {
      this.entries.delete(normKey);
    }
  }

  async withReadLock<T>(key: string, fn: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    signal?.throwIfAborted();
    const normKey = this.normalize(key);
    const entry = this.getOrCreate(normKey);
    const hasPendingWriter = entry.queue.some((q) => q.kind === "write");
    if (!entry.writerActive && !hasPendingWriter) {
      entry.readers += 1;
    } else {
      await new Promise<void>((resolve, reject) => {
        const waiter: RwEntry["queue"][number] = { kind: "read", resolve, reject };
        if (signal) {
          const onAbort = () => {
            const idx = entry.queue.indexOf(waiter);
            if (idx >= 0) entry.queue.splice(idx, 1);
            this.pump(normKey, entry);
            reject(signal.reason ?? new Error("Aborted while waiting for read lock"));
          };
          signal.addEventListener("abort", onAbort, { once: true });
          waiter.cleanup = () => signal.removeEventListener("abort", onAbort);
        }
        entry.queue.push(waiter);
      });
    }
    try {
      return await fn();
    } finally {
      entry.readers = Math.max(0, entry.readers - 1);
      this.pump(normKey, entry);
    }
  }

  async withWriteLock<T>(key: string, fn: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    signal?.throwIfAborted();
    const normKey = this.normalize(key);
    const entry = this.getOrCreate(normKey);
    if (!entry.writerActive && entry.readers === 0 && entry.queue.length === 0) {
      entry.writerActive = true;
    } else {
      await new Promise<void>((resolve, reject) => {
        const waiter: RwEntry["queue"][number] = { kind: "write", resolve, reject };
        if (signal) {
          const onAbort = () => {
            const idx = entry.queue.indexOf(waiter);
            if (idx >= 0) entry.queue.splice(idx, 1);
            this.pump(normKey, entry);
            reject(signal.reason ?? new Error("Aborted while waiting for write lock"));
          };
          signal.addEventListener("abort", onAbort, { once: true });
          waiter.cleanup = () => signal.removeEventListener("abort", onAbort);
        }
        entry.queue.push(waiter);
      });
    }
    try {
      return await fn();
    } finally {
      entry.writerActive = false;
      this.pump(normKey, entry);
    }
  }
}

export class SingleflightMap {
  private readonly inFlight = new Map<string, Promise<unknown>>();

  run<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const existing = this.inFlight.get(key);
    if (existing) return existing as Promise<T>;
    const promise = fn().finally(() => {
      if (this.inFlight.get(key) === promise) this.inFlight.delete(key);
    });
    this.inFlight.set(key, promise);
    return promise;
  }

  get size(): number {
    return this.inFlight.size;
  }
}

export class ConversationConcurrencyLimiter {
  private readonly buckets = new Map<string, AsyncSemaphore>();

  constructor(private readonly maxPerConversation = 10) {}

  async run<T>(conversationKey: string, fn: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    let sem = this.buckets.get(conversationKey);
    if (!sem) {
      sem = new AsyncSemaphore(this.maxPerConversation);
      this.buckets.set(conversationKey, sem);
    }
    try {
      return await sem.run(fn, signal);
    } finally {
      if (sem.activeCount === 0 && sem.pendingCount === 0) {
        this.buckets.delete(conversationKey);
      }
    }
  }
}

/** Shared host-workspace RWLock keyed by repo directory to prevent concurrent `.git` races. */
export const sharedWorkspaceRepoLock = new KeyedRwLock();
