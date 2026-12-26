import { toLocalDayKey } from "./cold-chat.js";
import type { DataMigrationJob } from "./migrate/types.js";
import type { ArchivedMessage } from "./records.js";
import { slimExecutionNodeForStorage } from "./executions.js";
import type { ExecutionNode } from "./records.js";

/**
 * Backfills decoupled telemetry columns on `llm_usage_events` from `execution_nodes`
 * so analytics remain accurate even after old execution nodes are pruned.
 */
export const backfillUsageDecoupleJob: DataMigrationJob = {
  id: "backfill.usage_decouple_v1",
  description:
    "回填 llm_usage_events 的 agent_execution_id / has_thinking / ttft_includes_thinking 列",
  batchSize: 200,
  dryRun(sql) {
    const row = sql
      .prepare(
        `SELECT count(*) AS n FROM llm_usage_events
         WHERE execution_node_id IS NOT NULL AND agent_execution_id IS NULL`,
      )
      .get() as { n: number };
    return { estimatedRows: Number(row.n) };
  },
  runBatch({ sql, cursor, batchSize }) {
    const afterRowid = cursor ? Number(cursor) : 0;
    const rows = sql
      .prepare(
        `SELECT e.rowid, e.id,
                json_extract(n.data, '$.parentId') AS parentId,
                length(coalesce(json_extract(n.data, '$.output.thinking'), '')) > 0 AS hasThinking,
                coalesce(json_extract(n.data, '$.ttftIncludesThinking'), 1) AS ttftIncludesThinking
         FROM llm_usage_events e
         JOIN execution_nodes n ON n.id = e.execution_node_id
         WHERE e.rowid > ? AND e.agent_execution_id IS NULL
         ORDER BY e.rowid ASC LIMIT ?`,
      )
      .all(afterRowid, batchSize) as Array<{
      rowid: number;
      id: string;
      parentId: string | null;
      hasThinking: number;
      ttftIncludesThinking: number;
    }>;
    if (rows.length === 0) return { processed: 0, nextCursor: null };
    const update = sql.prepare(
      `UPDATE llm_usage_events
       SET agent_execution_id = ?, has_thinking = ?, ttft_includes_thinking = ?
       WHERE id = ?`,
    );
    for (const row of rows) {
      update.run(
        row.parentId ?? null,
        row.hasThinking ? 1 : 0,
        row.ttftIncludesThinking ? 1 : 0,
        row.id,
      );
    }
    const lastRowid = Number(rows.at(-1)!.rowid);
    const hasMore = Boolean(
      sql
        .prepare(
          `SELECT 1 FROM llm_usage_events
           WHERE rowid > ? AND execution_node_id IS NOT NULL AND agent_execution_id IS NULL LIMIT 1`,
        )
        .get(lastRowid),
    );
    return { processed: rows.length, nextCursor: hasMore ? String(lastRowid) : null };
  },
};

/**
 * Backfills `sent_at` and `day_key` columns on `messages` for indexed per-day queries & cold archiving.
 */
export const backfillMessagesDayIndexJob: DataMigrationJob = {
  id: "backfill.messages_day_index_v1",
  description: "回填 messages 的 sent_at 与 day_key（Asia/Shanghai 日期索引）",
  batchSize: 200,
  dryRun(sql) {
    const row = sql
      .prepare("SELECT count(*) AS n FROM messages WHERE day_key IS NULL OR sent_at IS NULL")
      .get() as { n: number };
    return { estimatedRows: Number(row.n) };
  },
  runBatch({ sql, cursor, batchSize }) {
    const afterRowid = cursor ? Number(cursor) : 0;
    const rows = sql
      .prepare(
        `SELECT rowid, id, data FROM messages
         WHERE rowid > ? AND (day_key IS NULL OR sent_at IS NULL)
         ORDER BY rowid ASC LIMIT ?`,
      )
      .all(afterRowid, batchSize) as Array<{ rowid: number; id: string; data: string }>;
    if (rows.length === 0) return { processed: 0, nextCursor: null };
    const update = sql.prepare("UPDATE messages SET sent_at = ?, day_key = ? WHERE id = ?");
    for (const row of rows) {
      try {
        const parsed = JSON.parse(row.data) as Partial<ArchivedMessage> & { sentAt?: string };
        const sentAt = parsed.message?.sentAt ?? parsed.sentAt ?? "";
        const dayKey = sentAt ? toLocalDayKey(sentAt) : "";
        update.run(sentAt || null, dayKey || null, row.id);
      } catch {
        update.run(null, "", row.id);
      }
    }
    const lastRowid = Number(rows.at(-1)!.rowid);
    const hasMore = Boolean(
      sql
        .prepare(
          "SELECT 1 FROM messages WHERE rowid > ? AND (day_key IS NULL OR sent_at IS NULL) LIMIT 1",
        )
        .get(lastRowid),
    );
    return { processed: rows.length, nextCursor: hasMore ? String(lastRowid) : null };
  },
};

/**
 * Slims historical `execution_nodes` rows in small batches (strips `llm.request` / `dataBase64` / huge tool outputs).
 */
export const compactExecutionNodesJob: DataMigrationJob = {
  id: "compact.execution_nodes_v1",
  description: "分批瘦身存量 execution_nodes（剥离 llm.request 与 dataBase64、截断超大 tool 输出）",
  batchSize: 100,
  dryRun(sql) {
    const row = sql
      .prepare(
        `SELECT count(*) AS n,
                coalesce(sum(octet_length(data)), 0) AS bytes
         FROM execution_nodes
         WHERE json_extract(data, '$.kind') = 'llm' AND json_extract(data, '$.request') IS NOT NULL
            OR octet_length(data) > 4096`,
      )
      .get() as { n: number; bytes: number };
    return {
      estimatedRows: Number(row.n),
      estimatedBytes: Math.floor(Number(row.bytes) * 0.85),
    };
  },
  runBatch({ sql, cursor, batchSize }) {
    const afterRowid = cursor ? Number(cursor) : 0;
    const rows = sql
      .prepare(
        `SELECT rowid, id, data FROM execution_nodes
         WHERE rowid > ?
         ORDER BY rowid ASC LIMIT ?`,
      )
      .all(afterRowid, batchSize) as Array<{ rowid: number; id: string; data: string }>;
    if (rows.length === 0) return { processed: 0, nextCursor: null };
    const update = sql.prepare("UPDATE execution_nodes SET data = ? WHERE id = ?");
    let processed = 0;
    for (const row of rows) {
      const node = JSON.parse(row.data) as ExecutionNode;
      const slimmed = slimExecutionNodeForStorage(node, { mode: "slim_tool_output" });
      const nextRaw = JSON.stringify(slimmed);
      if (nextRaw.length < row.data.length) {
        update.run(nextRaw, row.id);
        processed += 1;
      }
    }
    const lastRowid = Number(rows.at(-1)!.rowid);
    const hasMore = Boolean(
      sql.prepare("SELECT 1 FROM execution_nodes WHERE rowid > ? LIMIT 1").get(lastRowid),
    );
    return { processed, nextCursor: hasMore ? String(lastRowid) : null };
  },
};

export const BUILTIN_DATA_MIGRATION_JOBS: readonly DataMigrationJob[] = [
  backfillUsageDecoupleJob,
  backfillMessagesDayIndexJob,
  compactExecutionNodesJob,
];
