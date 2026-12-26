import { slimExecutionNodeForStorage } from "./executions.js";
import type { DataMigrationJob } from "./migrate/types.js";
import type { ExecutionNode } from "./records.js";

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

export const BUILTIN_DATA_MIGRATION_JOBS: readonly DataMigrationJob[] = [compactExecutionNodesJob];
