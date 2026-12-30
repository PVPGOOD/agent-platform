import type { Role } from "@agent-platform/protocol";
import { SUPERVISOR_LIMITS } from "./supervisor-enums.js";

/**
 * Lightweight TTL + bounded-size Map for sharing read-only tool Singleflight promises
 * across `chat.main` and its subagent workers within the same `(conversationKey, role)` bucket.
 */
export class TtlReadCache extends Map<string, Promise<unknown>> {
  private readonly timestamps = new Map<string, number>();

  constructor(
    private readonly ttlMs: number = SUPERVISOR_LIMITS.readCacheTtlMs,
    private readonly maxEntries: number = SUPERVISOR_LIMITS.readCacheMaxEntries,
  ) {
    super();
  }

  private isExpired(key: string): boolean {
    const ts = this.timestamps.get(key);
    if (ts === undefined) return false;
    if (Date.now() - ts <= this.ttlMs) return false;
    super.delete(key);
    this.timestamps.delete(key);
    return true;
  }

  override has(key: string): boolean {
    if (this.isExpired(key)) return false;
    return super.has(key);
  }

  override get(key: string): Promise<unknown> | undefined {
    if (this.isExpired(key)) return undefined;
    return super.get(key);
  }

  override set(key: string, value: Promise<unknown>): this {
    if (super.has(key)) {
      super.delete(key);
      this.timestamps.delete(key);
    }
    super.set(key, value);
    this.timestamps.set(key, Date.now());
    while (super.size > this.maxEntries) {
      const oldest = super.keys().next().value;
      if (oldest === undefined) break;
      super.delete(oldest);
      this.timestamps.delete(oldest);
    }
    return this;
  }

  override delete(key: string): boolean {
    this.timestamps.delete(key);
    return super.delete(key);
  }

  override clear(): void {
    this.timestamps.clear();
    super.clear();
  }
}

/**
 * Bounded pool of role-isolated `TtlReadCache` instances keyed by `(conversationKey, role)`.
 * Prevents cross-conversation or cross-role read-cache leakage while eliminating duplicate
 * fetches between `chat.main` and its subagent workers.
 */
export class ConversationReadCachePool {
  private readonly buckets = new Map<string, TtlReadCache>();

  constructor(
    private readonly maxBuckets: number = SUPERVISOR_LIMITS.readCacheMaxBuckets,
    private readonly ttlMs: number = SUPERVISOR_LIMITS.readCacheTtlMs,
    private readonly maxEntriesPerBucket: number = SUPERVISOR_LIMITS.readCacheMaxEntries,
  ) {}

  for(conversationKey: string, role: Role): TtlReadCache {
    const key = `${conversationKey}:${role}`;
    const existing = this.buckets.get(key);
    if (existing) return existing;
    const created = new TtlReadCache(this.ttlMs, this.maxEntriesPerBucket);
    this.buckets.set(key, created);
    while (this.buckets.size > this.maxBuckets) {
      const oldest = this.buckets.keys().next().value;
      if (!oldest) break;
      this.buckets.delete(oldest);
    }
    return created;
  }
}
