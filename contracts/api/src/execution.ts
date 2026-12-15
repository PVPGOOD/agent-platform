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
      estimated: z.boolean().optional(),
    })
    .optional(),
  request: z.unknown().optional(),
  output: z.unknown().optional(),
  error: z.string().optional(),
});
export const executionViewSchema = z.object({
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
