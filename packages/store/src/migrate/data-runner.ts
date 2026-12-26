import { now } from "@agent-platform/protocol";
import type { StoreDatabase } from "../database.js";
import type {
  DataMigrationDryRun,
  DataMigrationJob,
  DataMigrationRecord,
  DataMigrationStatus,
} from "./types.js";

function mapRow(row: Record<string, unknown>): DataMigrationRecord {
  return {
    id: String(row.id),
    status: String(row.status) as DataMigrationStatus,
    cursor: row.cursor === null || row.cursor === undefined ? null : String(row.cursor),
    processedRows: Number(row.processed_rows ?? 0),
    totalRows: Number(row.total_rows ?? 0),
    attempts: Number(row.attempts ?? 0),
    lastError:
      row.last_error === null || row.last_error === undefined ? null : String(row.last_error),
    startedAt:
      row.started_at === null || row.started_at === undefined ? null : String(row.started_at),
    updatedAt: String(row.updated_at),
    finishedAt:
      row.finished_at === null || row.finished_at === undefined ? null : String(row.finished_at),
  };
}

/**
 * Resumable, small-batch runner for heavy data backfills, execution node slimming,
 * and cold archive migrations. Never blocks synchronous startup transactions.
 */
export class DataMigrationRunner {
  private readonly jobs = new Map<string, DataMigrationJob>();

  constructor(private readonly db: StoreDatabase) {}

  register(job: DataMigrationJob): this {
    if (this.jobs.has(job.id)) {
      throw new Error(`Data migration job already registered: ${job.id}`);
    }
    this.jobs.set(job.id, job);
    this.db.sql
      .prepare(
        `INSERT OR IGNORE INTO data_migrations
         (id, status, cursor, processed_rows, total_rows, attempts, last_error, started_at, updated_at, finished_at)
         VALUES (?, 'pending', NULL, 0, 0, 0, NULL, NULL, ?, NULL)`,
      )
      .run(job.id, now());
    return this;
  }

  list(): DataMigrationRecord[] {
    const rows = this.db.sql
      .prepare("SELECT * FROM data_migrations ORDER BY id ASC")
      .all() as Array<Record<string, unknown>>;
    return rows.map(mapRow);
  }

  get(id: string): DataMigrationRecord | null {
    const row = this.db.sql.prepare("SELECT * FROM data_migrations WHERE id = ?").get(id) as
      Record<string, unknown> | undefined;
    return row ? mapRow(row) : null;
  }

  private requireJob(id: string): DataMigrationJob {
    const job = this.jobs.get(id);
    if (!job) {
      throw new Error(`Data migration job not registered: ${id}`);
    }
    return job;
  }

  dryRun(id: string): DataMigrationDryRun {
    const job = this.requireJob(id);
    return job.dryRun(this.db.sql);
  }

  pause(id: string): DataMigrationRecord | null {
    const existing = this.get(id);
    if (!existing) return null;
    if (existing.status === "done") return existing;
    this.db.sql
      .prepare("UPDATE data_migrations SET status = 'paused', updated_at = ? WHERE id = ?")
      .run(now(), id);
    return this.get(id);
  }

  resume(id: string): DataMigrationRecord | null {
    const existing = this.get(id);
    if (!existing) return null;
    if (existing.status === "done") return existing;
    this.db.sql
      .prepare(
        "UPDATE data_migrations SET status = 'pending', last_error = NULL, updated_at = ? WHERE id = ?",
      )
      .run(now(), id);
    return this.get(id);
  }

  /**
   * Removes finished (`done`) data migration records that are no longer registered
   * (or all finished records outside `keepIds`).
   */
  pruneFinished(options?: { keepIds?: readonly string[] }): string[] {
    const keep = new Set<string>(options?.keepIds ?? this.jobs.keys());
    const rows = this.db.sql
      .prepare("SELECT id FROM data_migrations WHERE status = 'done' ORDER BY id ASC")
      .all() as Array<{ id: string }>;
    const toDelete = rows.map((row) => String(row.id)).filter((id) => !keep.has(id));
    if (!toDelete.length) return [];
    const del = this.db.sql.prepare("DELETE FROM data_migrations WHERE id = ?");
    this.db.transaction(() => {
      for (const id of toDelete) del.run(id);
    });
    return toDelete;
  }

  runBatch(id: string): { record: DataMigrationRecord; processed: number; done: boolean } {
    const job = this.requireJob(id);
    const current = this.get(id);
    if (!current) {
      throw new Error(`Data migration state missing for job: ${id}`);
    }
    if (current.status === "done") {
      return { record: current, processed: 0, done: true };
    }
    if (current.status === "paused") {
      return { record: current, processed: 0, done: false };
    }

    const startTime = now();
    const totalEstimate =
      current.totalRows > 0 ? current.totalRows : job.dryRun(this.db.sql).estimatedRows;
    this.db.sql
      .prepare(
        `UPDATE data_migrations
         SET status = 'running',
             attempts = attempts + 1,
             total_rows = ?,
             started_at = COALESCE(started_at, ?),
             last_error = NULL,
             updated_at = ?
         WHERE id = ?`,
      )
      .run(totalEstimate, startTime, startTime, id);

    try {
      let processed = 0;
      let nextCursor: string | null = current.cursor;
      this.db.transaction(() => {
        const result = job.runBatch({
          sql: this.db.sql,
          cursor: current.cursor,
          batchSize: Math.max(1, job.batchSize),
          transaction: (op) => op(),
        });
        processed = Math.max(0, result.processed);
        nextCursor = result.nextCursor;
        const doneAt = nextCursor === null ? now() : null;
        this.db.sql
          .prepare(
            `UPDATE data_migrations
             SET status = ?,
                 cursor = ?,
                 processed_rows = processed_rows + ?,
                 updated_at = ?,
                 finished_at = ?
             WHERE id = ?`,
          )
          .run(nextCursor === null ? "done" : "running", nextCursor, processed, now(), doneAt, id);
      });
      const updated = this.get(id)!;
      return { record: updated, processed, done: nextCursor === null };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.db.sql
        .prepare(
          `UPDATE data_migrations
           SET status = 'failed',
               last_error = ?,
               updated_at = ?
           WHERE id = ?`,
        )
        .run(message.slice(0, 1000), now(), id);
      throw error;
    }
  }

  async runUntilDone(
    id: string,
    options?: {
      maxBatches?: number;
      signal?: AbortSignal;
      yieldToEventLoop?: boolean;
    },
  ): Promise<DataMigrationRecord> {
    const maxBatches = options?.maxBatches ?? Number.POSITIVE_INFINITY;
    const shouldYield = options?.yieldToEventLoop !== false;
    let batches = 0;
    while (batches < maxBatches) {
      options?.signal?.throwIfAborted();
      const step = this.runBatch(id);
      batches += 1;
      if (step.done || step.record.status === "paused") {
        return step.record;
      }
      if (shouldYield) {
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
    }
    return this.get(id)!;
  }
}
