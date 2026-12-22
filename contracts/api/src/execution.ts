import { z } from "zod";

export const executionNodeSchema = z.object({
  id: z.string(),
  runId: z.string(),
  parentId: z.string().nullable(),
  kind: z.enum(["agent", "llm", "tool", "dispatch"]),
  name: z.string(),
  agentId: z.string(),
  state: z.enum(["running", "done", "failed"]),
  startedAt: z.string(),
  endedAt: z.string().optional(),
  durationMs: z.number().optional(),
  firstTokenAt: z.string().optional(),
  ttftMs: z.number().optional(),
  ttftIncludesThinking: z.boolean().optional(),
  modelId: z.string().optional(),
  providerId: z.string().optional(),
  remoteModelId: z.string().optional(),
  purpose: z.string().optional(),
  simulated: z.boolean().optional(),
  usage: z
    .object({
      input: z.number(),
      output: z.number(),
      cachedInput: z.number().optional(),
      costUsd: z.number().nonnegative().optional(),
      cacheWrite: z.number().int().nonnegative().optional(),
      upstreamProvider: z.string().max(100).optional(),
      estimated: z.boolean().optional(),
    })
    .optional(),
  request: z.unknown().optional(),
  output: z.unknown().optional(),
  /** Exact payload fed back to the LLM when it differs from raw/archived `output` (e.g. disk offload schema or `$rN` refs). */
  modelOutput: z.unknown().optional(),
  error: z.string().optional(),
});
export const executionViewSchema = z.object({
  prompts: z
    .array(
      z.object({
        id: z.string(),
        kind: z.enum(["initial", "append", "selection"]),
        text: z.string(),
        sender: z.string(),
        sentAt: z.string(),
        at: z.string(),
      }),
    )
    .optional(),
  runId: z.string(),
  nodes: z.array(executionNodeSchema),
  samplingTier: z.enum(["casual", "lookup", "deep"]).optional(),
});
export const toolViewSchema = z.object({
  name: z.string(),
  description: z.string(),
  requiredRole: z.enum(["member", "admin", "owner"]).optional(),
  risk: z.enum(["read", "write", "external"]),
  inputSchema: z.record(z.string(), z.unknown()),
});
export type ExecutionNodeView = z.infer<typeof executionNodeSchema>;
export type ExecutionView = z.infer<typeof executionViewSchema>;
export type ToolView = z.infer<typeof toolViewSchema>;

/**
 * Compute effective decode duration (ms) for tok/s calculation.
 * - New nodes emit `first_token` on the very first streamed token (including reasoning/thinking),
 *   so `durationMs - ttftMs` accurately covers all `usage.output` tokens.
 * - Legacy nodes recorded `ttftMs` AFTER thinking completed (`hasThinking && !ttftIncludesThinking`),
 *   so subtracting `ttftMs` drops the thinking decode window and explodes tok/s; fall back to `durationMs`.
 * - Also guards against buffered gateways flushing output in a single tail burst.
 */
export function computeDecodeDurationMs(
  durationMs: number,
  ttftMs: number | null,
  outputTokens?: number | null,
  options?: { hasThinking?: boolean; ttftIncludesThinking?: boolean },
): number {
  if (options?.hasThinking && !options?.ttftIncludesThinking) return durationMs;
  if (ttftMs !== null && ttftMs >= 0 && durationMs > ttftMs + 50) {
    const decode = durationMs - ttftMs;
    const out = typeof outputTokens === "number" && outputTokens > 0 ? outputTokens : 0;
    if (out > 30 && decode < 250 && durationMs > 500) return durationMs;
    if (
      !options?.ttftIncludesThinking &&
      out >= 150 &&
      decode < durationMs * 0.35 &&
      out / (decode / 1000) > 500
    ) {
      return durationMs;
    }
    return decode;
  }
  return durationMs;
}
