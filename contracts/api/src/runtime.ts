import { z } from "zod";
import { executionNodeSchema } from "./execution.js";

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
    linkedTo: z.string().min(1).nullable().optional(),
  })
  .refine(
    ({ linkedTo, role, nickname }) =>
      linkedTo === undefined
        ? role !== undefined || nickname !== undefined
        : role === undefined && nickname === undefined,
    { message: "请修改角色或昵称，或单独设置身份关联" },
  );
export const identityDeleteResultSchema = z.object({ deleted: z.literal(true) });
export const identityViewSchema = identityRolePatchSchema.extend({
  id: z.string(),
  platform: z.string(),
  userId: z.string(),
  nickname: z.string(),
  linkedTo: z.string().nullable().optional(),
  groups: z
    .array(z.object({ key: z.string(), connectorId: z.string(), id: z.string(), name: z.string() }))
    .optional(),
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
  avgTtftMs: z.number().nonnegative().nullable().optional(),
  tokensPerSec: z.number().nonnegative().nullable().optional(),
});
export type UsageMetrics = z.infer<typeof usageMetricsSchema>;
export const usageAgentItemSchema = usageMetricsSchema.extend({
  agentId: z.string(),
  isSubagent: z.boolean(),
  isLegacy: z.boolean().optional(),
  simulatedCalls: tokenCount,
  productionTokens: tokenCount.nullable(),
  testTokens: tokenCount.nullable(),
});
export type UsageAgentItem = z.infer<typeof usageAgentItemSchema>;
export const usageModelItemSchema = usageMetricsSchema.extend({
  key: z.string(),
  providerId: z.string(),
  providerName: z.string(),
  modelId: z.string().nullable(),
  remoteModelId: z.string(),
  modelName: z.string(),
  simulated: z.boolean(),
  productionTokens: tokenCount.nullable(),
  testTokens: tokenCount.nullable(),
});
export type UsageModelItem = z.infer<typeof usageModelItemSchema>;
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
  byModel: z.array(usageModelItemSchema),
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
  connectorId: z.string().optional(),
  platform: z.string().optional(),
  conversationName: z.string().optional(),
  senderName: z.string().optional(),
  messageExcerpt: z.string().optional(),
  providerName: z.string().optional(),
  modelName: z.string().optional(),
  ttftMs: z.number().nonnegative().nullable().optional(),
  durationMs: z.number().nonnegative().nullable().optional(),
  tokensPerSec: z.number().nonnegative().nullable().optional(),
  inputTokens: tokenCount.nullable().optional(),
  outputTokens: tokenCount.nullable().optional(),
  cachedInputTokens: tokenCount.nullable().optional(),
  llmCalls: tokenCount.optional(),
  toolCalls: tokenCount.optional(),
});
export const legacyCategorySchema = z.enum([
  "agent_executions",
  "regression_agents",
  "agent_mcp",
  "specialist_bindings",
  "default_snapshots",
  "search_keys",
  "provider_refs",
  "contract_versions",
]);
export const legacyItemSchema = z.object({
  id: z.string(),
  category: legacyCategorySchema,
  label: z.string(),
  detail: z.string(),
  count: tokenCount,
  action: z.enum(["delete", "migrate"]),
  agentId: z.string().optional(),
});
export const legacyScanResultSchema = z.object({
  scannedAt: z.string(),
  totalCount: tokenCount,
  items: z.array(legacyItemSchema),
});
export const legacyCleanupRequestSchema = z
  .object({
    categories: z.array(legacyCategorySchema).optional(),
    agentIds: z.array(z.string().min(1)).optional(),
  })
  .strict();
export const legacyCleanupResultSchema = z.object({
  cleanedCount: tokenCount,
  actions: z.array(z.string()),
  remaining: legacyScanResultSchema,
});
export type LegacyCategory = z.infer<typeof legacyCategorySchema>;
export type LegacyItem = z.infer<typeof legacyItemSchema>;
export type LegacyScanResult = z.infer<typeof legacyScanResultSchema>;
export type LegacyCleanupRequest = z.infer<typeof legacyCleanupRequestSchema>;
export type LegacyCleanupResult = z.infer<typeof legacyCleanupResultSchema>;
export const diagnosticRunSchema = z.object({
  run: runViewSchema,
  failedNodes: z.array(executionNodeSchema),
  nodes: z.array(executionNodeSchema),
});
export const diagnosticConversationSchema = z.object({
  id: z.string(),
  name: z.string(),
  platform: z.string(),
  connectorId: z.string(),
  messages: z.array(
    z.object({
      id: z.string(),
      sender: z.string(),
      self: z.boolean(),
      sentAt: z.string(),
      text: z.string(),
      runId: z.string().optional(),
    }),
  ),
  runs: z.array(diagnosticRunSchema),
});
export const recentDiagnosticsSchema = z.object({
  generatedAt: z.string(),
  failedRuns: z.array(diagnosticRunSchema),
  recentConversations: z.array(diagnosticConversationSchema),
});
export type DiagnosticRun = z.infer<typeof diagnosticRunSchema>;
export type DiagnosticConversation = z.infer<typeof diagnosticConversationSchema>;
export type RecentDiagnostics = z.infer<typeof recentDiagnosticsSchema>;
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
