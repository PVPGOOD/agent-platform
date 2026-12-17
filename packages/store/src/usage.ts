import type { StoreDatabase } from "./database.js";
import type { SettingsRepository } from "./settings.js";

export interface LlmUsageEvent {
  id: string;
  executionNodeId: string | null;
  agentExecutionId: string | null;
  runId: string | null;
  conversationKey: string | null;
  connectorId: string | null;
  platform: string;
  agentId: string;
  purpose: string;
  source: string;
  providerId: string | null;
  modelId: string | null;
  remoteModelId: string | null;
  state: string;
  simulated: boolean;
  startedAt: string;
  ttftMs: number | null;
  durationMs: number | null;
  hasThinking: boolean;
  ttftIncludesThinking: boolean;
  input: number | null;
  output: number | null;
  cachedInput: number | null;
  estimated: boolean;
}

export interface NewLlmUsageEvent {
  id?: string | undefined;
  executionNodeId?: string | null | undefined;
  runId?: string | null | undefined;
  conversationKey?: string | null | undefined;
  connectorId?: string | null | undefined;
  platform?: string | undefined;
  agentId: string;
  purpose?: string | undefined;
  source?: string | undefined;
  providerId?: string | null | undefined;
  modelId?: string | null | undefined;
  remoteModelId?: string | null | undefined;
  state?: string | undefined;
  simulated?: boolean | undefined;
  startedAt: string;
  ttftMs?: number | null | undefined;
  durationMs?: number | null | undefined;
  input?: number | null | undefined;
  output?: number | null | undefined;
  cachedInput?: number | null | undefined;
  estimated?: boolean | undefined;
}

const BACKFILL_KEY = "usage.ledger_backfilled_v1";

function toNullableInt(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? Math.round(value) : null;
}

export class UsageRepository {
  constructor(
    private readonly db: StoreDatabase,
    private readonly settings: SettingsRepository,
  ) {
    this.backfillFromExecutionsOnce();
  }

  private backfillFromExecutionsOnce(): void {
    if (this.settings.get<boolean>(BACKFILL_KEY)) return;
    this.db.transaction(() => {
      this.db.sql.exec(`
        INSERT OR IGNORE INTO llm_usage_events (
          id, execution_node_id, run_id, conversation_key, connector_id, platform,
          agent_id, purpose, source, provider_id, model_id, remote_model_id,
          state, simulated, started_at, ttft_ms, duration_ms,
          input_tokens, output_tokens, cached_input_tokens, estimated
        )
        SELECT
          n.id,
          n.id,
          n.run_id,
          m.conversation_key,
          m.connector_id,
          coalesce(json_extract(m.data, '$.message.conversation.platform'), 'unknown'),
          coalesce(json_extract(n.data, '$.agentId'), 'unknown'),
          coalesce(json_extract(n.data, '$.purpose'), 'unknown'),
          'runtime',
          json_extract(n.data, '$.providerId'),
          json_extract(n.data, '$.modelId'),
          json_extract(n.data, '$.remoteModelId'),
          coalesce(json_extract(n.data, '$.state'), 'done'),
          coalesce(json_extract(n.data, '$.simulated'), 0),
          coalesce(json_extract(n.data, '$.startedAt'), ''),
          json_extract(n.data, '$.ttftMs'),
          json_extract(n.data, '$.durationMs'),
          json_extract(n.data, '$.usage.input'),
          json_extract(n.data, '$.usage.output'),
          json_extract(n.data, '$.usage.cachedInput'),
          coalesce(json_extract(n.data, '$.usage.estimated'), 0)
        FROM execution_nodes n
        JOIN runs r ON r.id = n.run_id
        JOIN messages m ON m.id = r.message_id
        WHERE json_extract(n.data, '$.kind') = 'llm'
        ORDER BY n.rowid ASC
      `);
    });
    this.settings.set(BACKFILL_KEY, true);
  }

  record(event: NewLlmUsageEvent): void {
    const id = event.id ?? crypto.randomUUID();
    const executionNodeId = event.executionNodeId ?? null;
    this.db.sql
      .prepare(
        `INSERT INTO llm_usage_events (
           id, execution_node_id, run_id, conversation_key, connector_id, platform,
           agent_id, purpose, source, provider_id, model_id, remote_model_id,
           state, simulated, started_at, ttft_ms, duration_ms,
           input_tokens, output_tokens, cached_input_tokens, estimated
         ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
         ON CONFLICT(execution_node_id) DO UPDATE SET
           state = excluded.state,
           provider_id = coalesce(excluded.provider_id, llm_usage_events.provider_id),
           model_id = coalesce(excluded.model_id, llm_usage_events.model_id),
           remote_model_id = coalesce(excluded.remote_model_id, llm_usage_events.remote_model_id),
           ttft_ms = coalesce(excluded.ttft_ms, llm_usage_events.ttft_ms),
           duration_ms = coalesce(excluded.duration_ms, llm_usage_events.duration_ms),
           input_tokens = coalesce(excluded.input_tokens, llm_usage_events.input_tokens),
           output_tokens = coalesce(excluded.output_tokens, llm_usage_events.output_tokens),
           cached_input_tokens = coalesce(excluded.cached_input_tokens, llm_usage_events.cached_input_tokens),
           estimated = excluded.estimated`,
      )
      .run(
        id,
        executionNodeId,
        event.runId ?? null,
        event.conversationKey ?? null,
        event.connectorId ?? null,
        event.platform ?? (event.conversationKey ? "unknown" : "system"),
        event.agentId,
        event.purpose ?? "unknown",
        event.source ?? "runtime",
        event.providerId ?? null,
        event.modelId ?? null,
        event.remoteModelId ?? null,
        event.state ?? "done",
        event.simulated ? 1 : 0,
        event.startedAt,
        toNullableInt(event.ttftMs),
        toNullableInt(event.durationMs),
        toNullableInt(event.input),
        toNullableInt(event.output),
        toNullableInt(event.cachedInput),
        event.estimated ? 1 : 0,
      );
  }

  list(sinceIso?: string): LlmUsageEvent[] {
    const filter = sinceIso ? "WHERE e.started_at >= ?" : "";
    const params = sinceIso ? [sinceIso] : [];
    const rows = this.db.sql
      .prepare(
        `SELECT e.id,
                e.execution_node_id AS executionNodeId,
                json_extract(n.data, '$.parentId') AS agentExecutionId,
                e.run_id AS runId,
                e.conversation_key AS conversationKey,
                e.connector_id AS connectorId,
                e.platform,
                e.agent_id AS agentId,
                e.purpose,
                e.source,
                e.provider_id AS providerId,
                e.model_id AS modelId,
                e.remote_model_id AS remoteModelId,
                e.state,
                e.simulated,
                e.started_at AS startedAt,
                e.ttft_ms AS ttftMs,
                e.duration_ms AS durationMs,
                CASE
                  WHEN n.id IS NOT NULL THEN length(coalesce(json_extract(n.data, '$.output.thinking'), '')) > 0
                  ELSE 0
                END AS hasThinking,
                CASE
                  WHEN n.id IS NOT NULL THEN coalesce(json_extract(n.data, '$.ttftIncludesThinking'), 0)
                  ELSE 1
                END AS ttftIncludesThinking,
                e.input_tokens AS input,
                e.output_tokens AS output,
                e.cached_input_tokens AS cachedInput,
                e.estimated
         FROM llm_usage_events e
         LEFT JOIN execution_nodes n ON n.id = e.execution_node_id
         ${filter}
         ORDER BY e.rowid ASC`,
      )
      .all(...params);
    return rows.map((row) => ({
      id: String(row.id),
      executionNodeId: typeof row.executionNodeId === "string" ? row.executionNodeId : null,
      agentExecutionId: typeof row.agentExecutionId === "string" ? row.agentExecutionId : null,
      runId: typeof row.runId === "string" ? row.runId : null,
      conversationKey: typeof row.conversationKey === "string" ? row.conversationKey : null,
      connectorId: typeof row.connectorId === "string" ? row.connectorId : null,
      platform: String(row.platform),
      agentId: String(row.agentId),
      purpose: String(row.purpose),
      source: String(row.source),
      providerId: typeof row.providerId === "string" ? row.providerId : null,
      modelId: typeof row.modelId === "string" ? row.modelId : null,
      remoteModelId: typeof row.remoteModelId === "string" ? row.remoteModelId : null,
      state: String(row.state),
      simulated: Boolean(row.simulated),
      startedAt: String(row.startedAt),
      ttftMs: toNullableInt(row.ttftMs),
      durationMs: toNullableInt(row.durationMs),
      hasThinking: Boolean(row.hasThinking),
      ttftIncludesThinking: Boolean(row.ttftIncludesThinking),
      input: toNullableInt(row.input),
      output: toNullableInt(row.output),
      cachedInput: toNullableInt(row.cachedInput),
      estimated: Boolean(row.estimated),
    }));
  }

  deleteAll(sinceIso?: string): number {
    if (sinceIso) {
      return Number(
        this.db.sql.prepare("DELETE FROM llm_usage_events WHERE started_at >= ?").run(sinceIso)
          .changes,
      );
    }
    return Number(this.db.sql.prepare("DELETE FROM llm_usage_events").run().changes);
  }

  deleteByIds(ids: readonly string[]): number {
    if (!ids.length) return 0;
    let deleted = 0;
    this.db.transaction(() => {
      for (let offset = 0; offset < ids.length; offset += 200) {
        const chunk = ids.slice(offset, offset + 200);
        const placeholders = chunk.map(() => "?").join(",");
        deleted += Number(
          this.db.sql
            .prepare(`DELETE FROM llm_usage_events WHERE id IN (${placeholders})`)
            .run(...chunk).changes,
        );
      }
    });
    return deleted;
  }

  deleteByAgent(agentId: string, sinceIso?: string): number {
    if (sinceIso) {
      return Number(
        this.db.sql
          .prepare("DELETE FROM llm_usage_events WHERE agent_id = ? AND started_at >= ?")
          .run(agentId, sinceIso).changes,
      );
    }
    return Number(
      this.db.sql.prepare("DELETE FROM llm_usage_events WHERE agent_id = ?").run(agentId).changes,
    );
  }

  deleteByAgents(agentIds: readonly string[]): number {
    if (!agentIds.length) return 0;
    const placeholders = agentIds.map(() => "?").join(",");
    return Number(
      this.db.sql
        .prepare(`DELETE FROM llm_usage_events WHERE agent_id IN (${placeholders})`)
        .run(...agentIds).changes,
    );
  }

  deleteByConversation(conversationKey: string, sinceIso?: string): number {
    if (sinceIso) {
      return Number(
        this.db.sql
          .prepare("DELETE FROM llm_usage_events WHERE conversation_key = ? AND started_at >= ?")
          .run(conversationKey, sinceIso).changes,
      );
    }
    return Number(
      this.db.sql
        .prepare("DELETE FROM llm_usage_events WHERE conversation_key = ?")
        .run(conversationKey).changes,
    );
  }

  legacyAgentCounts(validAgentIds: readonly string[]): { agentId: string; nodeCount: number }[] {
    const placeholders = validAgentIds.map(() => "?").join(",");
    const rows = this.db.sql
      .prepare(
        `SELECT agent_id AS agentId, count(*) AS nodeCount
         FROM llm_usage_events
         WHERE agent_id NOT IN (${placeholders})
         GROUP BY agent_id
         ORDER BY nodeCount DESC`,
      )
      .all(...validAgentIds);
    return rows.map((row) => ({
      agentId: String(row.agentId),
      nodeCount: Number(row.nodeCount),
    }));
  }
}
