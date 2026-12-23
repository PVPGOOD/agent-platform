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

// A gateway can expose several brands. Use the model namespace, never the connection name.
const modelNamespaces = new Map([
  ["moonshotai", "Kimi"],
  ["moonshot", "Kimi"],
  ["minimax", "MiniMax"],
  ["qwen", "Qwen"],
  ["x-ai", "Grok"],
  ["xai", "Grok"],
  ["z-ai", "GLM"],
  ["deepseek", "DeepSeek"],
  ["meta-llama", "Meta / Llama"],
  ["tencent", "Tencent"],
  ["xiaomi", "Xiaomi"],
  ["mistralai", "Mistral"],
  ["mistral", "Mistral"],
  ["openrouter", "OpenRouter"],
  ["nvidia", "NVIDIA"],
  ["perplexity", "Perplexity"],
  ["cohere", "Cohere"],
  ["amazon", "Amazon"],
  ["bytedance", "ByteDance"],
  ["microsoft", "Microsoft"],
]);

function identifyModel(value: string) {
  const parts = value.trim().toLowerCase().split("/");
  const rawNamespace = (parts.at(-2) ?? "").replace(/^~/, "");
  const id = parts.at(-1)!.split(":")[0]!;
  if (rawNamespace === "meta") {
    return /^muse(?:[.:_-]|$)/.test(id) ? "Meta / Muse" : "Meta / Llama";
  }
  const namespace = modelNamespaces.get(rawNamespace);
  if (namespace) return namespace;
  if (/^(?:gemini|gemma)(?:[.-]|$)/.test(id)) return "Google / Gemini";
  if (/^claude(?:[.-]|$)/.test(id)) return "Anthropic / Claude";
  if (/^deepseek(?:[.-]|$)/.test(id)) return "DeepSeek";
  if (/^(?:gpt|chatgpt|o[1-9])(?:[.-]|$)/.test(id)) return "OpenAI / GPT";
  if (/^minimax(?:[.:_-]|$)/.test(id)) return "MiniMax";
  if (/^(?:kimi|moonshot)(?:[.:_-]|$)/.test(id)) return "Kimi";
  if (/^(?:qwen|qwq|qvq)(?:[0-9.:_-]|$)/.test(id)) return "Qwen";
  if (/^glm(?:[0-9.:_-]|$)/.test(id)) return "GLM";
  if (/^grok(?:[0-9.:_-]|$)/.test(id)) return "Grok";
  if (/^muse(?:[.:_-]|$)/.test(id)) return "Meta / Muse";
  if (/^llama(?:[0-9.:_-]|$)/.test(id)) return "Meta / Llama";
  if (/^(?:hunyuan|hy\d)(?:[.:_-]|$)/.test(id)) return "Tencent";
  if (/^mimo(?:[.:_-]|$)/.test(id)) return "Xiaomi";
  if (/^(?:mistral|ministral|codestral|pixtral|voxtral)(?:[0-9.:_-]|$)/.test(id)) return "Mistral";
  if (/^nemotron(?:[0-9.:_-]|$)/.test(id)) return "NVIDIA";
  if (/^sonar(?:[0-9.:_-]|$)/.test(id)) return "Perplexity";
  if (/^command(?:[0-9.:_-]|$)/.test(id)) return "Cohere";
  if (/^nova(?:[0-9.:_-]|$)/.test(id)) return "Amazon";
  if (id === "mock-chat") return "本地 Mock";
}

export function modelGroup(model: Pick<ModelView, "remoteModelId" | "metadata">): string {
  return (
    identifyModel(model.remoteModelId) ??
    (model.metadata && identifyModel(model.metadata.catalogId)) ??
    "其他模型"
  );
}

export function isFastModel(model: Pick<ModelView, "remoteModelId" | "metadata">): boolean {
  return (
    modelGroup(model) === "OpenAI / GPT" &&
    /(?:^|[-.:/])fast(?:$|[-.:/])/i.test(model.remoteModelId)
  );
}
