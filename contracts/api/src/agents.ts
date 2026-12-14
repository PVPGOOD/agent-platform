import { z } from "zod";

export const reasoningEffortSchema = z.enum(["none", "low", "medium", "high"]);

const binding = z
  .object({
    revision: z.number().int().positive(),
    models: z.array(z.string().min(1)).max(5),
    temperature: z.number().min(0).max(2).nullable(),
    reasoningEffort: reasoningEffortSchema.nullable().optional(),
    guardEnabled: z.boolean().optional(),
    budget: z
      .object({
        wallMs: z.number().int().min(100).max(600_000),
        maxOutputTokens: z.number().int().min(16).max(32768),
        maxOutputCharacters: z.number().int().min(100).max(200_000),
        maxContextTokens: z.number().int().min(1024).max(10_000_000).optional(),
      })
      .strict(),
  })
  .strict()
  .refine((value) => new Set(value.models).size === value.models.length, {
    message: "Duplicate models",
    path: ["models"],
  });
export const agentBindingSchema = binding.refine((value) => value.models.length > 0, {
  message: "Choose at least one model",
  path: ["models"],
});
export const agentViewSchema = z.object({
  id: z.string(),
  name: z.string(),
  description: z.string(),
  purpose: z.string(),
  inheritsModels: z.boolean().optional(),
  binding,
});
export type ReasoningEffort = z.infer<typeof reasoningEffortSchema>;
export type AgentBinding = z.infer<typeof agentBindingSchema>;
export type AgentView = z.infer<typeof agentViewSchema>;
