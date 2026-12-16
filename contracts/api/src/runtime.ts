import { z } from "zod";

export const identityRoleSchema = z.enum(["member", "admin", "owner"]);
export const identityRolePatchSchema = z.strictObject({
  revision: z.number().int().positive(),
  role: identityRoleSchema,
});
export const identityUpsertSchema = z.strictObject({
  platform: z.string().trim().min(1).max(64),
  userId: z.string().trim().min(1).max(128),
  nickname: z.string().trim().min(1).max(100).optional(),
  role: identityRoleSchema.default("member"),
});
export const identityPatchSchema = z
  .strictObject({
    revision: z.number().int().positive(),
    role: identityRoleSchema.optional(),
    nickname: z.string().trim().min(1).max(100).optional(),
  })
  .refine((value) => value.role !== undefined || value.nickname !== undefined, {
    message: "至少需要修改角色或昵称",
  });
export const identityDeleteResultSchema = z.object({ deleted: z.literal(true) });
export const identityViewSchema = identityRolePatchSchema.extend({
  id: z.string(),
  platform: z.string(),
  userId: z.string(),
  nickname: z.string(),
});
export type IdentityView = z.infer<typeof identityViewSchema>;
export type IdentityUpsert = z.input<typeof identityUpsertSchema>;
export type IdentityPatch = z.infer<typeof identityPatchSchema>;

export const mockMessageSchema = z
  .object({
    userId: z.string().trim().min(1).max(100),
    nickname: z.string().trim().min(1).max(100),
    conversationId: z.string().trim().min(1).max(100),
    text: z.string().trim().min(1).max(8000),
    mentionBot: z.boolean().default(true),
    quoteMessageId: z.string().optional(),
  })
  .strict();
export const simulatorMessageSchema = mockMessageSchema.extend({
  connectorId: z.string().min(1).optional(),
});
export const simulatorResultSchema = z.object({ messageId: z.string() });
export const messageAttachmentSchema = z.object({
  kind: z.enum(["image", "audio", "video", "file"]),
  mediaId: z.string().optional(),
  fileName: z.string().optional(),
  mimeType: z.string().optional(),
  size: z.number().int().nonnegative().optional(),
  summary: z.string().optional(),
  transcript: z.string().optional(),
  downloadUrl: z.string().optional(),
});
export type MessageAttachmentView = z.infer<typeof messageAttachmentSchema>;
export const messageViewSchema = z.object({
  id: z.string(),
  externalId: z.string(),
  conversationId: z.string(),
  sender: z.string(),
  text: z.string(),
  self: z.boolean(),
  sentAt: z.string(),
  runId: z.string().optional(),
  attachments: z.array(messageAttachmentSchema).optional(),
});
export const conversationViewSchema = z.object({
  id: z.string(),
  name: z.string(),
  platform: z.string(),
  connectorId: z.string(),
  externalId: z.string(),
  kind: z.enum(["group", "private", "channel"]).optional(),
});
export const conversationPatchSchema = z.strictObject({
  name: z.string().trim().min(1).max(100),
});
export const conversationDeleteResultSchema = z.object({ deleted: z.literal(true) });
export const conversationBatchDeleteSchema = z.strictObject({
  ids: z.array(z.string().min(1)).min(1).max(200),
});
export const conversationBatchDeleteResultSchema = z.object({
  deletedIds: z.array(z.string()),
  skippedIds: z.array(
    z.object({
      id: z.string(),
      reason: z.enum(["missing", "busy"]),
    }),
  ),
});
const tokenCount = z.number().int().nonnegative();
export const usageRangeSchema = z.enum(["all", "24h", "7d", "30d"]);
export type UsageRange = z.infer<typeof usageRangeSchema>;
export const usageMetricsSchema = z.object({
  callCount: tokenCount,
  totalTokens: tokenCount.nullable(),
  inputTokens: tokenCount.nullable(),
  outputTokens: tokenCount.nullable(),
  cachedInputTokens: tokenCount.nullable(),
  cacheReportedInputTokens: tokenCount.nullable(),
  missingCalls: tokenCount,
  missingCacheCalls: tokenCount,
  estimated: z.boolean(),
});
export type UsageMetrics = z.infer<typeof usageMetricsSchema>;
export const usageAgentItemSchema = usageMetricsSchema.extend({
  agentId: z.string(),
  isSubagent: z.boolean(),
  simulatedCalls: tokenCount,
  productionTokens: tokenCount.nullable(),
  testTokens: tokenCount.nullable(),
});
export type UsageAgentItem = z.infer<typeof usageAgentItemSchema>;
export const usageConversationItemSchema = usageMetricsSchema.extend({
  id: z.string(),
  name: z.string(),
  platform: z.string(),
  connectorId: z.string(),
  isTest: z.boolean(),
  mainTokens: tokenCount.nullable(),
  subagentTokens: tokenCount.nullable(),
  latestAt: z.string().nullable(),
});
export type UsageConversationItem = z.infer<typeof usageConversationItemSchema>;
export const usageRegressionReportSchema = usageMetricsSchema.extend({
  fileName: z.string(),
  createdAt: z.string().nullable(),
  scenarioCount: tokenCount,
  passedCount: tokenCount,
  modelLabel: z.string().nullable(),
});
export type UsageRegressionReport = z.infer<typeof usageRegressionReportSchema>;
export const usageSummarySchema = z.object({
  range: usageRangeSchema,
  generatedAt: z.string(),
  overall: usageMetricsSchema,
  runtime: usageMetricsSchema,
  production: usageMetricsSchema,
  mockConversations: usageMetricsSchema,
  regression: usageMetricsSchema.extend({
    reportCount: tokenCount,
    scenarioCount: tokenCount,
    passedCount: tokenCount,
    reports: z.array(usageRegressionReportSchema),
  }),
  byAgent: z.array(usageAgentItemSchema),
  byConversation: z.array(usageConversationItemSchema),
});
export type UsageSummaryView = z.infer<typeof usageSummarySchema>;
export const conversationUsageSchema = z.object({
  totalTokens: tokenCount.nullable(),
  totalInputTokens: tokenCount.nullable(),
  totalOutputTokens: tokenCount.nullable(),
  missingCalls: tokenCount,
  estimated: z.boolean(),
  cachedInputTokens: tokenCount.nullable(),
  cacheReportedInputTokens: tokenCount.nullable(),
  missingCacheCalls: tokenCount,
  contextTokens: tokenCount.nullable(),
  latestOutputTokens: tokenCount.nullable(),
  contextEstimated: z.boolean(),
  contextBudget: tokenCount.positive().nullable(),
  contextWindow: tokenCount.positive().nullable(),
  llmCallCount: tokenCount.optional(),
  mainInputTokens: tokenCount.nullable().optional(),
  mainOutputTokens: tokenCount.nullable().optional(),
  subagentInputTokens: tokenCount.nullable().optional(),
  subagentOutputTokens: tokenCount.nullable().optional(),
  subagentCallCount: tokenCount.optional(),
  uncompactedMessages: tokenCount.optional(),
  pollutedResearchTurns: tokenCount.optional(),
});
export type ConversationUsageView = z.infer<typeof conversationUsageSchema>;
export const traceSchema = z.object({ stage: z.string(), at: z.string(), detail: z.string() });
export const runViewSchema = z.object({
  id: z.string(),
  conversationKey: z.string(),
  actorId: z.string(),
  state: z.enum(["pending", "running", "done", "failed"]),
  createdAt: z.string(),
  updatedAt: z.string(),
  modelId: z.string().optional(),
  output: z.string().optional(),
  error: z.string().optional(),
  trace: z.array(traceSchema),
  queueWaitMs: z.number().optional(),
});
export const deliveryViewSchema = z.object({
  id: z.string(),
  runId: z.string(),
  state: z.string(),
  messageId: z.string().optional(),
  error: z.string().optional(),
});
const connectorStatusSchema = z.object({
  connected: z.boolean(),
  connectorId: z.string().nullable(),
  error: z.string().nullable(),
});
const connectorViewSchema = connectorStatusSchema.extend({ name: z.string() });
export type ConnectorView = z.infer<typeof connectorViewSchema>;
export const buildInfoSchema = z.object({
  version: z.string().nullable(),
  commit: z
    .string()
    .regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/)
    .nullable(),
  timestamp: z.iso.datetime(),
  development: z.boolean(),
});
export type BuildInfo = z.infer<typeof buildInfoSchema>;
export const healthSchema = z.object({
  ok: z.boolean(),
  build: buildInfoSchema.optional(),
  connector: connectorStatusSchema,
  connectors: z.array(connectorViewSchema),
});
export type HealthView = z.infer<typeof healthSchema>;
export const updateStatusSchema = z.object({
  version: z.string().nullable(),
  targetVersion: z.string().nullable(),
  checkedAt: z.iso.datetime().nullable(),
  state: z.enum([
    "unmanaged",
    "ready",
    "checking",
    "current",
    "downloading",
    "waiting",
    "installing",
    "updated",
    "retrying",
    "rolled_back",
  ]),
});
export type UpdateStatus = z.infer<typeof updateStatusSchema>;
export const updateCheckSchema = z.object({ queued: z.literal(true) });
export const updateNoticeGroupSchema = z.strictObject({
  connectorId: z.string().trim().min(1).max(128),
  platform: z.string().trim().min(1).max(128),
  conversationId: z.string().trim().min(1).max(128),
});
export const updateNoticeGroupsSchema = z.array(updateNoticeGroupSchema).max(32);
export type UpdateNoticeGroup = z.infer<typeof updateNoticeGroupSchema>;
export const errorSchema = z.object({
  error: z.object({
    code: z.string(),
    message: z.string(),
    requestId: z.string(),
    fieldErrors: z.record(z.string(), z.array(z.string())).optional(),
  }),
});
export const pageSchema = <T extends z.ZodType>(item: T) =>
  z.object({ items: z.array(item), nextCursor: z.string().nullable() });
export type SimulatorMessage = z.input<typeof simulatorMessageSchema>;
export type RunView = z.infer<typeof runViewSchema>;
export type MessageView = z.infer<typeof messageViewSchema>;
export type ConversationView = z.infer<typeof conversationViewSchema>;
export type ConversationPatch = z.infer<typeof conversationPatchSchema>;
