import { hasRole, now } from "@agent-platform/protocol";
import type { ExecutionNode } from "@agent-platform/store";
import {
  ConversationConcurrencyLimiter,
  ToolPolicyError,
  ToolReply,
  type ToolRegistry,
  type ToolCatalogEntry,
} from "@agent-platform/tools";
import { ExecutionBudgetError } from "./runner.js";
import type { ExecutionScope } from "./execution.js";
import {
  invalidatesWorkspaceCache,
  processToolResult,
  readCacheKey,
  sanitizeToolError,
} from "./tool-pipeline.js";

const conversationToolLimiter = new ConversationConcurrencyLimiter(10);
const NESTED_ORCHESTRATION_TOOLS = new Set([
  "tool_exec",
  "tool_call",
  "subagent_spawn",
  "subagent_control",
  "agent_delegate",
  "agent_resume",
  "ask_question",
]);

/** One execution path for model calls, lazy MCP calls and nested script operations. */
export function createToolInvoker({
  store,
  archived,
  actorId,
  runId,
  agent,
  options,
  artifacts,
  refTable,
  readCache,
  ledger,
  context,
  trace,
  registry,
  catalog,
  save,
}: ExecutionScope & {
  registry: ToolRegistry;
  catalog: readonly ToolCatalogEntry[];
  save: (node: ExecutionNode) => void;
}) {
  const remainingToolLimits = new Map(options.toolUseLimits);
  const invokeSingle = async (
    toolName: string,
    rawArgs: unknown,
    parentId: string,
    callSignal: AbortSignal,
    opts?: {
      callId?: string | undefined;
      skipOffload?: boolean | undefined;
      countLedger?: boolean | undefined;
    },
  ): Promise<{
    modelPayload: unknown;
    rawCleanResult: unknown;
    archivedRecordId?: string | undefined;
  }> => {
    const args = refTable.expandValue(rawArgs);
    const isDispatch =
      toolName === "subagent_spawn" || toolName === "agent_delegate" || toolName === "agent_resume";
    const budgetKey = isDispatch ? "agent_delegate" : toolName;
    const limit = remainingToolLimits.get(budgetKey);
    if (limit !== undefined) {
      if (limit <= 0) {
        return {
          modelPayload: {
            status: "budget_reached",
            error: `工具 ${toolName} 已达本轮调用上限，请基于已有结果收敛或改用其他工具。`,
          },
          rawCleanResult: {
            status: "budget_reached",
            error: `工具 ${toolName} 已达本轮调用上限`,
          },
        };
      }
      remainingToolLimits.set(budgetKey, limit - 1);
    }
    if (opts?.countLedger && ++ledger.toolCalls > ledger.maxToolCalls) {
      throw new ExecutionBudgetError("Run tool-call budget exceeded");
    }
    const role = context.role;
    const node: ExecutionNode = {
      id: crypto.randomUUID(),
      runId,
      parentId,
      kind: isDispatch ? "dispatch" : "tool",
      name: toolName,
      agentId: agent.id,
      state: "running",
      startedAt: now(),
      request: { callId: opts?.callId ?? crypto.randomUUID(), args, actorId, role },
    };
    const started = performance.now();
    save(node);
    if (options.control) {
      options.control.lastTool = toolName;
      options.control.tools++;
    }
    trace("tool.start", toolName);
    try {
      const toolContract = catalog.find((entry) => entry.contract.name === toolName)?.contract;
      const cacheKey = readCacheKey(toolName, args, toolContract);
      let result: unknown;
      if (cacheKey && readCache.has(cacheKey)) {
        trace("tool.cache_hit", `${toolName} 命中同 Run 只读缓存，跳过重复执行`);
        result = await readCache.get(cacheKey)!;
      } else {
        const execCall = () =>
          registry.call(toolName, args, {
            ...context,
            role,
            signal: callSignal,
            traceParentId: node.id,
          });
        const shouldLimit =
          !NESTED_ORCHESTRATION_TOOLS.has(toolName) &&
          toolContract !== undefined &&
          toolContract.category !== "builtin";
        const promise = shouldLimit
          ? conversationToolLimiter.run(archived.conversationKey, execCall, callSignal)
          : execCall();
        if (cacheKey) {
          readCache.set(cacheKey, promise);
          promise.catch(() => {
            if (readCache.get(cacheKey) === promise) readCache.delete(cacheKey);
          });
        }
        result = await promise;
        if (invalidatesWorkspaceCache(toolName, args, toolContract)) {
          for (const key of readCache.keys()) {
            if (key.startsWith("sandbox_")) readCache.delete(key);
          }
        }
      }
      node.state = "done";
      const processed = processToolResult({
        store,
        artifacts,
        catalog,
        agentId: agent.id,
        agentAllowedTools: agent.allowedTools,
        conversationKey: archived.conversationKey,
        runId,
        toolName,
        args,
        rawResult: result,
        skipOffload: opts?.skipOffload,
        refTable,
        trace,
      });
      node.output = processed.nodeOutput;
      if (options.control && processed.archivedRecordId) {
        options.control.record(processed.archivedRecordId);
      }
      options.evidence?.observe(
        toolName,
        args,
        processed.rawCleanResult,
        processed.archivedRecordId,
        !opts?.skipOffload,
      );
      if (
        !isDispatch &&
        !(processed.modelPayload instanceof ToolReply) &&
        processed.modelPayload !== processed.nodeOutput
      ) {
        if (
          processed.modelPayload &&
          typeof processed.modelPayload === "object" &&
          !Array.isArray(processed.modelPayload) &&
          "__modelAttachments" in processed.modelPayload
        ) {
          const { __modelAttachments: _, ...rest } = processed.modelPayload as Record<
            string,
            unknown
          >;
          node.modelOutput = rest;
        } else {
          node.modelOutput = processed.modelPayload;
        }
      }
      return {
        modelPayload: processed.modelPayload,
        rawCleanResult: processed.rawCleanResult,
        archivedRecordId: processed.archivedRecordId,
      };
    } catch (error) {
      node.state = "failed";
      options.evidence?.failed(toolName);
      node.error = sanitizeToolError(error);
      if (error instanceof ToolPolicyError && error.code === "not_authorized") {
        const contract = catalog.find((entry) => entry.contract.name === toolName)?.contract;
        if (
          contract?.category === "sandbox" &&
          context.allowedTools.includes(toolName) &&
          !hasRole(role, contract.requiredRole)
        ) {
          node.error = `权限不足：工具 ${toolName} 需要平台角色 ${contract.requiredRole}，本次发起人的平台角色为 ${role}。`;
          const denied = { status: "permission_denied", error: node.error };
          return { modelPayload: denied, rawCleanResult: denied };
        }
        const unavailable = {
          status: "unavailable",
          error: `工具 ${toolName} 当前不可用或未对当前 Agent / 角色授权，已跳过。请改用已开放的工具、派发对应子 Agent，或如实说明无法执行。`,
        };
        return { modelPayload: unavailable, rawCleanResult: unavailable };
      }
      if (
        error instanceof ToolPolicyError ||
        error instanceof ExecutionBudgetError ||
        callSignal.aborted
      )
        throw error;
      const errObj = { error: node.error };
      return { modelPayload: errObj, rawCleanResult: errObj };
    } finally {
      node.endedAt = now();
      node.durationMs = Math.round(performance.now() - started);
      save(node);
      trace(
        "tool.end",
        JSON.stringify({ name: node.name, state: node.state, durationMs: node.durationMs }),
      );
    }
  };

  return invokeSingle;
}
