import { z } from "zod";
import { executionNodeSchema } from "./execution.js";

export const identityRoleSchema = z.enum(["member", "admin", "owner"]);

export const maxUploadBytes = 100 * 1024 * 1024;
export const maxUploadBase64Length = Math.ceil(maxUploadBytes / 3) * 4;
export const maxUploadFiles = 4;
export const maxInlineImageBytes = 8 * 1024 * 1024;

const mockInput = z
  .object({
    userId: z.string().trim().min(1).max(100),
    nickname: z.string().trim().min(1).max(100),
    conversationId: z.string().trim().min(1).max(100),
    text: z.string().trim().min(1).max(8000),
    mentionBot: z.boolean().default(true),
    quoteMessageId: z.string().optional(),
  })
  .strict();
export const mockMessageSchema = mockInput.extend({
  media: z
    .array(
      z
        .object({
          type: z.literal("media"),
          kind: z.enum(["image", "file"]),
          mediaId: z.string().regex(/^[a-f0-9]{32}$/),
          fileName: z.string().max(255),
          mimeType: z.string(),
          size: z.number().int().nonnegative(),
        })
        .strict(),
    )
    .max(maxUploadFiles)
    .optional(),
});
export const simulatorMessageSchema = mockInput.extend({
  uploads: z
    .array(
      z
        .object({
          fileName: z.string().trim().min(1).max(255),
          dataBase64: z.string().min(1).max(maxUploadBase64Length),
        })
        .strict(),
    )
    .max(maxUploadFiles)
    .optional(),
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
export const messageMemoryCapturedItemSchema = z.object({
  id: z.string(),
  kind: z.enum(["profile", "preference", "summary", "consensus", "background", "decision"]),
  slot: z.string(),
  content: z.string(),
  activation: z.enum(["global", "contextual"]),
  horizon: z.enum(["short", "medium", "long"]),
  subjectName: z.string().nullable().optional(),
});
export type MessageMemoryCapturedItemView = z.infer<typeof messageMemoryCapturedItemSchema>;
export const messageMemoryCaptureSchema = z.object({
  status: z.enum(["organizing", "captured", "none", "failed"]),
  accepted: z.number().int().nonnegative(),
  durationMs: z.number().int().nonnegative().optional(),
  error: z.string().optional(),
  items: z.array(messageMemoryCapturedItemSchema).default([]),
});
export type MessageMemoryCaptureView = z.infer<typeof messageMemoryCaptureSchema>;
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
  memoryCapture: messageMemoryCaptureSchema.optional(),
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
export const modelPricingSchema = z.object({
  inputPerMillion: z.number().nonnegative(),
  cacheReadPerMillion: z.number().nonnegative().nullable(),
  outputPerMillion: z.number().nonnegative(),
  source: z.enum(["models.dev", "builtin"]),
});
export type ModelPricingView = z.infer<typeof modelPricingSchema>;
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
  costUsd: z.number().nonnegative().nullable().optional(),
  cacheSavedUsd: z.number().nonnegative().nullable().optional(),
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
  pricing: modelPricingSchema.nullable().optional(),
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
export const usageCacheAlertSchema = z.object({
  code: z.enum(["cache_bust", "cache_hit_low", "background_output_bloat", "uncached_input_heavy"]),
  severity: z.enum(["warning", "critical"]),
  title: z.string(),
  detail: z.string(),
  suggestion: z.string(),
  agentId: z.string().optional(),
  modelKey: z.string().optional(),
  callCount: tokenCount.optional(),
});
export type UsageCacheAlert = z.infer<typeof usageCacheAlertSchema>;
export const pricingCatalogMetaSchema = z.object({
  source: z.string(),
  modelCount: tokenCount,
  syncedAt: z.string().nullable(),
});
export type PricingCatalogMeta = z.infer<typeof pricingCatalogMetaSchema>;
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
  alerts: z.array(usageCacheAlertSchema).default([]),
  pricingCatalog: pricingCatalogMetaSchema.optional(),
});
export type UsageSummaryView = z.infer<typeof usageSummarySchema>;
export const usageDeleteRequestSchema = z
  .object({
    scope: z.enum(["all", "model", "agent", "conversation", "regression"]),
    range: usageRangeSchema.optional(),
    providerId: z.string().min(1).optional(),
    remoteModelId: z.string().min(1).optional(),
    agentId: z.string().min(1).optional(),
    conversationId: z.string().min(1).optional(),
    fileName: z.string().min(1).optional(),
  })
  .strict();
export type UsageDeleteRequest = z.infer<typeof usageDeleteRequestSchema>;
export const usageDeleteResultSchema = z.object({
  deletedEvents: tokenCount,
  deletedReports: tokenCount,
});
export type UsageDeleteResult = z.infer<typeof usageDeleteResultSchema>;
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
  connector: connectorStatusSchema.optional(),
  connectors: z.array(connectorViewSchema).optional(),
});
export type HealthView = z.infer<typeof healthSchema>;
export const updateStatusSchema = z.object({
  version: z.string().nullable(),
  targetVersion: z.string().nullable(),
  checkedAt: z.iso.datetime().nullable(),
  targetBuild: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .nullable()
    .optional(),
  previousVersion: z.string().nullable().optional(),
  previousBuild: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .nullable()
    .optional(),
  operation: z.enum(["update", "rollback"]).optional(),
  retryAt: z.iso.datetime().nullable().optional(),
  paused: z.boolean().optional(),
  canCancel: z.boolean().optional(),
  canPause: z.boolean().optional(),
  canRollback: z.boolean().optional(),
  progress: z
    .object({
      receivedBytes: z.number().int().nonnegative(),
      totalBytes: z.number().int().positive().nullable(),
      bytesPerSec: z.number().nonnegative().nullable().optional(),
      etaSeconds: z.number().int().nonnegative().nullable().optional(),
    })
    .optional(),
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
    "cancelled",
    "paused",
    "reverted",
    "rollback_failed",
  ]),
});
export type UpdateStatus = z.infer<typeof updateStatusSchema>;
export const updateActionSchema = z.enum(["cancel", "pause", "resume", "rollback"]);
export type UpdateAction = z.infer<typeof updateActionSchema>;
export const updateCheckSchema = z.object({ queued: z.literal(true) });
export const updateNoticeGroupsSchema = z.array(z.string().trim().min(1).max(512)).max(64);
export type UpdateNoticeGroupId = string;
export const platformRestartResultSchema = z.strictObject({
  accepted: z.literal(true),
  mode: z.enum(["managed", "process"]),
});
export type PlatformRestartResult = z.infer<typeof platformRestartResultSchema>;
export const networkProxySettingsSchema = z.strictObject({
  revision: z.number().int().positive(),
  proxyUrl: z.string().trim().max(512),
  noProxy: z.string().trim().max(1024),
  effectiveProxyUrl: z.string().nullable(),
  effectiveSource: z.enum(["settings", "env", "none"]),
  envProxyUrl: z.string().nullable(),
});
export type NetworkProxySettingsView = z.infer<typeof networkProxySettingsSchema>;
export const networkProxySettingsPatchSchema = z.strictObject({
  revision: z.number().int().positive(),
  proxyUrl: z.string().trim().max(512),
  noProxy: z.string().trim().max(1024).default(""),
});
export type NetworkProxySettingsPatch = z.input<typeof networkProxySettingsPatchSchema>;
export const ingestStateSchema = z.strictObject({
  conversationKey: z.string(),
  connectorId: z.string(),
  conversationPaused: z.boolean(),
  connectorPaused: z.boolean(),
});
export type IngestState = z.infer<typeof ingestStateSchema>;
export const ingestStatePatchSchema = z.strictObject({
  conversationPaused: z.boolean().optional(),
  connectorPaused: z.boolean().optional(),
});
export type IngestStatePatch = z.infer<typeof ingestStatePatchSchema>;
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
