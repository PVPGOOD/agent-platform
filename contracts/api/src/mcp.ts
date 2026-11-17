import { z } from "zod";

export const mcpReviewSchema = z
  .object({
    revision: z.number().int().positive(),
    approval: z
      .object({
        readOnly: z.literal(true),
        agentId: z.string().min(1),
        allowedArguments: z.array(z.string().min(1).max(48)).max(16),
      })
      .strict()
      .nullable(),
  })
  .strict();

export const mcpCatalogSchema = z.object({
  agentIds: z.array(z.string()),
  servers: z.array(
    z.object({
      id: z.string(),
      revision: z.number().int().positive(),
      tools: z.array(
        z.object({
          id: z.string(),
          remoteName: z.string(),
          description: z.string(),
          inputSchema: z.record(z.string(), z.unknown()),
          supported: z.boolean(),
          approval: mcpReviewSchema.shape.approval,
        }),
      ),
    }),
  ),
});
export type McpCatalog = z.infer<typeof mcpCatalogSchema>;
export type McpReview = z.infer<typeof mcpReviewSchema>;
