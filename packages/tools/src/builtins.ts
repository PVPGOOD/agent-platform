import { z } from "zod";
import type { ToolContext, ToolDefinition } from "./registry.js";

export interface BuiltinToolHandlers {
  read(limit: number): unknown;
  delegate(template: string, tasks: string[], context: ToolContext): Promise<unknown>;
}

export interface ToolCatalogEntry extends Pick<ToolDefinition, "contract" | "inputSchema"> {
  assigned?: true;
  bind(handlers: BuiltinToolHandlers): ToolDefinition;
}

export function builtinToolCatalog(templates: readonly string[]): ToolCatalogEntry[] {
  const readSchema = z.object({ limit: z.number().int().min(1).max(30).default(20) }).strict();
  const mathSchema = z
    .object({
      operation: z.enum(["add", "subtract", "multiply", "divide"]),
      a: z.number(),
      b: z.number(),
    })
    .strict();
  const delegateSchema = z
    .object({
      template: z.enum(templates),
      tasks: z.array(z.string().min(1).max(4000)).min(1).max(4),
    })
    .strict();
  function define<S extends z.ZodType>(
    name: string,
    description: string,
    schema: S,
    handler: (
      input: z.infer<S>,
      context: ToolContext,
      handlers: BuiltinToolHandlers,
    ) => Promise<unknown>,
  ): ToolCatalogEntry {
    const { $schema: _dialect, ...inputSchema } = z.toJSONSchema(schema);
    const contract: ToolDefinition["contract"] = {
      name,
      description,
      requiredRole: "member",
      risk: "read",
      sideEffects: false,
      idempotent: true,
      scope: "conversation",
      timeoutMs: 30_000,
    };
    return {
      contract,
      inputSchema,
      bind: (handlers) => ({
        contract,
        inputSchema,
        parseInput: (input) => schema.parse(input),
        handler: (input, context) => handler(input as z.infer<S>, context, handlers),
      }),
    };
  }
  return [
    define(
      "conversation_read",
      "读取当前连接器会话的近期原始消息，用于连续对话和指代查询。不能查询其他会话。",
      readSchema,
      async (input, _context, handlers) => handlers.read(input.limit),
    ),
    define(
      "math_calculate",
      "用代码执行加、减、乘、除，返回实测计算值。禁止执行任意代码。",
      mathSchema,
      async (input) => {
        if (input.operation === "divide" && input.b === 0) throw new Error("Division by zero");
        const result =
          input.operation === "add"
            ? input.a + input.b
            : input.operation === "subtract"
              ? input.a - input.b
              : input.operation === "multiply"
                ? input.a * input.b
                : input.a / input.b;
        if (!Number.isFinite(result)) throw new Error("Non-finite result");
        return { ...input, result, verified: true };
      },
    ),
    ...(templates.length
      ? [
          define(
            "agent_delegate",
            "并行派发 1 至 4 个独立任务到同一模板（summarizer：离线摘要；web_research：联网取证；math：复杂推导；coding：复杂编程分析）。只提供完成派单所需信息，子 Agent 不再派发。",
            delegateSchema,
            (input, context, handlers) => handlers.delegate(input.template, input.tasks, context),
          ),
        ]
      : []),
  ];
}
