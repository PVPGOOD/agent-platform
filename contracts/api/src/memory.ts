import { z } from "zod";

const status = z.enum(["active", "disputed"]);
const slot = z.string().trim().min(1).max(48);
export const MEMORY_CREATE_CONTENT_LIMIT = 500;
export const MEMORY_EDIT_CONTENT_LIMIT = 1200;
const content = z.string().trim().min(1).max(MEMORY_EDIT_CONTENT_LIMIT);
const createContent = content.max(MEMORY_CREATE_CONTENT_LIMIT);
const memberKind = z.enum(["profile", "preference"]);
const groupKind = z.enum(["summary", "consensus", "background", "decision"]);
export const memoryHorizonSchema = z.enum(["short", "medium", "long"]);
export const memoryActivationSchema = z.enum(["global", "contextual"]);
export const memoryScopeModeSchema = z.enum(["global", "conversation"]);
export const memoryHeatSchema = z.enum(["hot", "warm", "cooling", "cold"]);
const tagsSchema = z.array(z.string().trim().min(1).max(24)).max(8);

export const memoryViewSchema = z.object({
  id: z.string(),
  conversationId: z.string(),
  conversationName: z.string().nullable().optional(),
  subject: z.string(),
  subjectName: z.string().nullable(),
  kind: z.union([memberKind, groupKind]),
  slot,
  content,
  status,
  source: z.enum(["self", "operator", "derived"]),
  evidenceId: z.string().nullable(),
  revision: z.number().int().positive(),
  validFrom: z.string().datetime(),
  validTo: z.string().datetime().nullable(),
  horizon: memoryHorizonSchema,
  activation: memoryActivationSchema,
  scopeMode: memoryScopeModeSchema,
  tags: z.array(z.string()),
  weight: z.number().min(0).max(1),
  heat: memoryHeatSchema,
  ageLabel: z.string(),
  recordedAt: z.string(),
});

const optionalMetaFields = {
  horizon: memoryHorizonSchema.optional(),
  activation: memoryActivationSchema.optional(),
  scopeMode: memoryScopeModeSchema.optional(),
  tags: tagsSchema.optional(),
};

export const memoryCreateSchema = z.discriminatedUnion("scope", [
  z.object({
    scope: z.literal("member"),
    subject: z.string().min(1).max(1024),
    kind: memberKind,
    slot,
    content: createContent,
    ...optionalMetaFields,
  }),
  z.object({
    scope: z.literal("group"),
    kind: groupKind,
    slot,
    content: createContent,
    horizon: memoryHorizonSchema.optional(),
    activation: memoryActivationSchema.optional(),
    tags: tagsSchema.optional(),
  }),
]);

export const memoryParticipantSchema = z.object({
  id: z.string(),
  name: z.string(),
  userId: z.string(),
});

export const memorySubjectSummarySchema = z.object({
  id: z.string(),
  name: z.string(),
  userId: z.string(),
  platform: z.string(),
  activeCount: z.number().int().nonnegative(),
  retiredCount: z.number().int().nonnegative(),
  latestAt: z.string().nullable(),
});

export const memoryVersionSchema = memoryViewSchema.extend({
  evidence: z.array(
    z.object({ id: z.string(), sentAt: z.string(), excerpt: z.string(), truncated: z.boolean() }),
  ),
});

export const memoryPatchSchema = z.object({
  revision: z.number().int().positive(),
  content,
  status,
  ...optionalMetaFields,
});

export const sessionDigestViewSchema = z.object({
  id: z.string(),
  conversationKey: z.string(),
  startMessageId: z.string(),
  endMessageId: z.string(),
  startAt: z.string(),
  endAt: z.string(),
  messageCount: z.number().int().nonnegative(),
  speakers: z.array(z.string()),
  topic: z.string(),
  summary: z.string(),
  evidenceIds: z.array(z.string()),
  createdAt: z.string(),
});

export const memoryDeleteResultSchema = z.object({ deleted: z.literal(true) });
export const memoryBatchDeleteSchema = z.strictObject({
  ids: z.array(z.string().min(1)).min(1).max(500),
});
export const memoryBatchDeleteResultSchema = z.object({
  deletedCount: z.number().int().nonnegative(),
});

export type MemoryHorizonView = z.infer<typeof memoryHorizonSchema>;
export type MemoryActivationView = z.infer<typeof memoryActivationSchema>;
export type MemoryScopeModeView = z.infer<typeof memoryScopeModeSchema>;
export type MemoryView = z.infer<typeof memoryViewSchema>;
export type SessionDigestView = z.infer<typeof sessionDigestViewSchema>;
export type MemorySubjectSummaryView = z.infer<typeof memorySubjectSummarySchema>;
export type MemoryCreate = z.infer<typeof memoryCreateSchema>;
export type MemoryPatch = z.infer<typeof memoryPatchSchema>;
