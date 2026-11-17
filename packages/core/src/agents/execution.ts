import {
  ToolPolicyError,
  ToolRegistry,
  type BuiltinToolHandlers,
  type ToolCatalogEntry,
  type ToolContext,
} from "@agent-platform/tools";
import { delegationTemplates, guardAgent, type AgentDefinition } from "@agent-platform/domains";
import { messageText, now, type Role } from "@agent-platform/protocol";
import type { ArchivedMessage, ExecutionNode, PlatformStore } from "@agent-platform/store";
import {
  AgentRunner,
  ExecutionBudgetError,
  type ExecutionEnvironment,
  type ExecutionLedger,
  type TraceSink,
} from "./runner.js";

export function createExecution(
  store: PlatformStore,
  runner: AgentRunner,
  archived: ArchivedMessage,
  runId: string,
  actorId: string,
  role: Role,
  signal: AbortSignal,
  trace: TraceSink,
  agent: AgentDefinition,
  catalog: readonly ToolCatalogEntry[],
): ExecutionEnvironment {
  const ledger: ExecutionLedger = {
    modelCalls: 0,
    toolCalls: 0,
    outputTokens: 0,
    maxModelCalls: 16,
    maxToolCalls: 12,
    maxOutputTokens: agent.budget.maxOutputTokens * 4,
  };
  const save = (node: ExecutionNode) => store.executions.save(node);
  let execution: ExecutionEnvironment;
  const context: ToolContext = {
    actorId,
    role,
    conversationId: archived.conversationKey,
    runId,
    allowedTools: agent.allowedTools,
    signal,
  };
  const registry = new ToolRegistry(
    (entry) => store.settings.audit("tool.call", entry),
    async (contract, params, toolContext) => {
      const result = await runner.run(
        guardAgent,
        {
          input: JSON.stringify({ contract, params, actorId, role }),
          context: "",
          signal: toolContext.signal,
          execution: {
            ...execution,
            parentId: toolContext.traceParentId ?? null,
            depth: 1,
            tools: [],
          },
        },
        trace,
      );
      try {
        const resultObject = JSON.parse(result.output) as { allow?: unknown };
        return resultObject.allow === true;
      } catch {
        return false;
      }
    },
  );
  const handlers: BuiltinToolHandlers = {
    read: (limit) =>
      store.archive
        .messages(archived.conversationKey)
        .slice(-limit)
        .map((item) => ({
          messageId: item.message.messageId,
          sender: item.message.sender,
          text: messageText(item.message),
          sentAt: item.message.sentAt,
        })),
    delegate: async (name, tasks, toolContext) => {
      const template = delegationTemplates(agent.id).find((entry) => entry.template === name);
      if (!template) throw new ToolPolicyError("Subagent template not authorized");
      const child = template.agent;
      trace("subagent.dispatch", JSON.stringify({ template: name, count: tasks.length }));
      const outcomes = await Promise.allSettled(
        tasks.map((task) =>
          runner.run(
            {
              ...child,
              budget: {
                ...child.budget,
                maxOutputTokens: Math.min(
                  child.budget.maxOutputTokens,
                  agent.budget.maxOutputTokens,
                ),
              },
            },
            {
              input: task,
              context: "",
              signal: toolContext.signal,
              execution: {
                ...execution,
                parentId: toolContext.traceParentId ?? null,
                depth: 1,
                tools: [],
              },
            },
            trace,
          ),
        ),
      );
      const failure = outcomes.find((outcome) => outcome.status === "rejected");
      if (failure?.status === "rejected") throw failure.reason;
      return outcomes.map((outcome) =>
        outcome.status === "fulfilled" ? { agentId: child.id, ...outcome.value } : null,
      );
    },
  };
  for (const entry of catalog) registry.register(entry.bind(handlers));
  execution = {
    runId,
    parentId: null,
    depth: 0,
    ledger,
    save,
    tools: registry.definitions(context),
    invoke: async (call, parentId, callSignal) => {
      const node: ExecutionNode = {
        id: crypto.randomUUID(),
        runId,
        parentId,
        kind: call.name === "agent_delegate" ? "dispatch" : "tool",
        name: call.name,
        agentId: agent.id,
        state: "running",
        startedAt: now(),
        request: { callId: call.id, args: call.args, actorId, role },
      };
      const started = performance.now();
      save(node);
      trace("tool.start", call.name);
      try {
        const result = await registry.call(call.name, call.args, {
          ...context,
          signal: callSignal,
          traceParentId: node.id,
        });
        node.state = "done";
        node.output = result;
        return result;
      } catch (error) {
        node.state = "failed";
        node.error =
          error instanceof ToolPolicyError || error instanceof ExecutionBudgetError
            ? error.message
            : "工具参数不合法或执行失败";
        if (
          error instanceof ToolPolicyError ||
          error instanceof ExecutionBudgetError ||
          callSignal.aborted
        )
          throw error;
        return { error: node.error };
      } finally {
        node.endedAt = now();
        node.durationMs = Math.round(performance.now() - started);
        save(node);
        trace(
          "tool.end",
          JSON.stringify({ name: node.name, state: node.state, durationMs: node.durationMs }),
        );
      }
    },
  };
  return execution;
}
