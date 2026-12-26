import { z } from "zod";

export const mcpUiScalarSchema = z.union([z.string(), z.number(), z.boolean()]);
export type McpUiScalar = z.infer<typeof mcpUiScalarSchema>;

export const mcpUiStateSchema = z.record(z.string().max(64), mcpUiScalarSchema);
export type McpUiState = z.infer<typeof mcpUiStateSchema>;

export const mcpUiActionSchema = z.object({
  id: z.string().min(1).max(64),
  payload: mcpUiStateSchema.optional(),
});
export type McpUiAction = z.infer<typeof mcpUiActionSchema>;

export const mcpUiViewMetaSchema = z.object({
  id: z.string().min(1).max(64),
  label: z.string().min(1).max(80),
  description: z.string().max(300).optional(),
});
export type McpUiViewMeta = z.infer<typeof mcpUiViewMetaSchema>;

const safeHttpUrlSchema = z
  .string()
  .min(1)
  .max(2048)
  .refine((raw) => {
    try {
      const u = new URL(raw);
      return u.protocol === "https:" || u.protocol === "http:";
    } catch {
      return false;
    }
  }, "Only http/https URLs are allowed");

const optionSchema = z.object({
  value: z.string().max(120),
  label: z.string().min(1).max(120),
});

const pillItemSchema = z.object({
  id: z.string().min(1).max(120),
  label: z.string().min(1).max(160),
  href: safeHttpUrlSchema.optional(),
  badge: z.string().max(40).optional(),
  tone: z.enum(["neutral", "success", "warning", "danger"]).optional(),
  disabled: z.boolean().optional(),
  title: z.string().max(400).optional(),
});

export type McpUiNode =
  | {
      type: "section";
      title: string;
      description?: string | undefined;
      actions?: McpUiNode[] | undefined;
      children: McpUiNode[];
    }
  | {
      type: "stack";
      gap?: "sm" | "md" | "lg" | undefined;
      children: McpUiNode[];
    }
  | {
      type: "row";
      wrap?: boolean | undefined;
      justify?: "start" | "between" | "end" | undefined;
      children: McpUiNode[];
    }
  | {
      type: "grid";
      columns?: 1 | 2 | 3 | "auto" | undefined;
      children: McpUiNode[];
    }
  | {
      type: "card";
      children: McpUiNode[];
    }
  | {
      type: "tabs";
      label: string;
      stateKey: string;
      value: string;
      options: Array<{ value: string; label: string }>;
    }
  | {
      type: "select";
      label: string;
      stateKey: string;
      value: string;
      options: Array<{ value: string; label: string }>;
    }
  | {
      type: "input";
      label: string;
      stateKey: string;
      value: string;
      placeholder?: string | undefined;
    }
  | {
      type: "button";
      label: string;
      variant?: "primary" | "ghost" | "default" | undefined;
      action: McpUiAction;
    }
  | {
      type: "heading";
      level?: 3 | 4 | undefined;
      text: string;
    }
  | {
      type: "text";
      text: string;
      tone?: "default" | "muted" | "danger" | undefined;
      clamp?: number | undefined;
    }
  | {
      type: "badge";
      text: string;
      tone?: "neutral" | "success" | "warning" | "danger" | undefined;
    }
  | {
      type: "stat";
      label: string;
      value: string;
      tone?: "neutral" | "success" | "warning" | "danger" | undefined;
    }
  | {
      type: "link";
      label: string;
      href: string;
    }
  | {
      type: "pills";
      title?: string | undefined;
      items: Array<z.infer<typeof pillItemSchema>>;
    }
  | { type: "divider" }
  | {
      type: "empty";
      title: string;
      description?: string | undefined;
    };

export const mcpUiNodeSchema: z.ZodType<McpUiNode> = z.lazy(() =>
  z.discriminatedUnion("type", [
    z.object({
      type: z.literal("section"),
      title: z.string().max(160),
      description: z.string().max(400).optional(),
      actions: z.array(mcpUiNodeSchema).max(8).optional(),
      children: z.array(mcpUiNodeSchema).max(120),
    }),
    z.object({
      type: z.literal("stack"),
      gap: z.enum(["sm", "md", "lg"]).optional(),
      children: z.array(mcpUiNodeSchema).max(120),
    }),
    z.object({
      type: z.literal("row"),
      wrap: z.boolean().optional(),
      justify: z.enum(["start", "between", "end"]).optional(),
      children: z.array(mcpUiNodeSchema).max(40),
    }),
    z.object({
      type: z.literal("grid"),
      columns: z.union([z.literal(1), z.literal(2), z.literal(3), z.literal("auto")]).optional(),
      children: z.array(mcpUiNodeSchema).max(100),
    }),
    z.object({
      type: z.literal("card"),
      children: z.array(mcpUiNodeSchema).max(24),
    }),
    z.object({
      type: z.literal("tabs"),
      label: z.string().max(80),
      stateKey: z.string().min(1).max(64),
      value: z.string().max(120),
      options: z.array(optionSchema).min(1).max(16),
    }),
    z.object({
      type: z.literal("select"),
      label: z.string().max(80),
      stateKey: z.string().min(1).max(64),
      value: z.string().max(120),
      options: z.array(optionSchema).min(1).max(50),
    }),
    z.object({
      type: z.literal("input"),
      label: z.string().max(80),
      stateKey: z.string().min(1).max(64),
      value: z.string().max(400),
      placeholder: z.string().max(160).optional(),
    }),
    z.object({
      type: z.literal("button"),
      label: z.string().min(1).max(80),
      variant: z.enum(["primary", "ghost", "default"]).optional(),
      action: mcpUiActionSchema,
    }),
    z.object({
      type: z.literal("heading"),
      level: z.union([z.literal(3), z.literal(4)]).optional(),
      text: z.string().max(300),
    }),
    z.object({
      type: z.literal("text"),
      text: z.string().max(4000),
      tone: z.enum(["default", "muted", "danger"]).optional(),
      clamp: z.number().int().min(1).max(10).optional(),
    }),
    z.object({
      type: z.literal("badge"),
      text: z.string().max(80),
      tone: z.enum(["neutral", "success", "warning", "danger"]).optional(),
    }),
    z.object({
      type: z.literal("stat"),
      label: z.string().max(80),
      value: z.string().max(80),
      tone: z.enum(["neutral", "success", "warning", "danger"]).optional(),
    }),
    z.object({
      type: z.literal("link"),
      label: z.string().max(240),
      href: safeHttpUrlSchema,
    }),
    z.object({
      type: z.literal("pills"),
      title: z.string().max(160).optional(),
      items: z.array(pillItemSchema).max(200),
    }),
    z.object({
      type: z.literal("divider"),
    }),
    z.object({
      type: z.literal("empty"),
      title: z.string().max(120),
      description: z.string().max(300).optional(),
    }),
  ]),
);

export const mcpUiRequestSchema = z
  .object({
    state: mcpUiStateSchema.optional(),
    action: mcpUiActionSchema.optional(),
  })
  .strict()
  .default({});
export type McpUiRequest = z.infer<typeof mcpUiRequestSchema>;

export const mcpUiResponseSchema = z.object({
  viewId: z.string().min(1).max(64),
  title: z.string().max(160).optional(),
  state: mcpUiStateSchema,
  nodes: z.array(mcpUiNodeSchema).max(120),
});
export type McpUiResponse = z.infer<typeof mcpUiResponseSchema>;
