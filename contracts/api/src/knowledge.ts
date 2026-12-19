import { z } from "zod";

const knowledgeKindSchema = z.enum(["article", "answer", "official"]);

export const knowledgeQuerySchema = z
  .object({
    query: z.string().trim().max(160).optional(),
    tag: z.string().trim().min(1).max(60).optional(),
    since: z.iso.date().optional(),
    kind: knowledgeKindSchema.optional(),
    conversationKey: z.string().trim().min(1).max(500).optional(),
  })
  .strict();

const itemSchema = z.object({
  id: z.string(),
  kind: knowledgeKindSchema,
  title: z.string(),
  summary: z.string(),
  sourceName: z.string().nullable(),
  tags: z.array(z.string()),
  citations: z.array(
    z.object({ url: z.url({ protocol: /^https?$/ }), verifiedAt: z.string().nullable() }),
  ),
  publishedAt: z.string().nullable(),
  indexedAt: z.string().nullable(),
  toolGroup: z.string().optional(),
});

export const knowledgeItemsSchema = z.array(itemSchema);
export const knowledgeSourcesSchema = z.array(
  z.object({
    id: z.string(),
    name: z.string(),
    url: z.url({ protocol: /^https$/ }),
    catalog: z.url({ protocol: /^https$/ }),
    tags: z.array(z.string()),
    checkedAt: z.string().nullable(),
    succeededAt: z.string().nullable(),
    error: z.string().nullable(),
  }),
);

export type KnowledgeQuery = z.infer<typeof knowledgeQuerySchema>;
