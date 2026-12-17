import { hasRole, type Role } from "@agent-platform/protocol";
export type ToolCategory = "builtin" | "platform" | "research" | "sandbox" | "external";

export interface ToolContract {
  name: string;
  description: string;
  requiredRole: Role;
  risk: "read" | "write" | "external";
  sideEffects: boolean;
  idempotent: boolean;
  scope: "conversation" | "cross_conversation" | "global";
  timeoutMs: number;
  capability?: string;
  category?: ToolCategory;
  archiveResult?: boolean;
  /** Optional MCP server identifier (for human-readable lazy discovery & script namespaces). */
  serverId?: string;
  /** Optional remote MCP tool name (for human-readable lazy discovery & script namespaces). */
  remoteName?: string;
}
export interface ToolContext {
  actorId: string;
  role: Role;
  conversationId: string;
  runId: string;
  allowedTools: readonly string[];
  signal: AbortSignal;
  traceParentId?: string;
}
export interface ToolDefinition {
  contract: ToolContract;
  inputSchema?: Record<string, unknown>;
  // Adapters validate schemas before executing. MCP will be one adapter, not a separate model API.
  parseInput(input: unknown): unknown;
  handler(input: unknown, context: ToolContext): Promise<unknown>;
}
export interface ToolAudit {
  tool: string;
  runId: string;
  actorId: string;
  ok: boolean;
  reason?: string;
}
export class ToolRegistry {
  private readonly tools = new Map<string, ToolDefinition>();
  constructor(
    private readonly audit: (entry: ToolAudit) => void,
    private readonly guard?: (
      contract: ToolContract & { inputSchema?: Record<string, unknown> },
      input: unknown,
      context: ToolContext,
    ) => Promise<boolean>,
    private readonly guardEnabled = true,
  ) {}
  register(tool: ToolDefinition): void {
    if (this.tools.has(tool.contract.name))
      throw new Error(`Duplicate tool: ${tool.contract.name}`);
    this.tools.set(tool.contract.name, tool);
  }
  visible(context: ToolContext): ToolContract[] {
    return [...this.tools.values()]
      .map((t) => t.contract)
      .filter(
        (t) => context.allowedTools.includes(t.name) && hasRole(context.role, t.requiredRole),
      );
  }
  definitions(
    context: ToolContext,
  ): { name: string; description: string; inputSchema: Record<string, unknown> }[] {
    return this.visible(context).map((contract) => ({
      name: contract.name,
      description: contract.description,
      inputSchema: this.tools.get(contract.name)?.inputSchema ?? {
        type: "object",
        additionalProperties: false,
      },
    }));
  }
  async call(name: string, input: unknown, context: ToolContext): Promise<unknown> {
    try {
      context.signal.throwIfAborted();
      const tool = this.tools.get(name);
      if (!tool || !this.visible(context).some((t) => t.name === name))
        throw new ToolPolicyError("Tool not authorized", undefined, "not_authorized");
      let parsed: unknown;
      try {
        parsed = tool.parseInput(input);
      } catch (parseError) {
        const schemaProps =
          tool.inputSchema && typeof tool.inputSchema.properties === "object"
            ? (tool.inputSchema.properties as Record<string, unknown>)
            : null;
        if (schemaProps && parseError instanceof Error) {
          const required = new Set(
            Array.isArray(tool.inputSchema?.required)
              ? (tool.inputSchema!.required as string[])
              : [],
          );
          const sig = Object.keys(schemaProps)
            .map((key) => (required.has(key) ? key : `${key}?`))
            .join(", ");
          throw new Error(`${parseError.message}（期望参数：${name}(${sig})）`, {
            cause: parseError,
          });
        }
        throw parseError;
      }
      // Until concrete scope/confirmation implementations exist, fail closed.
      if (tool.contract.scope !== "conversation" && context.role === "member")
        throw new ToolPolicyError("Cross-conversation scope denied", undefined, "scope");
      if (tool.contract.risk === "external")
        throw new ToolPolicyError(
          "Human confirmation required; not implemented in MVP",
          undefined,
          "confirmation",
        );
      if (
        context.role === "member" &&
        !this.guardEnabled &&
        (tool.contract.risk !== "read" || tool.contract.sideEffects)
      ) {
        throw new ToolPolicyError(
          "Guard unavailable: 模型审核关闭，成员不能调用有副作用的工具",
          undefined,
          "guard",
        );
      }
      if (context.role === "member" && this.guardEnabled) {
        if (!this.guard)
          throw new ToolPolicyError("Guard unavailable: 守卫未配置", undefined, "guard");
        let allowed: boolean;
        try {
          allowed = await this.guard(
            {
              ...tool.contract,
              ...(tool.inputSchema ? { inputSchema: tool.inputSchema } : {}),
            },
            parsed,
            context,
          );
        } catch (error) {
          context.signal.throwIfAborted();
          if (error instanceof ToolPolicyError) throw error;
          throw new ToolPolicyError("Guard unavailable: 守卫调用未完成", { cause: error }, "guard");
        }
        context.signal.throwIfAborted();
        if (allowed !== true)
          throw new ToolPolicyError(`Guard rejected: 守卫拒绝了工具 ${name}`, undefined, "guard");
      }
      const signal = AbortSignal.any([
        context.signal,
        AbortSignal.timeout(tool.contract.timeoutMs),
      ]);
      const result = await tool.handler(parsed, { ...context, signal });
      this.audit({ tool: name, runId: context.runId, actorId: context.actorId, ok: true });
      return result;
    } catch (error) {
      this.audit({
        tool: name,
        runId: context.runId,
        actorId: context.actorId,
        ok: false,
        reason: String(error),
      });
      throw error;
    }
  }
}
export type ToolPolicyCode = "not_authorized" | "scope" | "confirmation" | "guard" | "policy";

export class ToolPolicyError extends Error {
  readonly code: ToolPolicyCode;
  constructor(message: string, options?: ErrorOptions, code: ToolPolicyCode = "policy") {
    super(message, options);
    this.code = code;
  }
}

// Only in-process tools can end a turn directly. Confirmation text must never be rewritten.
export class ToolReply {
  constructor(
    readonly mode: "confirmation" | "brief",
    readonly text: string,
    readonly preserve?: string,
  ) {}
}
