import { z } from "zod";
import { modelCreateSchema } from "./models.js";

export const adapterSchema = z.enum([
  "mock",
  "openai",
  "anthropic",
  "google",
  "deepseek",
  "openai-compatible",
]);
const baseUrl = z.url().refine((value) => {
  const url = URL.parse(value);
  return Boolean(
    url &&
    ["http:", "https:"].includes(url.protocol) &&
    !url.username &&
    !url.password &&
    !url.search &&
    !url.hash,
  );
}, "API 地址必须是 HTTP(S) 基础地址，且不能包含凭据、查询参数或片段");
export const providerModelSchema = modelCreateSchema.omit({ connectionId: true });
const providerConnectionSchema = z.object({
  adapter: adapterSchema,
  baseUrl: baseUrl.optional(),
  apiKey: z.string().min(1).max(8192).optional(),
});
function validateConnection(value: z.infer<typeof providerConnectionSchema>, ctx: z.RefinementCtx) {
  if (value.adapter !== "mock" && !value.apiKey)
    ctx.addIssue({ code: "custom", path: ["apiKey"], message: "请输入 API key" });
  if (value.adapter === "openai-compatible" && !value.baseUrl)
    ctx.addIssue({ code: "custom", path: ["baseUrl"], message: "兼容接口需要 API 地址" });
}
export const providerProbeSchema = providerConnectionSchema
  .extend({ includeModels: z.boolean() })
  .strict()
  .superRefine(validateConnection);
export const gatewaySchema = z.enum(["cliproxyapi", "sub2api", "newapi", "unknown"]);
export const catalogSourceSchema = z.enum(["primary", "fallback", "cache", "unavailable"]);
export type CatalogSource = z.infer<typeof catalogSourceSchema>;
export const providerProbeResultSchema = z.object({
  latencyMs: z.number().nonnegative(),
  gateway: gatewaySchema.optional(),
  models: z.array(providerModelSchema).optional(),
  catalogAvailable: z.boolean().optional(),
  catalogSource: catalogSourceSchema.optional(),
  catalogWarning: z.string().optional(),
});
export const providerCreateSchema = z
  .object({
    name: z.string().trim().min(1).max(100),
    ...providerConnectionSchema.shape,
    enabled: z.boolean().default(true),
    models: z.array(providerModelSchema).max(1000).optional(),
  })
  .strict()
  .superRefine((value, ctx) => {
    validateConnection(value, ctx);
    if (
      value.models &&
      new Set(value.models.map((model) => model.remoteModelId)).size !== value.models.length
    )
      ctx.addIssue({ code: "custom", path: ["models"], message: "不能重复导入同一个模型 ID" });
  });
export const providerPatchSchema = z
  .object({
    revision: z.number().int().positive(),
    name: z.string().trim().min(1).max(100).optional(),
    baseUrl: baseUrl.nullable().optional(),
    apiKey: z.string().min(1).max(8192).optional(),
    enabled: z.boolean().optional(),
    modelIds: z.array(z.string().min(1)).optional(),
  })
  .strict();
export const providerViewSchema = z.object({
  id: z.string(),
  name: z.string(),
  adapter: adapterSchema,
  baseUrl: baseUrl.optional(),
  enabled: z.boolean(),
  hasCredential: z.boolean(),
  revision: z.number().int().positive(),
});
export const providerTestSchema = z
  .object({ remoteModelId: z.string().trim().min(1).max(200) })
  .strict();
export const providerDeleteSchema = z
  .object({ revision: z.number().int().positive(), modelCount: z.number().int().nonnegative() })
  .strict();
export const providerDeleteResultSchema = z.object({ deleted: z.literal(true) });
export const providerRefreshSchema = z.object({ revision: z.number().int().positive() }).strict();
export const providerRefreshResultSchema = z.object({
  added: z.number().int().nonnegative(),
  updated: z.number().int().nonnegative().optional(),
  gateway: gatewaySchema.optional(),
  catalogAvailable: z.boolean().optional(),
  catalogSource: catalogSourceSchema.optional(),
  catalogWarning: z.string().optional(),
});
export type ProviderDelete = z.infer<typeof providerDeleteSchema>;
export const providerTestResultSchema = z.object({
  ok: z.boolean(),
  latencyMs: z.number(),
  message: z.string(),
});
export type ProviderCreate = z.input<typeof providerCreateSchema>;
export type ProviderPatch = z.infer<typeof providerPatchSchema>;
export type ProviderView = z.infer<typeof providerViewSchema>;
export type ProviderModel = z.infer<typeof providerModelSchema>;
export type ProviderProbe = z.infer<typeof providerProbeSchema>;
export type ProviderProbeResult = z.infer<typeof providerProbeResultSchema>;
