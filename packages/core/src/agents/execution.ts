import { hasRole, type Role } from "@agent-platform/protocol";
import type { ModelTool } from "@agent-platform/models";
import { restoreGuides } from "./skill-reuse.js";
import type { LiveRun, WorkerControl } from "./live-run.js";
import { SubagentControlAction, SubagentResultStatus, WorkerMode } from "./supervisor-enums.js";
import type { SubagentSupervisor } from "./subagent-supervisor.js";
import { createDispatcher } from "./dispatch.js";
import {
  isLazyToolEntry,
  LazyToolRuntime,
  PayloadRefTable,
  ToolArtifactStore,
  ToolPolicyError,
  ToolRegistry,
  ToolReply,
  type BuiltinToolHandlers,
  type ToolCatalogEntry,
  type ToolContext,
} from "@agent-platform/tools";
import {
  delegationTemplates,
  guardAgent,
  subagentPolicy,
  type AgentDefinition,
} from "@agent-platform/domains";

import { TaskEvidence } from "./task-evidence.js";

import type {
  ArchivedMessage,
  ExecutionNode,
  PlatformStore,
  SubagentSession,
} from "@agent-platform/store";

import { MemoryService } from "./memory-service.js";
import { createExecutionLedger, type ExecutionLedger } from "./execution-guardrails.js";
import { AgentRunner, type ExecutionEnvironment, type TraceSink } from "./runner.js";
import { createToolInvoker } from "./tool-invocation.js";
import { lookupHandlers } from "./lookup-handlers.js";
import { z } from "zod";

const guardVerdict = z.strictObject({ allow: z.boolean() });

/** Returns the exact eager `ModelTool` definitions visible to an agent for a given role. */
export function eagerModelTools(
  catalog: readonly ToolCatalogEntry[],
  allowedTools: readonly string[],
  role: Role,
): ModelTool[] {
  const allowed = new Set(allowedTools);
  return catalog
    .filter(
      (entry) =>
        !isLazyToolEntry(entry) &&
        allowed.has(entry.contract.name) &&
        hasRole(role, entry.contract.requiredRole),
    )
    .map(({ contract, inputSchema }) => ({
      name: contract.name,
      description: contract.description,
      inputSchema: inputSchema ?? { type: "object", additionalProperties: false },
    }));
}

export interface ExecutionScope {
  store: PlatformStore;
  archived: ArchivedMessage;
  actorId: string;
  runId: string;
  agent: AgentDefinition;
  options: ExecutionOptions;
  artifacts: ToolArtifactStore;
  refTable: PayloadRefTable;
  readCache: Map<string, Promise<unknown>>;
  ledger: ExecutionLedger;
  context: ToolContext;
  trace: TraceSink;
}
export interface ExecutionOptions {
  sandboxPaths?: readonly string[];
  attachmentOnly?: boolean;
  live?: LiveRun | undefined;
  supervisor?: SubagentSupervisor | undefined;
  control?: WorkerControl;
  guardEnabled: boolean;
  catalogFor(id: string): readonly ToolCatalogEntry[];
  configure(definition: AgentDefinition): AgentDefinition;

  toolUseLimits?: ReadonlyMap<string, number> | undefined;
  sessions?: Map<string, SubagentSession>;
  readCache?: Map<string, Promise<unknown>> | undefined;
  mainGuides?: { keys: Set<string>; tail: string | undefined };
  workerSkills?: Set<string>;
  onGuideRead?: (names: string[]) => void;
  resumeSkills?: string[];
  checkpoints?: string[];
  evidence?: TaskEvidence;
}

let lastArtifactPruneAt = 0;

export function subagentToolCatalog(
  definition: AgentDefinition,
  policy: ReturnType<typeof delegationTemplates>[number]["policy"],
  catalog: readonly ToolCatalogEntry[],
): ToolCatalogEntry[] {
  const allowedWriteCategories = new Set<string>(policy.allowWriteCategories ?? []);
  return catalog.filter((entry) => {
    const { category, name, risk, sideEffects } = entry.contract;
    if (category === "platform") return false;
    if (category === "builtin" && !definition.allowedTools.includes(name)) return false;
    if (
      entry.assigned &&
      policy.allowedToolCategories &&
      category &&
      category !== "builtin" &&
      !policy.allowedToolCategories.includes(category as "research" | "sandbox" | "external")
    )
      return false;
    const isMutating = risk !== "read" || sideEffects;
    if (isMutating && (!category || !allowedWriteCategories.has(category))) return false;
    return definition.allowedTools.includes(name) || Boolean(entry.assigned);
  });
}

export function createExecution(
  store: PlatformStore,
  runner: AgentRunner,
  archived: ArchivedMessage,
  runId: string,
  actorId: string,
  signal: AbortSignal,
  trace: TraceSink,
  agent: AgentDefinition,
  catalog: readonly ToolCatalogEntry[],
  options: ExecutionOptions,
  parent?: {
    ledger: ExecutionLedger;
    id: string | null;
    artifacts?: ToolArtifactStore;
    readCache?: Map<string, Promise<unknown>>;
    refTable?: PayloadRefTable;
  },
): ExecutionEnvironment {
  const artifacts = parent?.artifacts ?? new ToolArtifactStore(runId);
  const readCache = parent?.readCache ?? options.readCache ?? new Map<string, Promise<unknown>>();
  const refTable = parent?.refTable ?? new PayloadRefTable();
  const lazyRuntime = new LazyToolRuntime(catalog);
  const lazyToolNames = new Set(
    catalog.filter(isLazyToolEntry).map((entry) => entry.contract.name),
  );

  const sessions = options.sessions ?? new Map<string, SubagentSession>();
  if (!parent && Date.now() - lastArtifactPruneAt > 60 * 60 * 1000) {
    lastArtifactPruneAt = Date.now();
    ToolArtifactStore.pruneExpired(artifacts.baseDir);
  }
  const ledger: ExecutionLedger = parent?.ledger ?? createExecutionLedger();
  const usageMeta = {
    conversationKey: archived.conversationKey,
    connectorId: archived.connectorId,
    platform: archived.message.conversation.platform,
    source: "runtime",
  };
  // Keep compact refs on the live handoff, but never persist run-local refs as reusable facts.
  const save = (node: ExecutionNode) =>
    store.executions.save(
      node.kind === "agent" &&
        node.agentId &&
        subagentPolicy(node.agentId)?.archiveAssignedResults &&
        typeof node.output === "string"
        ? { ...node, output: refTable.expandText(node.output) }
        : node,
    );
  let execution: ExecutionEnvironment;
  const context: ToolContext = {
    actorId,
    get role() {
      return store.settings.roleFor(actorId);
    },
    conversationId: archived.conversationKey,
    runId,
    allowedTools: agent.allowedTools,
    signal,
  };
  const registry = new ToolRegistry(
    (entry) => store.settings.audit("tool.call", entry),
    async (contract, params, toolContext) => {
      // `tool_call` is a pure dispatcher whose inner `invokeSingle` invokes `registry.call`
      // (and therefore this guard) with the real target contract, schema, and validated args.
      if (contract.name === "tool_call") return true;
      const { validateOutput: _, answerGuidance: _guide, ...guardExecution } = execution;
      const result = await runner.run(
        options.configure(guardAgent),
        {
          input: JSON.stringify({ contract, params, actorId, role: toolContext.role }),
          context: "",
          signal: toolContext.signal,
          execution: {
            ...guardExecution,
            parentId: toolContext.traceParentId ?? null,
            depth: execution.depth + 1,
            tools: [],
          },
        },
        trace,
      );
      try {
        return guardVerdict.parse(JSON.parse(result.output)).allow;
      } catch (error) {
        throw new ToolPolicyError("Guard invalid response: 守卫未返回有效的审核结果", {
          cause: error,
        });
      }
    },
    options.guardEnabled,
  );

  const scope: ExecutionScope = {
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
  };
  const invokeSingle = createToolInvoker({ ...scope, registry, catalog, save });
  const memoryService = new MemoryService(store);
  const mainGuides = parent ? undefined : options.mainGuides;
  const loadedSkillKeys = mainGuides?.keys ?? options.workerSkills ?? new Set<string>();
  const guideTail = mainGuides
    ? mainGuides.tail
    : restoreGuides(
        agent.id,
        loadedSkillKeys,
        [...sessions.values()].filter((s) => s.role === context.role),
        options.resumeSkills,
      );
  const dispatch = createDispatcher({
    ...scope,
    runner,
    sessions,
    loadedSkillKeys,
    memoryService,
    nested: !!parent,
    createExecution,
    subagentToolCatalog,
  });
  const live = parent ? undefined : options.live;
  const handlers: BuiltinToolHandlers = {
    ...lookupHandlers(scope, memoryService, lazyRuntime, loadedSkillKeys),
    discoverTools: (input, toolContext) =>
      lazyRuntime.discover(input, toolContext.role, context.allowedTools),
    callLazyTool: async (input, toolContext) => {
      const resolved = lazyRuntime.resolveName(input.tool, toolContext.role, context.allowedTools);
      if (!resolved) {
        const suggestions = lazyRuntime.suggestNames(
          input.tool,
          toolContext.role,
          context.allowedTools,
        );
        return {
          status: "unavailable",
          error: suggestions.length
            ? `工具 ${input.tool} 不存在或未授权；最接近的可用工具：${suggestions.join(", ")}`
            : `工具 ${input.tool} 不存在或未对当前 Agent / 角色授权，请先调用 tool_discover 查看可用工具。`,
        };
      }
      const outcome = await invokeSingle(
        resolved,
        input.args ?? {},
        toolContext.traceParentId ?? parent?.id ?? "",
        toolContext.signal,
        { skipOffload: false },
      );
      return outcome.modelPayload;
    },
    execToolScript: async (input, toolContext) =>
      lazyRuntime.execScript(
        input,
        toolContext.role,
        context.allowedTools,
        toolContext.signal,
        async (resolvedName, args, scriptSignal) => {
          const outcome = await invokeSingle(
            resolvedName,
            args,
            toolContext.traceParentId ?? parent?.id ?? "",
            scriptSignal,
            { skipOffload: true, countLedger: true },
          );
          if (outcome.rawCleanResult instanceof ToolReply) {
            return {
              rawCleanResult: {
                mode: outcome.rawCleanResult.mode,
                text: outcome.rawCleanResult.text,
              },
            };
          }
          return {
            rawCleanResult: outcome.rawCleanResult,
            archivedRecordId: outcome.archivedRecordId,
          };
        },
      ),
    subagentSpawn: async (input, toolContext) => {
      const tasks = input.tasks?.length ? input.tasks : input.task ? [input.task] : [];
      if (!tasks.length)
        return { status: SubagentResultStatus.Invalid, gap: "必须提供 task 或 tasks" };
      const mode = input.mode ?? WorkerMode.Sync;
      const useSupervisor =
        mode === WorkerMode.Async ||
        mode === WorkerMode.VerifySilent ||
        Boolean(input.dependsOn?.length) ||
        Boolean(input.pipeline);
      if (useSupervisor) {
        if (!options.supervisor) {
          return {
            status: SubagentResultStatus.Unavailable,
            gap: "当前运行未启用会话级 SubagentSupervisor",
          };
        }
        return options.supervisor.spawnAsync(
          {
            tier: input.tier,
            mode: mode === WorkerMode.Sync ? WorkerMode.Async : mode,
            tasks,
            toolGroups: input.toolGroups,
            skills: input.skills,
            handoffFrom: input.handoffFrom,
            dependsOn: input.dependsOn,
            pipeline: input.pipeline,
            initialReply: input.initialReply,
            progress: input.progress,
            budget: input.budget,
          },
          {
            archived,
            runId,
            actorId,
            role: context.role,
            parentAgent: agent,
            toolContext,
            sandboxPaths: options.sandboxPaths,
            sessions,
            trace,
          },
        );
      }
      return dispatch(input.tier, tasks, toolContext, {
        toolGroups: input.toolGroups,
        skills: input.skills,
        handoffFrom: input.handoffFrom,
        progress: input.progress,
        budget: input.budget,
      });
    },
    subagentControl: async (input, toolContext) => {
      if (options.supervisor) {
        const res = options.supervisor.control(input, {
          archived,
          actorId,
          role: context.role,
          parentAgent: agent,
          runId,
          sandboxPaths: options.sandboxPaths,
        });
        const notFound =
          res &&
          typeof res === "object" &&
          "status" in res &&
          res.status === SubagentResultStatus.NotFound;
        if (!notFound) return res;
      }
      if (input.action === SubagentControlAction.List)
        return { status: SubagentResultStatus.Ok, workers: live?.preview ?? [] };
      const worker = input.workerId ? live?.worker(input.workerId) : undefined;
      if (worker) {
        if (input.action === SubagentControlAction.Inspect)
          return { status: SubagentResultStatus.Ok, worker: worker.preview() };
        if (input.action === SubagentControlAction.Steer) {
          if (!input.message?.trim())
            return { status: SubagentResultStatus.Invalid, gap: "steer 必须提供 message" };
          worker.append(input.message.trim(), "interrupt");
          return { status: SubagentResultStatus.Steered, workerId: worker.id };
        }
        if (
          input.action === SubagentControlAction.Pause ||
          input.action === SubagentControlAction.Finalize
        ) {
          return worker.stop(input.action);
        }
        if (input.action === SubagentControlAction.Cancel) return worker.stop("destroy");
      }
      if (input.workerId && sessions.has(input.workerId)) {
        const sessionId = input.workerId;
        if (input.action === SubagentControlAction.Resume) {
          const task = input.message?.trim();
          if (!task)
            return {
              status: SubagentResultStatus.Invalid,
              gap: "resume 必须提供 message 说明续接目标",
            };
          return withSession(sessionId, async (session) =>
            dispatch(
              session.template,
              [task],
              toolContext,
              input.budget ? { budget: input.budget } : undefined,
              session,
            ),
          );
        }
        if (input.action === SubagentControlAction.Cancel) {
          return withSession(sessionId, async () => {
            if (!store.subagents.close(sessionId, archived.conversationKey, actorId))
              return { status: SubagentResultStatus.Unavailable };
            sessions.delete(sessionId);
            trace("subagent.destroy", sessionId);
            return { status: SubagentResultStatus.Cancelled, sessionId };
          });
        }
      }
      return { status: SubagentResultStatus.NotFound, gap: "当前无匹配的运行中或可续接子任务" };
    },
    send: async (text, choices) =>
      live && (!choices || context.allowedTools.includes("subagent_spawn"))
        ? live.send(
            refTable.expandText(text),
            choices?.map((s) => refTable.expandText(s)),
          )
        : { sent: false },
  };
  async function withSession(id: string, work: (session: SubagentSession) => Promise<unknown>) {
    const session = sessions.get(id);
    if (parent || !session || session.role !== context.role)
      return { status: "unavailable", gap: "本轮无此可续接任务" };
    return store.subagents.withSession(session, archived.conversationKey, actorId, () =>
      work(session),
    );
  }
  for (const entry of catalog) registry.register(entry.bind(handlers));
  execution = {
    runId,
    parentId: parent?.id ?? null,
    depth: parent ? 1 : 0,
    ledger,
    usageMeta,
    save,
    get tools() {
      // Only expose eager core builtin tools to the model; MCP & platform tools stay behind
      // lazy `tool_discover` / `tool_call` / `tool_exec`.
      return registry.definitions(context).filter((def) => !lazyToolNames.has(def.name));
    },
    invoke: async (call, parentId, callSignal) => {
      const outcome = await invokeSingle(call.name, call.args, parentId, callSignal, {
        callId: call.id,
        skipOffload: call.name === "tool_call",
      });
      return outcome.modelPayload;
    },
    isReadOnlyCall: (call) => {
      if (call.name === "tool_exec" || call.name === "subagent_spawn") return false;
      if (call.name === "subagent_control") {
        const action =
          call.args && typeof call.args === "object"
            ? (call.args as Record<string, unknown>).action
            : undefined;
        return action === "list" || action === "inspect";
      }
      if (
        call.name === "tool_call" &&
        call.args &&
        typeof call.args === "object" &&
        !Array.isArray(call.args) &&
        typeof (call.args as Record<string, unknown>).tool === "string"
      ) {
        const target = lazyRuntime.resolveName(
          (call.args as Record<string, unknown>).tool as string,
          context.role,
          context.allowedTools,
        );
        if (!target) return true;
        const entry = catalog.find((item) => item.contract.name === target);
        return Boolean(entry && entry.contract.risk === "read" && !entry.contract.sideEffects);
      }
      const entry = catalog.find((item) => item.contract.name === call.name);
      return Boolean(!entry || (entry.contract.risk === "read" && !entry.contract.sideEffects));
    },
    // Keep `$rN` compact across subagent -> parent handoff so both output and input tokens stay lean;
    // root agent deterministically expands every `$rN` before final output & streaming delivery.
    answerGuidance: () => [guideTail, options.evidence?.guidance()].filter(Boolean).join("\n"),
    ...(!parent
      ? {
          answerGuidance: () => guideTail,
          validateOutput: (output: string) => refTable.expandText(output),
        }
      : {}),
  };
  return execution;
}
