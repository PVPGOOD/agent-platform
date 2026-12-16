import { now } from "@agent-platform/protocol";
import type { StoreDatabase } from "./database.js";
import type { ExecutionNode } from "./records.js";

export interface LlmCallRecord {
  conversationKey: string;
  connectorId: string;
  platform: string;
  agentId: string;
  state: string;
  simulated: boolean;
  startedAt: string;
  input: number | null;
  output: number | null;
  cachedInput: number | null;
  estimated: boolean;
}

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
  llmCalls(sinceIso?: string): LlmCallRecord[] {
    const filter = sinceIso ? "AND json_extract(n.data, '$.startedAt') >= ?" : "";
    const params = sinceIso ? [sinceIso] : [];
    const rows = this.db.sql
      .prepare(
        `SELECT m.conversation_key AS conversationKey,
                m.connector_id AS connectorId,
                coalesce(json_extract(m.data, '$.message.conversation.platform'), 'unknown') AS platform,
                coalesce(json_extract(n.data, '$.agentId'), 'unknown') AS agentId,
                coalesce(json_extract(n.data, '$.state'), 'done') AS state,
                coalesce(json_extract(n.data, '$.simulated'), 0) AS simulated,
                coalesce(json_extract(n.data, '$.startedAt'), '') AS startedAt,
                json_extract(n.data, '$.usage.input') AS input,
                json_extract(n.data, '$.usage.output') AS output,
                json_extract(n.data, '$.usage.cachedInput') AS cachedInput,
                coalesce(json_extract(n.data, '$.usage.estimated'), 0) AS estimated
         FROM execution_nodes n
         JOIN runs r ON r.id = n.run_id
         JOIN messages m ON m.id = r.message_id
         WHERE json_extract(n.data, '$.kind') = 'llm' ${filter}
         ORDER BY n.rowid ASC`,
      )
      .all(...params);
    return rows.map((row) => ({
      conversationKey: String(row.conversationKey),
      connectorId: String(row.connectorId),
      platform: String(row.platform),
      agentId: String(row.agentId),
      state: String(row.state),
      simulated: Boolean(row.simulated),
      startedAt: String(row.startedAt),
      input: typeof row.input === "number" ? row.input : null,
      output: typeof row.output === "number" ? row.output : null,
      cachedInput: typeof row.cachedInput === "number" ? row.cachedInput : null,
      estimated: Boolean(row.estimated),
    }));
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
                 coalesce(json_extract(n.data, '$.state'), 'done') AS state,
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
          WHERE agent = ? AND input IS NOT NULL ORDER BY started DESC, position DESC LIMIT 1
        ), latest_model AS (
          SELECT model, contextWindow FROM calls
          WHERE agent = ? ORDER BY started DESC, position DESC LIMIT 1
        ), totals AS (
          SELECT sum(CASE WHEN state = 'done' OR input IS NOT NULL THEN 1 ELSE 0 END) AS callCount,
                 sum(input + output) AS total,
                 sum(input) AS totalInput,
                 sum(output) AS totalOutput,
                 sum(CASE WHEN state = 'done' AND (input IS NULL OR output IS NULL) THEN 1 ELSE 0 END) AS missing,
                 coalesce(max(estimated), 0) AS estimated,
                 sum(cached) AS cacheHits,
                 sum(CASE WHEN cached IS NOT NULL AND input IS NOT NULL THEN input END) AS cacheInput,
                 sum(CASE WHEN input IS NOT NULL AND cached IS NULL THEN 1 ELSE 0 END) AS missingCacheCalls,
                 sum(CASE WHEN agent = ? THEN input END) AS mainInput,
                 sum(CASE WHEN agent = ? THEN output END) AS mainOutput,
                 sum(CASE WHEN agent != ? THEN input END) AS subagentInput,
                 sum(CASE WHEN agent != ? THEN output END) AS subagentOutput,
                 sum(CASE WHEN agent != ? AND (state = 'done' OR input IS NOT NULL) THEN 1 ELSE 0 END) AS subagentCalls
          FROM calls
        )
        SELECT totals.*,
               latest.input AS latestInput,
               latest.output AS latestOutput,
               latest.estimated AS latestEstimated,
               coalesce(latest.model, latest_model.model) AS latestModel,
               coalesce(latest.contextWindow, latest_model.contextWindow) AS contextWindow
        FROM totals
        LEFT JOIN latest ON true
        LEFT JOIN latest_model ON true`,
      )
      .get(conversationKey, agentId, agentId, agentId, agentId, agentId, agentId, agentId)!;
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
      llmCallCount: Number(row.callCount ?? 0),
      mainInputTokens: typeof row.mainInput === "number" ? row.mainInput : null,
      mainOutputTokens: typeof row.mainOutput === "number" ? row.mainOutput : null,
      subagentInputTokens: typeof row.subagentInput === "number" ? row.subagentInput : null,
      subagentOutputTokens: typeof row.subagentOutput === "number" ? row.subagentOutput : null,
      subagentCallCount: Number(row.subagentCalls ?? 0),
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
