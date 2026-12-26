import { z } from "zod";
import { mcpUiViewMetaSchema } from "./mcp-ui.js";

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

export const builtinMcpIcons = ["git-branch", "terminal", "search", "globe", "wrench"] as const;
export type BuiltinMcpIcon = (typeof builtinMcpIcons)[number];

export const builtinMcpFieldSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("secret"),
    key: z.string(),
    label: z.string(),
    description: z.string().optional(),
    placeholder: z.string().optional(),
    hasValue: z.boolean(),
    clearLabel: z.string().optional(),
  }),
  z.object({
    kind: z.literal("text"),
    key: z.string(),
    label: z.string(),
    description: z.string().optional(),
    placeholder: z.string().optional(),
    value: z.string(),
  }),
  z.object({
    kind: z.literal("boolean"),
    key: z.string(),
    label: z.string(),
    description: z.string().optional(),
    value: z.boolean(),
  }),
  z.object({
    kind: z.literal("number"),
    key: z.string(),
    label: z.string(),
    description: z.string().optional(),
    value: z.number(),
    min: z.number().optional(),
    max: z.number().optional(),
  }),
]);
export type BuiltinMcpField = z.infer<typeof builtinMcpFieldSchema>;

export const builtinMcpToolSchema = z.object({
  name: z.string(),
  toolset: z.string().optional(),
  description: z.string(),
});

export const builtinMcpToolsetSchema = z.object({
  id: z.string(),
  label: z.string(),
  enabled: z.boolean(),
});

export const builtinMcpViewSchema = z.object({
  id: z.string(),
  title: z.string(),
  navLabel: z.string(),
  icon: z.enum(builtinMcpIcons),
  description: z.string(),
  revision: z.number().int().positive(),
  enabled: z.boolean(),
  supportsCheck: z.boolean(),
  status: z.enum(["unchecked", "ok", "auth", "limited", "unavailable"]),
  statusSummary: z.string().nullable(),
  checkedAt: z.string().nullable(),
  fields: z.array(builtinMcpFieldSchema),
  toolsets: z.array(builtinMcpToolsetSchema),
  tools: z.array(builtinMcpToolSchema),
  uiViews: z.array(mcpUiViewMetaSchema).optional(),
});

export const builtinMcpPatchSchema = z
  .object({
    revision: z.number().int().positive(),
    enabled: z.boolean(),
    toolsets: z
      .array(z.string().min(1).max(64))
      .refine((list) => new Set(list).size === list.length)
      .optional(),
    values: z.record(z.string(), z.union([z.string(), z.boolean(), z.number()])).optional(),
    secrets: z.record(z.string(), z.string().trim().min(1).max(512).nullable()).optional(),
    secretList: z.record(z.string(), z.array(z.string().trim().min(1).max(512))).optional(),
  })
  .strict();

export type BuiltinMcpView = z.infer<typeof builtinMcpViewSchema>;
export type BuiltinMcpPatch = z.infer<typeof builtinMcpPatchSchema>;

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
      .max(64)
      .refine((ids) => new Set(ids).size === ids.length),
  })
  .strict();
export const agentMcpViewSchema = agentMcpSelectionSchema.extend({
  usesDefault: z.boolean().optional(),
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
          fixedArguments: z
            .record(z.string(), z.union([z.string(), z.number(), z.boolean()]))
            .optional(),
          approval: mcpReviewSchema.shape.approval,
        }),
      ),
    }),
  ),
});
export type McpCatalog = z.infer<typeof mcpCatalogSchema>;
export type McpReview = z.infer<typeof mcpReviewSchema>;

export const infoFeedSourceViewSchema = z.object({
  id: z.string(),
  name: z.string(),
  toolset: z.string(),
  category: z.string(),
  url: z.string(),
  enabled: z.boolean(),
  cachedCount: z.number().int().nullable(),
  lastFetchedAt: z.string().nullable(),
});
export type InfoFeedSourceView = z.infer<typeof infoFeedSourceViewSchema>;

export const infoFeedItemViewSchema = z.object({
  id: z.string(),
  source: z.string(),
  sourceName: z.string(),
  category: z.string(),
  title: z.string(),
  url: z.string(),
  discussionUrl: z.string().optional(),
  summary: z.string(),
  author: z.string().optional(),
  publishedAt: z.string().nullable(),
  score: z.number().optional(),
  comments: z.number().optional(),
  tags: z.array(z.string()),
});
export type InfoFeedItemView = z.infer<typeof infoFeedItemViewSchema>;

export const infoFeedsPreviewSchema = z.object({
  enabled: z.boolean(),
  retrievedAt: z.string(),
  totalCollected: z.number().int(),
  sourceStatus: z.record(z.string(), z.string()),
  sources: z.array(infoFeedSourceViewSchema),
  items: z.array(infoFeedItemViewSchema),
});
export type InfoFeedsPreview = z.infer<typeof infoFeedsPreviewSchema>;

const workspaceBase = {
  revision: z.number().int().positive(),
  mode: z.enum(["host", "docker"]),
  path: z
    .string()
    .max(200)
    .refine(
      (p) =>
        !p ||
        p
          .split("/")
          .every(
            (s) => s && s === s.trim() && s !== "." && s !== ".." && !/[\\:\x00-\x1f]/.test(s),
          ),
    ),
};
const mutation = {
  ...workspaceBase,
  path: workspaceBase.path.refine((p) => p.length > 0),
  conversationKey: z.string().min(1).max(256).optional(),
};
const dimensions = {
  cols: z.number().int().min(2).max(500),
  rows: z.number().int().min(1).max(200),
};
const session = { ...workspaceBase, id: z.uuid() };
export const workspaceRequestSchema = z.discriminatedUnion("action", [
  z.strictObject({ ...mutation, action: z.literal("upload"), data: z.base64().max(11184812) }),
  z.strictObject({ ...mutation, action: z.literal("delete") }),
  z.strictObject({ ...workspaceBase, action: z.literal("open"), ...dimensions }),
  z.strictObject({
    ...session,
    action: z.literal("input"),
    data: z.string().max(8192),
    ...dimensions,
  }),
  z.strictObject({ ...session, action: z.literal("poll") }),
  z.strictObject({ ...session, action: z.literal("close") }),
  z.strictObject({
    ...workspaceBase,
    action: z.literal("list"),
    offset: z.number().int().nonnegative().optional(),
  }),
  z.strictObject({ ...workspaceBase, action: z.literal("preview") }),
  z.strictObject({
    ...workspaceBase,
    action: z.literal("exec"),
    command: z.string().trim().min(1).max(4000),
  }),
]);
export const workspaceResponseSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("upload"), bytes: z.number() }),
  z.object({ action: z.literal("delete"), trash: z.string() }),
  z.object({ action: z.literal("open"), id: z.uuid() }),
  z.object({ action: z.literal("input") }),
  z.object({ action: z.literal("close") }),
  z.object({ action: z.literal("poll"), data: z.string(), done: z.boolean() }),
  z.object({
    action: z.literal("list"),
    entries: z.array(z.object({ name: z.string(), directory: z.boolean() })),
    total: z.number(),
    terminal: z.boolean(),
  }),
  z.object({
    action: z.literal("preview"),
    png: z.string().optional(),
    text: z.string(),
    bytes: z.number(),
    binary: z.boolean(),
    truncated: z.boolean(),
  }),
  z.object({
    action: z.literal("exec"),
    stdout: z.string(),
    stderr: z.string(),
    exitCode: z.number(),
    truncated: z.boolean(),
  }),
]);
export type WorkspaceRequest = z.infer<typeof workspaceRequestSchema>;
export type WorkspaceResponse = z.infer<typeof workspaceResponseSchema>;

export const revealedSecretSchema = z.strictObject({ value: z.string().nullable() });
export type RevealedSecret = z.infer<typeof revealedSecretSchema>;

export const searchKeyRevealSchema = z.strictObject({
  provider: z.enum(["exa", "tavily"]),
  credentialId: z.string().min(1),
});
export type SearchKeyReveal = z.infer<typeof searchKeyRevealSchema>;

export const builtinSecretRevealSchema = z.strictObject({
  key: z.string().min(1).max(64),
});
export type BuiltinSecretReveal = z.infer<typeof builtinSecretRevealSchema>;
