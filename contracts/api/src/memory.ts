import { z } from "zod";

const status = z.enum(["active", "disputed"]);
const slot = z.string().trim().min(1).max(48);
export const MEMORY_CREATE_CONTENT_LIMIT = 500;
export const MEMORY_EDIT_CONTENT_LIMIT = 1200;
const content = z.string().trim().min(1).max(MEMORY_EDIT_CONTENT_LIMIT);
const createContent = content.max(MEMORY_CREATE_CONTENT_LIMIT);
const memberKind = z.enum(["profile", "preference"]);
const groupKind = z.enum(["summary", "consensus", "background", "decision"]);

export const memoryViewSchema = z.object({
  id: z.string(),
  conversationId: z.string(),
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
});
export const memoryCreateSchema = z.discriminatedUnion("scope", [
  z.object({
    scope: z.literal("member"),
    subject: z.string().min(1).max(1024),
    kind: memberKind,
    slot,
    content: createContent,
  }),
  z.object({ scope: z.literal("group"), kind: groupKind, slot, content: createContent }),
]);
export const memoryParticipantSchema = z.object({
  id: z.string(),
  name: z.string(),
  userId: z.string(),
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
});
export const memoryDeleteResultSchema = z.object({ deleted: z.literal(true) });
export const memoryBatchDeleteSchema = z.strictObject({
  ids: z.array(z.string().min(1)).min(1).max(500),
});
export const memoryBatchDeleteResultSchema = z.object({
  deletedCount: z.number().int().nonnegative(),
});
export type MemoryView = z.infer<typeof memoryViewSchema>;
export type MemoryCreate = z.infer<typeof memoryCreateSchema>;
export type MemoryPatch = z.infer<typeof memoryPatchSchema>;
