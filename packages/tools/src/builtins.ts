import { z } from "zod";
import type { ToolContext, ToolDefinition } from "./registry.js";

export const builtinToolNames = ["conversation_read", "math_calculate", "agent_delegate"] as const;
export function builtinTools(handlers: {
  read(limit: number): unknown;
  delegate(tasks: string[], context: ToolContext): Promise<unknown>;
}): ToolDefinition[] {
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
      template: z.literal("summarizer"),
      tasks: z.array(z.string().min(1).max(4000)).min(1).max(4),
    })
    .strict();
  function define<S extends z.ZodType>(
    name: string,
    description: string,
    schema: S,
    handler: (input: z.infer<S>, context: ToolContext) => Promise<unknown>,
  ): ToolDefinition {
    const { $schema: _dialect, ...inputSchema } = z.toJSONSchema(schema);
    return {
      contract: {
        name,
        description,
        requiredRole: "member",
        risk: "read",
        sideEffects: false,
        idempotent: true,
        scope: "conversation",
        timeoutMs: 30_000,
      },
      inputSchema,
      parseInput: (input) => schema.parse(input),
      handler: (input, context) => handler(schema.parse(input), context),
    };
  }
  return [
    define(
      "conversation_read",
      "读取当前连接器会话的近期原始消息，用于连续对话和指代查询。不能查询其他会话。",
      readSchema,
      async (input) => handlers.read(input.limit),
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
    define(
      "agent_delegate",
      "并行派发 1 至 4 个独立总结任务到固定 summarizer 模板。只提供每个任务需要的资料，子 Agent 无工具、无进一步派发权限。",
      delegateSchema,
      (input, context) => handlers.delegate(input.tasks, context),
    ),
  ];
}
