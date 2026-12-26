import { restoreGuides } from "./skill-reuse.js";
import { messageOutputFormat } from "./context.js";
import type { LiveRun, WorkerControl } from "./live-run.js";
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
import { delegationTemplates, guardAgent, type AgentDefinition } from "@agent-platform/domains";

import { restoreBenchmarkLinks, TaskEvidence } from "./task-evidence.js";

import type {
  ArchivedMessage,
  ExecutionNode,
  PlatformStore,
  SubagentSession,
} from "@agent-platform/store";

import { MemoryService } from "./memory-service.js";
import {
  AgentRunner,
  type ExecutionEnvironment,
  type ExecutionLedger,
  type TraceSink,
} from "./runner.js";
import { createToolInvoker } from "./tool-invocation.js";
import { lookupHandlers } from "./lookup-handlers.js";
import { z } from "zod";

const guardVerdict = z.strictObject({ allow: z.boolean() });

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
  control?: WorkerControl;
  guardEnabled: boolean;
  catalogFor(id: string): readonly ToolCatalogEntry[];
  configure(definition: AgentDefinition): AgentDefinition;

  toolUseLimits?: ReadonlyMap<string, number> | undefined;
  sessions?: Map<string, SubagentSession>;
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
  const allowedWrites = new Set(policy.allowWriteTools ?? []);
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
    if (!allowedWrites.has(name) && (risk !== "read" || sideEffects)) return false;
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
  const readCache = parent?.readCache ?? new Map<string, Promise<unknown>>();
  const refTable = parent?.refTable ?? new PayloadRefTable();
  const lazyRuntime = new LazyToolRuntime(catalog);
  const lazyToolNames = new Set(
    catalog.filter(isLazyToolEntry).map((entry) => entry.contract.name),
  );

  const sessions = options.sessions ?? new Map<string, SubagentSession>();
  const benchmarkSources = new Set<string>();
  if (!parent && Date.now() - lastArtifactPruneAt > 60 * 60 * 1000) {
    lastArtifactPruneAt = Date.now();
    ToolArtifactStore.pruneExpired(artifacts.baseDir);
  }
  const ledger: ExecutionLedger = parent?.ledger ?? {
    modelCalls: 0,
    toolCalls: 0,
    outputTokens: 0,
    maxModelCalls: 80,
    maxToolCalls: 160,
    maxOutputTokens: Math.max(agent.budget.maxOutputTokens * 12, 120_000),
  };
  const usageMeta = {
    conversationKey: archived.conversationKey,
    connectorId: archived.connectorId,
    platform: archived.message.conversation.platform,
    source: "runtime",
  };
  // Keep compact refs on the live handoff, but never persist run-local refs as reusable facts.
  const save = (node: ExecutionNode) =>
    store.executions.save(
      node.kind === "agent" && node.agentId === "research.agent" && typeof node.output === "string"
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
    benchmarkSources,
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
    delegate: (...args) => dispatch(...args),
    resume: (id, task, ctx, budget) =>
      withSession(id, async (session) => dispatch(session.template, [task], ctx, budget, session)),
    status: () => live?.preview ?? [],
    compact: (id) => {
      const worker = live?.worker(id);
      return worker && !worker.stopped
        ? worker.context.requestCompact()
        : { status: "unavailable" };
    },
    send: async (text, choices) =>
      live && (!choices || context.allowedTools.includes("agent_delegate"))
        ? live.send(
            refTable.expandText(text),
            choices?.map((s) => refTable.expandText(s)),
          )
        : { sent: false },
    stop: (id, mode) => live?.worker(id)?.stop(mode) ?? { status: "unavailable" },
    destroy: async (id) =>
      live?.worker(id)?.stop("destroy") ??
      withSession(id, async () => {
        if (!store.subagents.close(id, archived.conversationKey, actorId))
          return { status: "unavailable" };
        sessions.delete(id);
        trace("subagent.destroy", id);
        return { status: "destroyed", sessionId: id };
      }),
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
      // lazy `tool_discover` / `tool_call` / `tool_exec` to shrink schema tokens and preserve KV Cache.
      return registry.definitions(context).filter((def) => !lazyToolNames.has(def.name));
    },
    invoke: async (call, parentId, callSignal) => {
      const outcome = await invokeSingle(call.name, call.args, parentId, callSignal, {
        callId: call.id,
        skipOffload: call.name === "tool_call",
      });
      return outcome.modelPayload;
    },
    // Keep `$rN` compact across subagent -> parent handoff so both output and input tokens stay lean;
    // root agent deterministically expands every `$rN` before final output & streaming delivery.
    answerGuidance: () => [guideTail, options.evidence?.guidance()].filter(Boolean).join("\n"),
    ...(!parent
      ? {
          answerGuidance: () =>
            !loadedSkillKeys.has("model-benchmark")
              ? guideTail
              : messageOutputFormat(archived) === "markdown"
                ? "横评仅引用本轮成功读取的原页与对应表格行，搜索摘要和子任务转述不可充当原页，取不到明确说缺口。先回答专项能否判定。所有核心成绩合并为一张表，表前后空行，缺项标未核实。不同推理档位只并列，综合分不能判专项。\n| 基准及版本（单位） | 型号甲 | 型号乙 | 配置与可比性 | 来源 |\n| --- | --- | --- | --- | --- |"
                : "纯文本横评每项一行，按同一型号顺序列值、档位和来源。异档仅并列，综合分不能判专项。",
          validateOutput: (output: string) =>
            restoreBenchmarkLinks(refTable.expandText(output), benchmarkSources),
        }
      : {}),
  };
  return execution;
}
