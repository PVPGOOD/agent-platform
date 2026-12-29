import { z } from "zod";

export const systemEventKindSchema = z.enum([
  "platform.announcement",
  "platform.update",
  "identity.role_changed",
  "identity.merged",
  "identity.merge_undone",
  "workspace.changed",
  "mcp.changed",
  "skills.changed",
  "context.compacted",
  "model.switched",
]);

export const broadcastDeliveryModeSchema = z.enum([
  "agent_activate",
  "context_notice",
  "direct_send",
]);

export const broadcastTargetScopeSchema = z.enum([
  "subscribed",
  "groups",
  "all_groups",
  "user_groups",
]);

export const semverDiffSchema = z.enum(["major", "minor", "patch", "same", "unknown"]);

export const broadcastTargetSchema = z
  .object({
    scope: broadcastTargetScopeSchema,
    conversationKeys: z.array(z.string().trim().min(1).max(256)).max(100).optional(),
    userId: z.string().trim().min(1).max(128).optional(),
  })
  .strict();

export const broadcastDeliveryItemSchema = z.object({
  conversationKey: z.string(),
  connectorId: z.string(),
  groupName: z.string(),
  state: z.enum(["sent", "injected", "skipped", "failed", "unknown"]),
  messageId: z.string().optional(),
  text: z.string().optional(),
  reason: z.string().optional(),
});

export const updateDecisionSchema = z.object({
  currentVersion: z.string().nullable(),
  targetVersion: z.string().nullable(),
  semverDiff: semverDiffSchema,
  shouldUpdate: z.boolean(),
  shouldBroadcast: z.boolean(),
  triggeredUpdate: z.boolean(),
  usedModel: z.boolean(),
  reason: z.string(),
});

export const systemBroadcastRecordSchema = z.object({
  id: z.string(),
  kind: systemEventKindSchema,
  mode: broadcastDeliveryModeSchema,
  title: z.string(),
  summary: z.string(),
  payload: z.record(z.string(), z.unknown()),
  targetScope: broadcastTargetScopeSchema,
  actorId: z.string().optional(),
  dedupKey: z.string().optional(),
  createdAt: z.string(),
  deliveries: z.array(broadcastDeliveryItemSchema),
  agentDecision: updateDecisionSchema.optional(),
});

export const systemContextEventSchema = z.object({
  id: z.string(),
  kind: systemEventKindSchema,
  title: z.string(),
  summary: z.string(),
  at: z.string(),
  payload: z.record(z.string(), z.unknown()).optional(),
});

export const systemBroadcastCreateSchema = z
  .object({
    kind: systemEventKindSchema.default("platform.announcement"),
    mode: broadcastDeliveryModeSchema.default("agent_activate"),
    title: z.string().trim().min(1).max(120),
    content: z.string().trim().min(1).max(2000),
    target: broadcastTargetSchema.default({ scope: "subscribed" }),
    payload: z.record(z.string(), z.unknown()).optional(),
    dedupKey: z.string().trim().min(1).max(256).optional(),
  })
  .strict();

export const updateEvaluateRequestSchema = z
  .object({
    autoApply: z.boolean().default(true),
    allowBroadcast: z.boolean().default(true),
  })
  .strict();

export const updateEvaluateResultSchema = z.object({
  decision: updateDecisionSchema,
  broadcast: systemBroadcastRecordSchema.nullable(),
});

export type SystemEventKind = z.infer<typeof systemEventKindSchema>;
export type BroadcastDeliveryMode = z.infer<typeof broadcastDeliveryModeSchema>;
export type BroadcastTargetScope = z.infer<typeof broadcastTargetScopeSchema>;
export type SemverDiff = z.infer<typeof semverDiffSchema>;
export type BroadcastTarget = z.infer<typeof broadcastTargetSchema>;
export type BroadcastDeliveryItem = z.infer<typeof broadcastDeliveryItemSchema>;
export type UpdateDecision = z.infer<typeof updateDecisionSchema>;
export type SystemBroadcastRecord = z.infer<typeof systemBroadcastRecordSchema>;
export type SystemContextEvent = z.infer<typeof systemContextEventSchema>;
export type SystemBroadcastCreate = z.infer<typeof systemBroadcastCreateSchema>;
export type UpdateEvaluateRequest = z.infer<typeof updateEvaluateRequestSchema>;
export type UpdateEvaluateResult = z.infer<typeof updateEvaluateResultSchema>;
