import { createHash } from "node:crypto";
import { now } from "@agent-platform/protocol";
import type { StoreDatabase } from "./database.js";
import type { ExecutionNode } from "./records.js";

export type ExecutionCompactMode = "drop_llm_request" | "slim_tool_output" | "prune_all";

export interface ExecutionCompactResult {
  mode: ExecutionCompactMode;
  olderThanDays: number;
  cutoffIso: string;
  matchedNodes: number;
  affectedNodes: number;
  estimatedSavedBytes: number;
  savedBytes: number;
}

export interface ExecutionBreakdown {
  totalNodes: number;
  totalBytes: number;
  byKind: Array<{
    kind: string;
    count: number;
    bytes: number;
    requestBytes: number;
    outputBytes: number;
  }>;
  byAgent: Array<{
    agentId: string;
    kind: string;
    count: number;
    bytes: number;
    requestBytes: number;
    outputBytes: number;
  }>;
  llmRequestFields: {
    systemBytes: number;
    contextBytes: number;
    messagesBytes: number;
    toolsBytes: number;
    inputBytes: number;
    base64Nodes: number;
    base64Bytes: number;
  };
}

/** Recursively replaces inline `dataBase64` blobs with compact placeholders. */
export function stripBase64FromPayload(value: unknown, depth = 0): unknown {
  if (depth > 12 || value === null || value === undefined) return value;
  if (Array.isArray(value)) {
    return value.map((item) => stripBase64FromPayload(item, depth + 1));
  }
  if (typeof value === "object") {
    const obj = value as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(obj)) {
      if (key === "dataBase64" && typeof entry === "string" && entry.length > 256) {
        out[key] =
          `[omitted:${entry.length}b:sha256:${createHash("sha256").update(entry).digest("hex").slice(0, 12)}]`;
      } else {
        out[key] = stripBase64FromPayload(entry, depth + 1);
      }
    }
    return out;
  }
  return value;
}

function summarizeLlmRequest(request: unknown): Record<string, unknown> | undefined {
  if (!request || typeof request !== "object" || Array.isArray(request)) return undefined;
  const req = request as Record<string, unknown>;
  const messages = Array.isArray(req.messages) ? req.messages : [];
  const tools = Array.isArray(req.tools) ? req.tools : [];
  return {
    _slimmed: true,
    ...(typeof req.modelId === "string" ? { modelId: req.modelId } : {}),
    ...(typeof req.purpose === "string" ? { purpose: req.purpose } : {}),
    ...(typeof req.temperature === "number" ? { temperature: req.temperature } : {}),
    ...(typeof req.reasoningEffort === "string" ? { reasoningEffort: req.reasoningEffort } : {}),
    ...(typeof req.maxOutputTokens === "number" ? { maxOutputTokens: req.maxOutputTokens } : {}),
    ...(typeof req.input === "string" ? { inputPreview: req.input.slice(0, 200) } : {}),
    messagesCount: messages.length,
    toolsCount: tools.length,
    ...(typeof req.system === "string"
      ? { systemBytes: Buffer.byteLength(req.system, "utf8") }
      : {}),
    ...(typeof req.context === "string"
      ? { contextBytes: Buffer.byteLength(req.context, "utf8") }
      : {}),
  };
}

function capToolOutput(output: unknown, maxBytes = 500): unknown {
  if (output === undefined || output === null) return output;
  const raw = typeof output === "string" ? output : JSON.stringify(output);
  if (!raw || Buffer.byteLength(raw, "utf8") <= maxBytes) return output;
  if (typeof output === "object" && !Array.isArray(output)) {
    const obj = output as Record<string, unknown>;
    const summary: Record<string, unknown> = {
      _slimmed: true,
      originalBytes: Buffer.byteLength(raw, "utf8"),
    };
    for (const refKey of ["recordId", "artifactId", "rawArtifactId", "status", "tool", "error"]) {
      if (
        typeof obj[refKey] === "string" ||
        typeof obj[refKey] === "number" ||
        typeof obj[refKey] === "boolean"
      ) {
        summary[refKey] = obj[refKey];
      }
    }
    if (Array.isArray(obj.matches)) {
      summary.matchesCount = obj.matches.length;
    }
    return summary;
  }
  return {
    _slimmed: true,
    originalBytes: Buffer.byteLength(raw, "utf8"),
    preview: raw.slice(0, 200),
  };
}

export function slimExecutionNodeForStorage(
  node: ExecutionNode,
  options?: { mode?: Exclude<ExecutionCompactMode, "prune_all">; maxToolOutputBytes?: number },
): ExecutionNode {
  const mode = options?.mode ?? "drop_llm_request";
  const maxToolBytes = options?.maxToolOutputBytes ?? 500;
  const next: ExecutionNode = { ...node };
  if (next.kind === "llm") {
    const meta = summarizeLlmRequest(next.request);
    if (meta) next.request = meta;
    else delete next.request;
    if (next.output && typeof next.output === "object" && !Array.isArray(next.output)) {
      const outObj = next.output as Record<string, unknown>;
      if (typeof outObj.thinking === "string" && outObj.thinking.length > 1000) {
        next.output = {
          ...outObj,
          thinking: outObj.thinking.slice(0, 1000),
          thinkingTruncated: true,
        };
      }
    }
  } else if (next.kind === "tool") {
    // Keep tool.request intact (tiny and required by Workbench tool/skill inspector).
    if (mode === "slim_tool_output") {
      if (next.output !== undefined) next.output = capToolOutput(next.output, maxToolBytes);
      if (next.modelOutput !== undefined) delete next.modelOutput;
    }
  }
  return next;
}

export interface LlmCallRecord {
  conversationKey: string;
  connectorId: string;
  platform: string;
  agentId: string;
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

export interface RunExecutionSummary {
  runId: string;
  llmCalls: number;
  toolCalls: number;
  ttftMs: number | null;
  durationMs: number | null;
  tokensPerSec: number | null;
  inputTokens: number | null;
  outputTokens: number | null;
  cachedInputTokens: number | null;
  providerId: string | null;
  modelId: string | null;
  remoteModelId: string | null;
}

function decodeDurationMs(
  durationMs: number,
  ttftMs: number | null,
  outputTokens: number,
  hasThinking: boolean,
  ttftIncludesThinking: boolean,
): number {
  if (hasThinking && !ttftIncludesThinking) return durationMs;
  if (ttftMs !== null && ttftMs >= 0 && durationMs > ttftMs + 50) {
    const decode = durationMs - ttftMs;
    if (outputTokens > 30 && decode < 250 && durationMs > 500) return durationMs;
    if (
      !ttftIncludesThinking &&
      outputTokens >= 150 &&
      decode < durationMs * 0.35 &&
      outputTokens / (decode / 1000) > 500
    ) {
      return durationMs;
    }
    return decode;
  }
  return durationMs;
}

export class ExecutionRepository {
  constructor(private readonly db: StoreDatabase) {}
  save(node: ExecutionNode): void {
    const sanitized: ExecutionNode =
      node.kind === "llm" && node.request !== undefined
        ? { ...node, request: stripBase64FromPayload(node.request) }
        : node;
    this.db.sql
      .prepare(
        "INSERT INTO execution_nodes VALUES (?,?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data",
      )
      .run(sanitized.id, sanitized.runId, JSON.stringify(sanitized));
  }
  breakdown(): ExecutionBreakdown {
    const totalRow = this.db.sql
      .prepare(
        "SELECT count(*) AS cnt, coalesce(sum(octet_length(data)), 0) AS bytes FROM execution_nodes",
      )
      .get() as { cnt: number; bytes: number };
    const byKind = this.db.sql
      .prepare(
        `SELECT coalesce(json_extract(data, '$.kind'), 'unknown') AS kind,
                count(*) AS cnt,
                coalesce(sum(octet_length(data)), 0) AS bytes,
                coalesce(sum(octet_length(CAST(coalesce(json_extract(data, '$.request'), '') AS TEXT))), 0) AS reqB,
                coalesce(sum(octet_length(CAST(coalesce(json_extract(data, '$.output'), '') AS TEXT))), 0) AS outB
         FROM execution_nodes
         GROUP BY kind
         ORDER BY bytes DESC`,
      )
      .all() as Array<{ kind: string; cnt: number; bytes: number; reqB: number; outB: number }>;
    const byAgent = this.db.sql
      .prepare(
        `SELECT coalesce(json_extract(data, '$.agentId'), 'unknown') AS agentId,
                coalesce(json_extract(data, '$.kind'), 'unknown') AS kind,
                count(*) AS cnt,
                coalesce(sum(octet_length(data)), 0) AS bytes,
                coalesce(sum(octet_length(CAST(coalesce(json_extract(data, '$.request'), '') AS TEXT))), 0) AS reqB,
                coalesce(sum(octet_length(CAST(coalesce(json_extract(data, '$.output'), '') AS TEXT))), 0) AS outB
         FROM execution_nodes
         GROUP BY agentId, kind
         ORDER BY bytes DESC
         LIMIT 20`,
      )
      .all() as Array<{
      agentId: string;
      kind: string;
      cnt: number;
      bytes: number;
      reqB: number;
      outB: number;
    }>;
    const fields = this.db.sql
      .prepare(
        `SELECT
           coalesce(sum(octet_length(CAST(coalesce(json_extract(data, '$.request.system'), '') AS TEXT))), 0) AS systemB,
           coalesce(sum(octet_length(CAST(coalesce(json_extract(data, '$.request.context'), '') AS TEXT))), 0) AS contextB,
           coalesce(sum(octet_length(CAST(coalesce(json_extract(data, '$.request.messages'), '') AS TEXT))), 0) AS messagesB,
           coalesce(sum(octet_length(CAST(coalesce(json_extract(data, '$.request.tools'), '') AS TEXT))), 0) AS toolsB,
           coalesce(sum(octet_length(CAST(coalesce(json_extract(data, '$.request.input'), '') AS TEXT))), 0) AS inputB
         FROM execution_nodes
         WHERE json_extract(data, '$.kind') = 'llm'`,
      )
      .get() as Record<string, number>;
    const b64 = this.db.sql
      .prepare(
        `SELECT count(*) AS cnt, coalesce(sum(octet_length(data)), 0) AS bytes
         FROM execution_nodes WHERE data LIKE '%dataBase64%' AND data NOT LIKE '%[omitted:%'`,
      )
      .get() as { cnt: number; bytes: number };
    return {
      totalNodes: Number(totalRow.cnt),
      totalBytes: Number(totalRow.bytes),
      byKind: byKind.map((r) => ({
        kind: String(r.kind),
        count: Number(r.cnt),
        bytes: Number(r.bytes),
        requestBytes: Number(r.reqB),
        outputBytes: Number(r.outB),
      })),
      byAgent: byAgent.map((r) => ({
        agentId: String(r.agentId),
        kind: String(r.kind),
        count: Number(r.cnt),
        bytes: Number(r.bytes),
        requestBytes: Number(r.reqB),
        outputBytes: Number(r.outB),
      })),
      llmRequestFields: {
        systemBytes: Number(fields.systemB ?? 0),
        contextBytes: Number(fields.contextB ?? 0),
        messagesBytes: Number(fields.messagesB ?? 0),
        toolsBytes: Number(fields.toolsB ?? 0),
        inputBytes: Number(fields.inputB ?? 0),
        base64Nodes: Number(b64.cnt ?? 0),
        base64Bytes: Number(b64.bytes ?? 0),
      },
    };
  }
  compactOldNodes(options: {
    olderThanDays: number;
    mode: ExecutionCompactMode;
    dryRun?: boolean;
  }): ExecutionCompactResult {
    const olderThanDays = Math.max(0, Math.floor(options.olderThanDays));
    const cutoffIso = new Date(Date.now() - olderThanDays * 24 * 3600_000).toISOString();
    const rows = this.db.sql
      .prepare(
        `SELECT id, data FROM execution_nodes
         WHERE coalesce(json_extract(data, '$.startedAt'), '') < ?`,
      )
      .all(cutoffIso) as Array<{ id: string; data: string }>;

    if (options.mode === "prune_all") {
      const estimatedSavedBytes = rows.reduce(
        (sum, r) => sum + Buffer.byteLength(r.data, "utf8"),
        0,
      );
      if (options.dryRun) {
        return {
          mode: options.mode,
          olderThanDays,
          cutoffIso,
          matchedNodes: rows.length,
          affectedNodes: 0,
          estimatedSavedBytes,
          savedBytes: 0,
        };
      }
      let affected = 0;
      this.db.transaction(() => {
        // Ensure telemetry columns are backfilled before pruning linked execution nodes.
        this.db.sql
          .prepare(
            `UPDATE llm_usage_events
             SET agent_execution_id = coalesce(agent_execution_id, (SELECT json_extract(n.data, '$.parentId') FROM execution_nodes n WHERE n.id = llm_usage_events.execution_node_id)),
                 has_thinking = CASE WHEN has_thinking = 1 THEN 1 ELSE coalesce((SELECT length(coalesce(json_extract(n.data, '$.output.thinking'), '')) > 0 FROM execution_nodes n WHERE n.id = llm_usage_events.execution_node_id), 0) END,
                 ttft_includes_thinking = coalesce((SELECT coalesce(json_extract(n.data, '$.ttftIncludesThinking'), 1) FROM execution_nodes n WHERE n.id = llm_usage_events.execution_node_id), ttft_includes_thinking)
             WHERE execution_node_id IN (SELECT id FROM execution_nodes WHERE coalesce(json_extract(data, '$.startedAt'), '') < ?)`,
          )
          .run(cutoffIso);
        affected = Number(
          this.db.sql
            .prepare(
              "DELETE FROM execution_nodes WHERE coalesce(json_extract(data, '$.startedAt'), '') < ?",
            )
            .run(cutoffIso).changes,
        );
      });
      return {
        mode: options.mode,
        olderThanDays,
        cutoffIso,
        matchedNodes: rows.length,
        affectedNodes: affected,
        estimatedSavedBytes,
        savedBytes: estimatedSavedBytes,
      };
    }

    let matchedNodes = 0;
    let estimatedSavedBytes = 0;
    const updates: Array<{ id: string; data: string; saved: number }> = [];
    for (const row of rows) {
      const parsed = JSON.parse(row.data) as ExecutionNode;
      const slimmed = slimExecutionNodeForStorage(parsed, { mode: options.mode });
      const nextRaw = JSON.stringify(slimmed);
      const beforeBytes = Buffer.byteLength(row.data, "utf8");
      const afterBytes = Buffer.byteLength(nextRaw, "utf8");
      if (afterBytes < beforeBytes) {
        matchedNodes += 1;
        estimatedSavedBytes += beforeBytes - afterBytes;
        updates.push({ id: row.id, data: nextRaw, saved: beforeBytes - afterBytes });
      }
    }
    if (options.dryRun) {
      return {
        mode: options.mode,
        olderThanDays,
        cutoffIso,
        matchedNodes,
        affectedNodes: 0,
        estimatedSavedBytes,
        savedBytes: 0,
      };
    }
    this.db.transaction(() => {
      const stmt = this.db.sql.prepare("UPDATE execution_nodes SET data = ? WHERE id = ?");
      for (const item of updates) {
        stmt.run(item.data, item.id);
      }
    });
    return {
      mode: options.mode,
      olderThanDays,
      cutoffIso,
      matchedNodes,
      affectedNodes: updates.length,
      estimatedSavedBytes,
      savedBytes: estimatedSavedBytes,
    };
  }
  list(runId: string): ExecutionNode[] {
    return this.db.sql
      .prepare("SELECT data FROM execution_nodes WHERE run_id=? ORDER BY rowid")
      .all(runId)
      .map((row) => JSON.parse(String(row.data)) as ExecutionNode);
  }
  // Only carry explicit local grep hits from the immediately preceding delivered answer.
  recentExcerpts(conversationKey: string, actorId: string, before: string) {
    return this.db.sql
      .prepare(
        `
      WITH latest AS (
        SELECT r.id FROM messages m JOIN runs r ON r.message_id=m.id
        WHERE m.conversation_key=? AND json_extract(m.data,'$.message.sentAt')<=?
          AND json_extract(r.data,'$.actorId')=? AND json_extract(r.data,'$.state')='done'
          AND EXISTS(SELECT 1 FROM deliveries d WHERE json_extract(d.data,'$.runId')=r.id AND json_extract(d.data,'$.state')='sent')
        ORDER BY json_extract(m.data,'$.message.sentAt') DESC,m.rowid DESC LIMIT 1)
      SELECT json_extract(n.data,'$.output.recordId') AS recordId,
        json_extract(n.data,'$.output.tool') AS source,
        json_extract(hit.value,'$.release') AS release,
        substr(json_extract(hit.value,'$.text'),1,420) AS excerpt
      FROM latest JOIN execution_nodes n ON n.run_id=latest.id,
           json_each(n.data,'$.output.matches') hit
      WHERE json_extract(n.data,'$.name')='research_read' AND json_extract(n.data,'$.agentId')='chat.main'
        AND json_extract(n.data,'$.state')='done' AND json_extract(hit.value,'$.text') IS NOT NULL
      ORDER BY n.rowid DESC, hit.key LIMIT 4
    `,
      )
      .all(conversationKey, before, actorId);
  }
  /** Fetch only completed research handoffs, never the raw model request snapshots. */
  researchNotes(runId: string) {
    return this.db.sql
      .prepare(
        `SELECT json_extract(data,'$.request.resumedFromRunId') AS previous,
              json_extract(data,'$.request.input') AS task,
              CASE WHEN json_extract(data,'$.kind')='agent'
                   THEN json_extract(data,'$.output')
                   ELSE json_extract(data,'$.request.args.finding') END AS finding
       FROM execution_nodes WHERE run_id=?
         AND json_extract(data,'$.agentId') IN ('worker.fast','worker.heavy','research.agent')
         AND json_extract(data,'$.state')='done'
         AND (json_extract(data,'$.kind')='agent' OR
              (json_extract(data,'$.kind')='tool' AND json_extract(data,'$.name')='research_checkpoint'))
       ORDER BY rowid DESC LIMIT 16`,
      )
      .all(runId)
      .map(({ previous, task, finding }) => ({
        previous: typeof previous === "string" ? previous : undefined,
        task: typeof task === "string" ? task : undefined,
        finding: typeof finding === "string" ? finding : "",
      }));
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
                json_extract(n.data, '$.providerId') AS providerId,
                json_extract(n.data, '$.modelId') AS modelId,
                json_extract(n.data, '$.remoteModelId') AS remoteModelId,
                coalesce(json_extract(n.data, '$.state'), 'done') AS state,
                coalesce(json_extract(n.data, '$.simulated'), 0) AS simulated,
                coalesce(json_extract(n.data, '$.startedAt'), '') AS startedAt,
                json_extract(n.data, '$.ttftMs') AS ttftMs,
                json_extract(n.data, '$.durationMs') AS durationMs,
                length(coalesce(json_extract(n.data, '$.output.thinking'), '')) > 0 AS hasThinking,
                coalesce(json_extract(n.data, '$.ttftIncludesThinking'), 0) AS ttftIncludesThinking,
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
      providerId: typeof row.providerId === "string" ? row.providerId : null,
      modelId: typeof row.modelId === "string" ? row.modelId : null,
      remoteModelId: typeof row.remoteModelId === "string" ? row.remoteModelId : null,
      state: String(row.state),
      simulated: Boolean(row.simulated),
      startedAt: String(row.startedAt),
      ttftMs: typeof row.ttftMs === "number" && Number.isFinite(row.ttftMs) ? row.ttftMs : null,
      durationMs:
        typeof row.durationMs === "number" && Number.isFinite(row.durationMs)
          ? row.durationMs
          : null,
      hasThinking: Boolean(row.hasThinking),
      ttftIncludesThinking: Boolean(row.ttftIncludesThinking),
      input: typeof row.input === "number" ? row.input : null,
      output: typeof row.output === "number" ? row.output : null,
      cachedInput: typeof row.cachedInput === "number" ? row.cachedInput : null,
      estimated: Boolean(row.estimated),
    }));
  }
  runSummaries(runIds: readonly string[], mainAgentId: string): Map<string, RunExecutionSummary> {
    const result = new Map<string, RunExecutionSummary>();
    if (!runIds.length) return result;
    const placeholders = runIds.map(() => "?").join(",");
    const rows = this.db.sql
      .prepare(
        `SELECT run_id AS runId,
                json_extract(data, '$.kind') AS kind,
                json_extract(data, '$.agentId') AS agentId,
                json_extract(data, '$.providerId') AS providerId,
                json_extract(data, '$.modelId') AS modelId,
                json_extract(data, '$.remoteModelId') AS remoteModelId,
                json_extract(data, '$.ttftMs') AS ttftMs,
                json_extract(data, '$.durationMs') AS durationMs,
                length(coalesce(json_extract(data, '$.output.thinking'), '')) > 0 AS hasThinking,
                coalesce(json_extract(data, '$.ttftIncludesThinking'), 0) AS ttftIncludesThinking,
                json_extract(data, '$.usage.input') AS input,
                json_extract(data, '$.usage.output') AS output,
                json_extract(data, '$.usage.cachedInput') AS cachedInput
         FROM execution_nodes
         WHERE run_id IN (${placeholders})
         ORDER BY rowid ASC`,
      )
      .all(...runIds);
    const accMap = new Map<
      string,
      {
        llmCalls: number;
        toolCalls: number;
        mainTtftMs: number | null;
        anyTtftMs: number | null;
        rootDurationMs: number | null;
        inputSum: number;
        hasInput: boolean;
        outputSum: number;
        hasOutput: boolean;
        cachedSum: number;
        hasCached: boolean;
        speedOutputSum: number;
        speedDecodeMsSum: number;
        providerId: string | null;
        modelId: string | null;
        remoteModelId: string | null;
      }
    >();
    for (const row of rows) {
      const runId = String(row.runId);
      let acc = accMap.get(runId);
      if (!acc) {
        acc = {
          llmCalls: 0,
          toolCalls: 0,
          mainTtftMs: null,
          anyTtftMs: null,
          rootDurationMs: null,
          inputSum: 0,
          hasInput: false,
          outputSum: 0,
          hasOutput: false,
          cachedSum: 0,
          hasCached: false,
          speedOutputSum: 0,
          speedDecodeMsSum: 0,
          providerId: null,
          modelId: null,
          remoteModelId: null,
        };
        accMap.set(runId, acc);
      }
      const kind = String(row.kind);
      const agentId = typeof row.agentId === "string" ? row.agentId : "";
      if (kind === "agent" && agentId === mainAgentId && typeof row.durationMs === "number") {
        acc.rootDurationMs = row.durationMs;
      } else if (kind === "tool") {
        acc.toolCalls += 1;
      } else if (kind === "llm") {
        acc.llmCalls += 1;
        const ttft =
          typeof row.ttftMs === "number" && Number.isFinite(row.ttftMs) ? row.ttftMs : null;
        const dur =
          typeof row.durationMs === "number" && Number.isFinite(row.durationMs)
            ? row.durationMs
            : null;
        if (ttft !== null) {
          if (acc.anyTtftMs === null) acc.anyTtftMs = ttft;
          if (agentId === mainAgentId && acc.mainTtftMs === null) acc.mainTtftMs = ttft;
        }
        if (agentId === mainAgentId || !acc.remoteModelId) {
          if (typeof row.providerId === "string") acc.providerId = row.providerId;
          if (typeof row.modelId === "string") acc.modelId = row.modelId;
          if (typeof row.remoteModelId === "string") acc.remoteModelId = row.remoteModelId;
        }
        if (typeof row.input === "number" && Number.isFinite(row.input)) {
          acc.inputSum += Math.max(0, Math.round(row.input));
          acc.hasInput = true;
        }
        if (typeof row.output === "number" && Number.isFinite(row.output)) {
          const out = Math.max(0, Math.round(row.output));
          acc.outputSum += out;
          acc.hasOutput = true;
          if (out > 0 && dur !== null && dur > 0) {
            acc.speedOutputSum += out;
            acc.speedDecodeMsSum += decodeDurationMs(
              dur,
              ttft,
              out,
              Boolean(row.hasThinking),
              Boolean(row.ttftIncludesThinking),
            );
          }
        }
        if (typeof row.cachedInput === "number" && Number.isFinite(row.cachedInput)) {
          acc.cachedSum += Math.max(0, Math.round(row.cachedInput));
          acc.hasCached = true;
        }
      }
    }
    for (const [runId, acc] of accMap) {
      result.set(runId, {
        runId,
        llmCalls: acc.llmCalls,
        toolCalls: acc.toolCalls,
        ttftMs: acc.mainTtftMs ?? acc.anyTtftMs,
        durationMs: acc.rootDurationMs,
        tokensPerSec:
          acc.speedOutputSum > 0 && acc.speedDecodeMsSum > 0
            ? Number((acc.speedOutputSum / (acc.speedDecodeMsSum / 1000)).toFixed(1))
            : null,
        inputTokens: acc.hasInput ? acc.inputSum : null,
        outputTokens: acc.hasOutput ? acc.outputSum : null,
        cachedInputTokens: acc.hasCached ? acc.cachedSum : null,
        providerId: acc.providerId,
        modelId: acc.modelId,
        remoteModelId: acc.remoteModelId,
      });
    }
    return result;
  }
  upstreamStats(providerId: string, modelId: string, since: string) {
    const rows = this.db.sql
      .prepare(
        `
    WITH calls AS (
      SELECT json_extract(n.data,'$.usage.upstreamProvider') AS upstream,
             json_extract(n.data,'$.usage.costUsd') AS cost,
             e.input_tokens, e.cached_input_tokens, e.ttft_ms
      FROM llm_usage_events e JOIN execution_nodes n ON n.id=e.execution_node_id
      WHERE e.provider_id=? AND e.remote_model_id=? AND e.started_at>=? AND e.simulated=0 AND e.state='done'
    )
    SELECT upstream, count(*) AS calls,
      sum(CASE WHEN cached_input_tokens IS NOT NULL THEN input_tokens ELSE 0 END) AS measured,
      coalesce(sum(cached_input_tokens),0) AS hits,avg(ttft_ms) AS ttft, sum(cost) AS cost,count(cost) AS priced
    FROM calls GROUP BY upstream ORDER BY calls DESC`,
      )
      .all(providerId, modelId, since);
    return rows.map((row) => ({
      name: typeof row.upstream === "string" ? row.upstream : null,
      calls: Number(row.calls),
      measured: Number(row.measured),
      hits: Number(row.hits),
      ttftMs: typeof row.ttft === "number" ? Math.round(row.ttft) : null,
      costUsd: typeof row.cost === "number" ? row.cost : null,
      priced: Number(row.priced),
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
