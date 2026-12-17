import { z } from "zod";

export const modelMetadataSchema = z.object({
  catalogId: z.string().max(250),
  match: z.literal("base-model").optional(),
  effort: z
    .enum(["none", "minimal", "low", "medium", "high", "xhigh", "max", "thinking"])
    .optional(),
  speed: z.enum(["fast", "tiered"]).optional(),
  tools: z.boolean().optional(),
  reasoning: z.boolean().optional(),
  images: z.boolean().optional(),
  temperature: z.boolean().optional(),
  releaseDate: z.iso.date().optional(),
  lastUpdated: z.iso.date().optional(),
});

export const modelCreateSchema = z
  .object({
    name: z.string().trim().min(1).max(100),
    connectionId: z.string().min(1),
    remoteModelId: z.string().trim().min(1).max(200),
    contextWindow: z.number().int().positive().max(10_000_000).default(256_000),
    metadata: modelMetadataSchema.optional(),
  })
  .strict();
export const modelViewSchema = modelCreateSchema.extend({
  id: z.string(),
  revision: z.number().int().positive(),
});
export const modelPatchSchema = modelCreateSchema
  .omit({ connectionId: true })
  .partial()
  .extend({ revision: z.number().int().positive() })
  .strict();
export type ModelView = z.infer<typeof modelViewSchema>;

type DatedModel = Pick<ModelView, "remoteModelId" | "metadata">;

export function compareModelRelease(a: DatedModel, b: DatedModel): number {
  return (
    (b.metadata?.releaseDate ?? "").localeCompare(a.metadata?.releaseDate ?? "") ||
    a.remoteModelId.localeCompare(b.remoteModelId, "en")
  );
}

export function modelGroup(model: Pick<ModelView, "remoteModelId" | "metadata">): string {
  const id = (model.metadata?.catalogId ?? model.remoteModelId).toLowerCase().split("/").at(-1)!;
  if (/^gemini(?:[.-]|$)/.test(id)) return "Google / Gemini";
  if (/^claude(?:[.-]|$)/.test(id)) return "Anthropic / Claude";
  if (/^deepseek(?:[.-]|$)/.test(id)) return "DeepSeek";
  if (/^(?:gpt|chatgpt|o[1-9])(?:[.-]|$)/.test(id)) return "OpenAI / GPT";
  if (id === "mock-chat") return "本地 Mock";
  return "其他模型";
}

export function isFastModel(model: Pick<ModelView, "remoteModelId" | "metadata">): boolean {
  return (
    modelGroup(model) === "OpenAI / GPT" &&
    /(?:^|[-.:/])fast(?:$|[-.:/])/i.test(model.remoteModelId)
  );
}
