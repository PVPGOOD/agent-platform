import { z } from "zod";

export const searchProviders = ["exa", "tavily"] as const;
const keyChange = z
  .string()
  .trim()
  .min(1)
  .max(512)
  .regex(/^[\x21-\x7e]+$/);
export const maxSearchKeys = 5;
const credentialId = z.string().min(1).max(64);
const credentialEdit = z
  .object({
    id: credentialId.optional(),
    key: keyChange.optional(),
  })
  .strict()
  .refine(({ id, key }) => Boolean(id || key));
export const searchMcpPatchSchema = z
  .object({
    revision: z.number().int().positive(),
    enabled: z.boolean(),
    credentials: z
      .partialRecord(z.enum(searchProviders), z.array(credentialEdit).max(maxSearchKeys))
      .optional(),
  })
  .strict();
export const searchMcpSchema = z.object({
  revision: z.number().int().positive(),
  enabled: z.boolean(),
  providers: z.record(
    z.enum(searchProviders),
    z.object({
      credentials: z.array(
        z.object({
          id: credentialId,
          status: z.enum(["unchecked", "ok", "auth", "limited", "unavailable"]),
          checkedAt: z.iso.datetime().nullable(),
        }),
      ),
    }),
  ),
  tool: z.object({ name: z.string(), description: z.string() }),
});
export type SearchMcpView = z.infer<typeof searchMcpSchema>;
export type SearchMcpPatch = z.infer<typeof searchMcpPatchSchema>;
export const searchMcpCheckSchema = z
  .object({
    provider: z.enum(searchProviders).optional(),
    credentialId: credentialId.optional(),
  })
  .strict()
  .refine((input) => !input.credentialId || Boolean(input.provider))
  .default({});
export type SearchMcpCheck = z.output<typeof searchMcpCheckSchema>;

export const githubMcpSchema = z.object({
  revision: z.number().int().positive(),
  enabled: z.boolean(),
  hasToken: z.boolean(),
  status: z.enum(["unchecked", "ok", "auth", "limited", "unavailable"]),
  remaining: z.number().int().nullable(),
  limit: z.number().int().nullable(),
  resetAt: z.string().nullable(),
  checkedAt: z.string().nullable(),
  tools: z.array(
    z.object({
      name: z.string(),
      description: z.string(),
    }),
  ),
});
export const githubMcpPatchSchema = z
  .object({
    revision: z.number().int().positive(),
    enabled: z.boolean(),
    token: z.string().trim().min(1).max(256).nullable().optional(),
  })
  .strict();
export type GitHubMcpView = z.infer<typeof githubMcpSchema>;
export type GitHubMcpPatch = z.infer<typeof githubMcpPatchSchema>;
export const mcpSwitchSchema = z
  .object({
    revision: z.number().int().positive(),
    enabled: z.boolean(),
  })
  .strict();
export const agentMcpSelectionSchema = z
  .object({
    revision: z.number().int().positive(),
    toolIds: z
      .array(z.string().min(1).max(64))
      .max(32)
      .refine((ids) => new Set(ids).size === ids.length),
  })
  .strict();
export const agentMcpViewSchema = agentMcpSelectionSchema.extend({
  tools: z.array(
    z.object({
      id: z.string(),
      name: z.string(),
      server: z.string(),
      available: z.boolean(),
    }),
  ),
});
export type AgentMcpSelection = z.infer<typeof agentMcpSelectionSchema>;
export type AgentMcpView = z.infer<typeof agentMcpViewSchema>;

export const mcpReviewSchema = z
  .object({
    revision: z.number().int().positive(),
    approval: z
      .object({
        readOnly: z.literal(true),
        allowedArguments: z.array(z.string().min(1).max(48)).max(16),
      })
      .strict()
      .nullable(),
  })
  .strict();

export const mcpCatalogSchema = z.object({
  servers: z.array(
    z.object({
      id: z.string(),
      revision: z.number().int().positive(),
      enabled: z.boolean().default(true),
      status: z.enum(["unchecked", "ok", "unavailable"]).default("unchecked"),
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
