import { z } from "zod";

export const reasoningEffortSchema = z.enum(["none", "low", "medium", "high"]);

export const personaExampleSchema = z
  .object({
    scene: z.string().trim().min(1).max(60),
    user: z.string().trim().min(1).max(400),
    assistant: z.string().trim().min(1).max(1200),
  })
  .strict();

export const agentPersonaSchema = z
  .object({
    enabled: z.boolean(),
    name: z.string().trim().min(1).max(40),
    pronoun: z.string().trim().min(1).max(40),
    style: z.string().trim().min(1).max(4000),
    examples: z.array(personaExampleSchema).max(6),
  })
  .strict();

export const responseSegmentSchema = z
  .object({
    enabled: z.boolean(),
    startDelimiter: z.string().trim().min(1).max(24),
    endDelimiter: z.string().trim().min(1).max(24),
    splitDeliveries: z.boolean(),
  })
  .strict()
  .refine((value) => value.startDelimiter !== value.endDelimiter, {
    message: "Start and end delimiters must differ",
    path: ["endDelimiter"],
  });

const binding = z
  .object({
    revision: z.number().int().positive(),
    models: z.array(z.string().min(1)).max(5),
    temperature: z.number().min(0).max(2).nullable(),
    reasoningEffort: reasoningEffortSchema.nullable().optional(),
    guardEnabled: z.boolean().optional(),
    persona: agentPersonaSchema.optional(),
    responseSegment: responseSegmentSchema.optional(),
    budget: z
      .object({
        wallMs: z.number().int().min(100).max(600_000),
        maxOutputTokens: z.number().int().min(16).max(32768),
        maxOutputCharacters: z.number().int().min(100).max(200_000),
        maxContextTokens: z.number().int().min(1024).max(10_000_000).optional(),
        softTotalTokens: z.number().int().min(1).max(10_000_000).optional(),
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
export const resetDefaultsScopeSchema = z.enum(["all", "persona", "agents", "mcp"]);
export const resetDefaultsRequestSchema = z
  .object({
    scope: resetDefaultsScopeSchema.default("all"),
  })
  .strict();
export const resetDefaultsResultSchema = z.object({
  scope: resetDefaultsScopeSchema,
  agents: z.array(agentViewSchema),
});
export type ResetDefaultsScope = z.infer<typeof resetDefaultsScopeSchema>;
export type ResetDefaultsResult = z.infer<typeof resetDefaultsResultSchema>;
export type ReasoningEffort = z.infer<typeof reasoningEffortSchema>;
export type PersonaExample = z.infer<typeof personaExampleSchema>;
export type AgentPersona = z.infer<typeof agentPersonaSchema>;
export type ResponseSegmentConfig = z.infer<typeof responseSegmentSchema>;
export type AgentBinding = z.infer<typeof agentBindingSchema>;
export type AgentView = z.infer<typeof agentViewSchema>;
