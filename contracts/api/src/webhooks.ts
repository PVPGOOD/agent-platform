import { z } from "zod";
import { securityEventTypeSchema } from "./audit.js";

export const webhookFormatSchema = z.enum(["generic", "feishu", "dingtalk", "wecom", "shirobot"]);
export type WebhookFormat = z.infer<typeof webhookFormatSchema>;

export const webhookEndpointSchema = z.object({
  id: z.string(),
  name: z.string(),
  url: z.string(),
  format: webhookFormatSchema,
  hasSecret: z.boolean(),
  enabled: z.boolean(),
  events: z.array(securityEventTypeSchema),
  bruteForceThreshold: z.number(),
  bruteForceWindowSec: z.number(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type WebhookEndpointView = z.infer<typeof webhookEndpointSchema>;

export const webhookCreateSchema = z.object({
  name: z.string().trim().min(1).max(80),
  url: z.url({ protocol: /^https?$/ }).max(512),
  format: webhookFormatSchema.default("generic"),
  secret: z.string().max(256).optional(),
  enabled: z.boolean().default(true),
  events: z
    .array(securityEventTypeSchema)
    .min(1)
    .default(["login.success", "login.failure", "brute_force.detected"]),
  bruteForceThreshold: z.coerce.number().int().min(2).max(100).default(5),
  bruteForceWindowSec: z.coerce.number().int().min(30).max(3600).default(300),
});
export type WebhookCreateInput = z.infer<typeof webhookCreateSchema>;

export const webhookPatchSchema = z.object({
  name: z.string().trim().min(1).max(80).optional(),
  url: z.url({ protocol: /^https?$/ }).max(512).optional(),
  format: webhookFormatSchema.optional(),
  secret: z.string().max(256).optional(),
  enabled: z.boolean().optional(),
  events: z.array(securityEventTypeSchema).min(1).optional(),
  bruteForceThreshold: z.coerce.number().int().min(2).max(100).optional(),
  bruteForceWindowSec: z.coerce.number().int().min(30).max(3600).optional(),
});
export type WebhookPatchInput = z.infer<typeof webhookPatchSchema>;

export const webhookDeliverySchema = z.object({
  id: z.string(),
  webhookId: z.string(),
  eventType: z.string(),
  status: z.enum(["sent", "failed"]),
  httpStatus: z.number().nullable(),
  error: z.string(),
  createdAt: z.string(),
});
export type WebhookDeliveryView = z.infer<typeof webhookDeliverySchema>;

export const webhookDeleteResultSchema = z.object({ ok: z.literal(true) });

export const webhookTestDraftSchema = z.object({
  name: z.string().trim().max(80).default("测试 Webhook"),
  url: z.url({ protocol: /^https?$/ }).max(512),
  format: webhookFormatSchema.default("generic"),
  secret: z.string().max(256).optional(),
});
export type WebhookTestDraftInput = z.infer<typeof webhookTestDraftSchema>;
