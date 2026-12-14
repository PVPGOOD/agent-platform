import { now } from "@agent-platform/protocol";
import type { StoreDatabase } from "./database.js";
import type { ExecutionNode } from "./records.js";

export class ExecutionRepository {
  constructor(private readonly db: StoreDatabase) {}
  save(node: ExecutionNode): void {
    this.db.sql
      .prepare(
        "INSERT INTO execution_nodes VALUES (?,?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data",
      )
      .run(node.id, node.runId, JSON.stringify(node));
  }
  list(runId: string): ExecutionNode[] {
    return this.db.sql
      .prepare("SELECT data FROM execution_nodes WHERE run_id=? ORDER BY rowid")
      .all(runId)
      .map((row) => JSON.parse(String(row.data)) as ExecutionNode);
  }
  conversationUsage(conversationKey: string, agentId: string) {
    const sql = this.db.sql;
    if (
      !sql.prepare("SELECT 1 FROM messages WHERE conversation_key=? LIMIT 1").get(conversationKey)
    )
      return null;
    const row = sql
      .prepare(
        `WITH calls AS (
          SELECT n.rowid AS position,
                 json_extract(n.data, '$.startedAt') AS started,
                 json_extract(n.data, '$.agentId') AS agent,
                 json_extract(n.data, '$.usage.input') AS input,
                 json_extract(n.data, '$.usage.output') AS output,
                 json_extract(n.data, '$.usage.cachedInput') AS cached,
                 json_extract(n.data, '$.usage.estimated') AS estimated,
                 json_extract(n.data, '$.modelId') AS model,
                 json_extract(n.data, '$.contextWindow') AS contextWindow
          FROM messages m
          JOIN runs r ON r.message_id = m.id
          JOIN execution_nodes n ON n.run_id = r.id
          WHERE m.conversation_key = ? AND json_extract(n.data, '$.kind') = 'llm'
        ), latest AS (
          SELECT input, output, estimated, model, contextWindow FROM calls
          WHERE agent = ? ORDER BY started DESC, position DESC LIMIT 1
        ), totals AS (
          SELECT sum(input + output) AS total,
                 sum(input) AS totalInput,
                 sum(output) AS totalOutput,
                 count(*) - count(input + output) AS missing,
                 coalesce(max(estimated), 0) AS estimated,
                 sum(cached) AS cacheHits,
                 sum(CASE WHEN cached IS NOT NULL THEN input END) AS cacheInput,
                 count(*) - count(cached) AS missingCacheCalls
          FROM calls
        )
        SELECT totals.*, latest.input AS latestInput, latest.output AS latestOutput,
               latest.estimated AS latestEstimated, latest.model AS latestModel,
               latest.contextWindow
        FROM totals LEFT JOIN latest ON true`,
      )
      .get(conversationKey, agentId)!;
    return {
      totalTokens: typeof row.total === "number" ? row.total : null,
      totalInputTokens: typeof row.totalInput === "number" ? row.totalInput : null,
      totalOutputTokens: typeof row.totalOutput === "number" ? row.totalOutput : null,
      missingCalls: Number(row.missing),
      estimated: Boolean(row.estimated),
      cachedInputTokens: typeof row.cacheHits === "number" ? row.cacheHits : null,
      cacheReportedInputTokens: typeof row.cacheInput === "number" ? row.cacheInput : null,
      missingCacheCalls: Number(row.missingCacheCalls),
      contextTokens: typeof row.latestInput === "number" ? row.latestInput : null,
      latestOutputTokens: typeof row.latestOutput === "number" ? row.latestOutput : null,
      contextEstimated: Boolean(row.latestEstimated),
      modelId: typeof row.latestModel === "string" ? row.latestModel : null,
      contextWindow: typeof row.contextWindow === "number" ? row.contextWindow : null,
    };
  }
  interrupt(runId: string): void {
    for (const node of this.list(runId)) {
      if (node.state !== "running") continue;
      node.state = "failed";
      node.endedAt = now();
      node.error = "进程中断；此节点未完整提交，未自动重试";
      node.durationMs = new Date(node.endedAt).getTime() - new Date(node.startedAt).getTime();
      this.save(node);
    }
  }
}
