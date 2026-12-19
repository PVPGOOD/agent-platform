import {
  isLazyToolEntry,
  LazyToolRuntime,
  PayloadRefTable,
  ToolArtifactStore,
  ToolPolicyError,
  ToolRegistry,
  ToolReply,
  webEvidence,
  type BuiltinToolHandlers,
  type ToolCatalogEntry,
  type ToolContext,
} from "@agent-platform/tools";
import {
  delegationTemplates,
  formatSkillsIndexForAgent,
  formatSystemSkillsForAgent,
  guardAgent,
  readSkills,
  type AgentDefinition,
} from "@agent-platform/domains";
import { hasRole, messageText, now } from "@agent-platform/protocol";
import type { ModelMessage } from "@agent-platform/models";
import type {
  ArchivedMessage,
  ExecutionNode,
  PlatformStore,
  RunRecord,
} from "@agent-platform/store";
import { formatLocalTime, messageSource } from "./context.js";
import { MemoryService } from "./memory-service.js";
import {
  AgentRunner,
  ExecutionBudgetError,
  type ExecutionEnvironment,
  type ExecutionLedger,
  type TraceSink,
} from "./runner.js";
import {
  clampSubagentOutput,
  invalidatesWorkspaceCache,
  processToolResult,
  readCacheKey,
  sanitizeToolError,
} from "./tool-pipeline.js";
import { z } from "zod";

const guardVerdict = z.strictObject({ allow: z.boolean() });

interface ExecutionOptions {
  guardEnabled: boolean;
  catalogFor(id: string): readonly ToolCatalogEntry[];
  configure(definition: AgentDefinition): AgentDefinition;
  background<T>(work: () => Promise<T>): Promise<T>;
  toolUseLimits?: ReadonlyMap<string, number> | undefined;
  researchThreads?: readonly RunRecord[];
  researchContinuation?: string;
  reuseResearchEvidence?: true;
}

let lastArtifactPruneAt = 0;

function resumeResearchHistory(store: PlatformStore, latest: RunRecord) {
  const messages: ModelMessage[] = [];
  const recordIds = new Set<string>();
  const visited = new Set<string>();
  let run: RunRecord | undefined = latest;
  while (
    run?.output &&
    run.state === "done" &&
    run.actorId === latest.actorId &&
    run.conversationKey === latest.conversationKey &&
    visited.size < 3 &&
    !visited.has(run.id)
  ) {
    visited.add(run.id);
    const completed = store.executions
      .list(run.id)
      .filter(
        ({ kind, agentId, state }) =>
          kind === "agent" && agentId === "research.agent" && state === "done",
      );
    const request = completed.at(-1)?.request as
      { input?: string; resumedFromRunId?: string } | undefined;
    if (!request?.input) break;
    messages.unshift(
      { role: "user", content: request.input.slice(0, 1200) },
      { role: "assistant", content: run.output.slice(0, 2400) },
    );
    for (const id of store.research.recordIdsForRun(run.id).slice(0, 8)) recordIds.add(id);
    run = request.resumedFromRunId ? store.runs.get(request.resumedFromRunId) : undefined;
  }
  return { messages, recordIds: [...recordIds].slice(0, 12) };
}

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
  const remainingToolLimits = new Map(options.toolUseLimits);
  const runResearchUrls = new Set<string>();
  const runResearchQueries = new Set<string>();
  const runResearchRecords: { recordId: string; tool: string; query: string; urls: string[] }[] =
    [];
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
  const save = (node: ExecutionNode) => store.executions.save(node);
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
      const { validateOutput: _, ...guardExecution } = execution;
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
    const limit = remainingToolLimits.get(toolName);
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
      remainingToolLimits.set(toolName, limit - 1);
    }
    if (opts?.countLedger && ++ledger.toolCalls > ledger.maxToolCalls) {
      throw new ExecutionBudgetError("Run tool-call budget exceeded");
    }
    const role = context.role;
    const node: ExecutionNode = {
      id: crypto.randomUUID(),
      runId,
      parentId,
      kind: toolName === "agent_delegate" ? "dispatch" : "tool",
      name: toolName,
      agentId: agent.id,
      state: "running",
      startedAt: now(),
      request: { callId: opts?.callId ?? crypto.randomUUID(), args, actorId, role },
    };
    const started = performance.now();
    save(node);
    trace("tool.start", toolName);
    try {
      const toolContract = catalog.find((entry) => entry.contract.name === toolName)?.contract;
      const cacheKey = readCacheKey(toolName, args, toolContract);
      let result: unknown;
      if (cacheKey && readCache.has(cacheKey)) {
        trace("tool.cache_hit", `${toolName} 命中同 Run 只读缓存，跳过重复执行`);
        result = await readCache.get(cacheKey)!;
      } else {
        const promise = registry.call(toolName, args, {
          ...context,
          role,
          signal: callSignal,
          traceParentId: node.id,
        });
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
      if (
        toolName !== "agent_delegate" &&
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

  const memoryService = new MemoryService(store);
  const loadedSkillKeys = new Set<string>();
  const handlers: BuiltinToolHandlers = {
    read: (input) =>
      store.archive.queryMessages(archived.conversationKey, input).map((item) => ({
        sender: item.self ? "Agent" : (item.message.sender.nickname ?? item.message.sender.userId),
        sentAt: formatLocalTime(item.message.sentAt),
        text: messageText(item.message),
      })),
    saveMemory: (input) => memoryService.saveForTool(archived, input),
    recallMemory: (input) => memoryService.recallForTool(archived, actorId, input),
    searchKnowledge: (input, toolContext) => {
      const matches = store.knowledge.search({
        ...input,
        conversationKey: archived.conversationKey,
        limit: input.limit ?? 4,
      });
      const groups = new Set(matches.flatMap(({ toolGroup }) => (toolGroup ? [toolGroup] : [])));
      const officialTools = [...groups].flatMap((group) =>
        (
          lazyRuntime.discover({ group }, toolContext.role, toolContext.allowedTools).tools ?? []
        ).map(({ group, scriptCall, params }) => ({ group, scriptCall, params })),
      );
      const availableGroups = new Set(officialTools.map(({ group }) => group));
      return {
        untrusted: true,
        ...(officialTools.length ? { officialTools } : {}),
        items: matches.map(
          ({
            title,
            summary,
            kind,
            sourceName,
            tags,
            publishedAt,
            indexedAt,
            citations,
            toolGroup,
          }) => ({
            title,
            summary: summary.slice(0, 450),
            kind,
            sourceName,
            tags,
            publishedAt,
            indexedAt,
            citations: citations.slice(0, 3),
            ...(toolGroup && availableGroups.has(toolGroup) ? { toolGroup } : {}),
          }),
        ),
      };
    },
    searchResearch: (input) => {
      const { conversationKey } = archived;
      const limit = input.limit ?? 4;
      const terms = [
        ...new Set(input.query?.trim().toLowerCase().split(/\s+/).filter(Boolean)),
      ].slice(0, 6);
      const urlFilter = input.url?.trim().toLowerCase();
      const focused = terms.length > 0 || Boolean(urlFilter);
      const records = store.research.search({
        ...input,
        conversationKey,
        limit: focused ? Math.max(10, limit) : limit,
      });
      const candidates = focused
        ? records
            .filter(({ tool }) => tool === "web_search" || tool === "web_fetch")
            .flatMap(({ recordId, tool }) =>
              webEvidence(tool, store.research.readPayload(recordId, conversationKey), terms)
                .filter(({ evidence, matches }) =>
                  urlFilter ? evidence.url.toLowerCase().includes(urlFilter) : matches > 0,
                )
                .map(({ evidence, matches }) => ({ ...evidence, recordId, tool, matches })),
            )
            .sort(
              (a, b) =>
                b.matches - a.matches ||
                Number(b.tool === "web_fetch") - Number(a.tool === "web_fetch"),
            )
        : [];
      const byUrl = new Map<string, (typeof candidates)[number]>();
      for (const candidate of candidates) {
        if (!byUrl.has(candidate.url)) byUrl.set(candidate.url, candidate);
        if (byUrl.size === 5) break;
      }
      const evidence = [...byUrl.values()].map(({ matches: _, ...excerpt }) => excerpt);
      return {
        untrusted: true,
        ...(evidence.length ? { evidence } : {}),
        records: records.slice(0, limit).map(({ recordId, tool, title, urls, summary, lines }) => ({
          recordId,
          tool,
          ...(title ? { title } : {}),
          ...(urls.length ? { urls: urls.slice(0, 3) } : {}),
          lines,
          summary: summary.replace(/\s+/g, " ").trim().slice(0, 200),
        })),
      };
    },
    readResearch: (input) =>
      store.research.read({ ...input, conversationKey: archived.conversationKey }),
    readSkills: ({ names }) => {
      const result = readSkills(names, { agentId: agent.id });
      const alreadyLoaded: string[] = [];
      const freshSkills = result.skills.filter((skill) => {
        if (loadedSkillKeys.has(skill.name)) {
          alreadyLoaded.push(skill.name);
          return false;
        }
        loadedSkillKeys.add(skill.name);
        return true;
      });
      const freshRefs = result.references.filter((ref) => {
        const key = `${ref.skill}/${ref.reference}`;
        if (loadedSkillKeys.has(key)) {
          alreadyLoaded.push(key);
          return false;
        }
        loadedSkillKeys.add(key);
        return true;
      });
      return {
        skills: freshSkills,
        references: freshRefs,
        missing: result.missing,
        ...(alreadyLoaded.length
          ? {
              alreadyLoaded,
              note: "alreadyLoaded 中的 Skill/参考文档已在本轮上下文中加载过，请直接沿用前文内容，勿重复调用 skills_read。",
            }
          : {}),
      };
    },
    grepArtifact: (input) => artifacts.grep(input),
    readArtifact: (input) => artifacts.read(input),
    discoverTools: (input, toolContext) =>
      lazyRuntime.discover(input, toolContext.role, context.allowedTools),
    callLazyTool: async (input, toolContext) => {
      const resolved = lazyRuntime.resolveName(input.tool, toolContext.role, context.allowedTools);
      if (!resolved) {
        return {
          status: "unavailable",
          error: `工具 ${input.tool} 不存在或未对当前 Agent / 角色授权，请先调用 tool_discover 查看可用工具。`,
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
    delegate: async (name, tasks, toolContext, requestedBudget, resumeResearch) => {
      const template = delegationTemplates(agent.id).find((entry) => entry.template === name);
      if (parent || !template) throw new ToolPolicyError("Subagent template not authorized");
      const definition = options.configure(template.agent);
      const policy = template.policy;
      const configuredCatalog = subagentToolCatalog(
        definition,
        policy,
        options.catalogFor(definition.id),
      );
      if (policy.requiresAssignedMcp && !configuredCatalog.some((entry) => entry.assigned)) {
        return {
          status: "unavailable",
          gap: policy.unavailableGap ?? `${definition.id} 尚未分配可用的外部只读工具`,
        };
      }
      if (
        policy.requiredToolCategory &&
        !configuredCatalog.some((entry) => entry.contract.category === policy.requiredToolCategory)
      ) {
        return {
          status: "unavailable",
          gap: policy.unavailableGap ?? `${definition.id} 缺少所需工具组`,
        };
      }
      const currentLocalTime = formatLocalTime(now());
      const uniqueTasks: string[] = [];
      const seenTaskNorm = new Set<string>();
      for (const rawTask of tasks) {
        const norm = rawTask.replace(/\s+/g, " ").trim().toLowerCase();
        if (!norm || seenTaskNorm.has(norm)) continue;
        seenTaskNorm.add(norm);
        uniqueTasks.push(rawTask);
      }
      const effectiveTasks = uniqueTasks.length ? uniqueTasks : tasks.slice(0, 1);
      const continuation = options.researchContinuation ?? resumeResearch;
      const previousResearch =
        name === "research" && effectiveTasks.length === 1 && continuation
          ? options.researchThreads?.find(({ id }) => id === continuation)
          : undefined;
      const history = previousResearch ? resumeResearchHistory(store, previousResearch) : undefined;
      const resumed =
        previousResearch && history?.messages.length
          ? { resumedFromRunId: previousResearch.id, ...history }
          : undefined;
      if (resumed) trace("research.continued", resumed.resumedFromRunId);
      const reuseEvidence = Boolean(
        resumed?.recordIds.length &&
        resumed.resumedFromRunId === options.researchContinuation &&
        options.reuseResearchEvidence,
      );
      const childCatalog = reuseEvidence
        ? configuredCatalog.filter(({ contract }) =>
            ["research_search", "research_read", "artifact_grep", "artifact_read"].includes(
              contract.name,
            ),
          )
        : configuredCatalog;
      const defaultCommand = childCatalog.find((entry) => entry.defaultWorkspaceCommand)?.contract;
      const childAllowedTools = childCatalog.map((entry) => entry.contract.name);
      const childLazyRuntime = new LazyToolRuntime(childCatalog);
      const subagentMemoryCard = memoryService.buildSubagentCard(archived, name, effectiveTasks);
      const priorResearchSnapshot =
        name === "research"
          ? (() => {
              const recent = store.research
                .search({ conversationKey: archived.conversationKey, limit: 12 })
                .filter(
                  (rec) =>
                    rec.urls.some((u) => runResearchUrls.has(u)) ||
                    runResearchRecords.some((r) => r.recordId === rec.recordId),
                );
              const merged = recent.length ? recent : runResearchRecords;
              if (!merged.length && !runResearchQueries.size) return null;
              return {
                queries: [...runResearchQueries].slice(-12),
                urls: [...runResearchUrls].slice(-16),
                records: merged.slice(-8).map((r) => ({
                  recordId: r.recordId,
                  tool: r.tool,
                  query: r.query.slice(0, 120),
                  urls: r.urls.slice(0, 3),
                })),
              };
            })()
          : null;
      const childContextFor = (taskIndex: number) => () => {
        const currentRole = context.role;
        const availableTools = childLazyRuntime.summarizeVisibleGroups(
          currentRole,
          childAllowedTools,
        );
        const base: Record<string, unknown> = {
          ...(Object.keys(availableTools).length ? { availableTools } : {}),
          ...(subagentMemoryCard ? { userMemory: subagentMemoryCard } : {}),
          ...(resumed ? { resumedResearch: { recordIds: resumed.recordIds } } : {}),
        };
        if (name === "research") {
          const siblings = effectiveTasks
            .filter((_, idx) => idx !== taskIndex)
            .map((t) => t.replace(/\s+/g, " ").trim().slice(0, 180));
          if (siblings.length > 0 || priorResearchSnapshot) {
            base.researchScope = {
              workerIndex: taskIndex + 1,
              totalWorkers: effectiveTasks.length,
              ...(siblings.length ? { siblingTasks: siblings } : {}),
              ...(priorResearchSnapshot ? { alreadyCovered: priorResearchSnapshot } : {}),
              rule: "严格只调研你认领的专属维度或渠道，绝不重复搜索 alreadyCovered 或 siblingTasks 已覆盖的相同主题/URL；如需参考已落盘详情请用 research_read。",
            };
          }
        }
        if (policy.requiredToolCategory === "sandbox") {
          base.messageSource = messageSource(archived);
          base.actor = { role: currentRole };
          base.commandExecution = defaultCommand
            ? {
                tool: defaultCommand.name,
                requiredRole: defaultCommand.requiredRole,
                authorized: hasRole(currentRole, defaultCommand.requiredRole),
              }
            : null;
          if (currentRole !== toolContext.role) {
            base.actorRoleChanged = { previous: toolContext.role, current: currentRole };
          }
        }
        return Object.keys(base).length ? JSON.stringify(base) : "";
      };
      const subagentSystemSkills = formatSystemSkillsForAgent(definition.id);
      const subagentSkillsIndex = formatSkillsIndexForAgent(definition.id);
      const maxCallsCeiling = definition.maxToolCalls ?? 30;
      const maxRoundsCeiling = definition.maxToolRounds ?? 10;
      const defaultCalls = Math.min(maxCallsCeiling, 8, Math.floor(12 / effectiveTasks.length));
      const effectiveToolCalls = Math.min(
        maxCallsCeiling,
        Math.max(2, requestedBudget?.maxToolCalls ?? defaultCalls),
      );
      const defaultRounds = Math.min(
        maxRoundsCeiling,
        Math.max(3, Math.ceil(effectiveToolCalls / 2)),
      );
      const effectiveToolRounds = Math.min(
        maxRoundsCeiling,
        Math.max(1, requestedBudget?.maxToolRounds ?? defaultRounds),
      );
      const canVerifyWeb =
        name === "research" &&
        ["web_search", "web_fetch"].every((tool) =>
          childCatalog.some(({ contract }) => contract.name === tool),
        );
      const searchLimit = (calls: number) => Math.max(1, Math.floor(calls / 2));
      const dispatchTail = (calls: number, rounds: number) =>
        [
          `本次子任务动态预算：约 ${calls} 次工具调用 / ${rounds} 轮（平台硬上限不可突破）。多步批量或并发拉取过滤优先用 tool_exec 写异步脚本；核实所需事实后立即收尾，临近预算时汇总已核实内容并标注缺口。`,
          ...(canVerifyWeb
            ? [
                `其中 web_search 最多 ${searchLimit(calls)} 次。用户指定 URL 时直接读；其他官方文档、模型或状态问题先 knowledge_search。技术文档命中可用的 officialTools 时用其 scriptCall，否则读取命中的官网原页。预览不足先回读同次结果；证据足够就收尾。`,
              ]
            : []),
          ...(resumed
            ? [
                reuseEvidence
                  ? "本次只核对已有来源中这次追问的细节。先并发回读相关 recordId 中的原文，证据足够即回报短结论和出处；找不到时说明尚缺哪条证据。"
                  : "本轮续接已有调研。历史任务和已交付结论只用于定位；优先按需回读相应 recordId 或用 research_search 查本会话原证据。只补查新增缺口；若要求实时状态或最新事实，重新核对官方来源。",
              ]
            : []),
          `当前基准时间：${currentLocalTime}（Asia/Shanghai）。`,
        ].join("\n\n");
      const buildChildDefinition = (calls: number, rounds: number): AgentDefinition => ({
        ...definition,
        allowedTools: childAllowedTools,
        maxToolCalls: calls,
        maxToolRounds: rounds,
        instruction: [
          definition.instruction,
          ...(subagentSystemSkills ? [subagentSystemSkills] : []),
          ...(subagentSkillsIndex ? [subagentSkillsIndex] : []),
        ].join("\n\n"),
        budget: {
          ...definition.budget,
          wallMs: Math.min(definition.budget.wallMs, Math.max(agent.budget.wallMs, 300_000)),
          maxOutputTokens: Math.min(
            definition.budget.maxOutputTokens,
            Math.max(agent.budget.maxOutputTokens, 16_384),
          ),
          maxOutputCharacters: Math.min(
            definition.budget.maxOutputCharacters,
            agent.budget.maxOutputCharacters,
          ),
        },
      });
      const child = buildChildDefinition(effectiveToolCalls, effectiveToolRounds);
      trace(
        "subagent.dispatch",
        JSON.stringify({
          template: name,
          count: effectiveTasks.length,
          maxToolCalls: effectiveToolCalls,
          maxToolRounds: effectiveToolRounds,
        }),
      );
      const runSingleTask = async (task: string, taskIndex: number) => {
        const contextGetter = childContextFor(taskIndex);
        const childLimits = canVerifyWeb
          ? new Map([["web_search", searchLimit(effectiveToolCalls)]])
          : undefined;
        try {
          return await runner.run(
            child,
            {
              input: task,
              ...(resumed
                ? { messages: resumed.messages, resumedFromRunId: resumed.resumedFromRunId }
                : {}),
              get context() {
                return contextGetter();
              },
              volatileTail: dispatchTail(effectiveToolCalls, effectiveToolRounds),
              ...(childLimits ? { toolUseLimits: childLimits } : {}),
              signal: toolContext.signal,
              execution: createExecution(
                store,
                runner,
                archived,
                runId,
                actorId,
                toolContext.signal,
                trace,
                child,
                childCatalog,
                { ...options, toolUseLimits: childLimits },
                { ledger, id: toolContext.traceParentId ?? null, artifacts, readCache, refTable },
              ),
            },
            trace,
          );
        } catch (firstError) {
          toolContext.signal.throwIfAborted();
          if (firstError instanceof ToolPolicyError) throw firstError;
          const remainingLedgerTools = Math.max(0, ledger.maxToolCalls - ledger.toolCalls);
          const remainingLedgerModels = Math.max(0, ledger.maxModelCalls - ledger.modelCalls);
          if (remainingLedgerModels < 2) throw firstError;
          const retryCalls = Math.min(
            remainingLedgerTools,
            Math.max(2, Math.floor(effectiveToolCalls * 0.5)),
          );
          const retryRounds = Math.max(1, Math.floor(effectiveToolRounds * 0.5));
          const reason = firstError instanceof Error ? firstError.message : "unknown error";
          trace(
            "subagent.retry_decayed",
            JSON.stringify({ template: name, reason, retryCalls, retryRounds }),
          );
          const retryChild = buildChildDefinition(retryCalls, retryRounds);
          const retryLimits = canVerifyWeb
            ? new Map([["web_search", searchLimit(retryCalls)]])
            : undefined;
          return await runner.run(
            retryChild,
            {
              input: task,
              ...(resumed
                ? { messages: resumed.messages, resumedFromRunId: resumed.resumedFromRunId }
                : {}),
              get context() {
                return contextGetter();
              },
              volatileTail: `${dispatchTail(retryCalls, retryRounds)}\n\n上一次尝试未完成，优先复用已落盘的阶段性成果；避免重做已完成的查询。`,
              ...(retryLimits ? { toolUseLimits: retryLimits } : {}),
              signal: toolContext.signal,
              execution: createExecution(
                store,
                runner,
                archived,
                runId,
                actorId,
                toolContext.signal,
                trace,
                retryChild,
                childCatalog,
                { ...options, toolUseLimits: retryLimits },
                { ledger, id: toolContext.traceParentId ?? null, artifacts, readCache, refTable },
              ),
            },
            trace,
          );
        }
      };
      const outcomes = await options.background(() =>
        Promise.allSettled(effectiveTasks.map((task, idx) => runSingleTask(task, idx))),
      );
      if (name === "research") {
        for (const task of effectiveTasks) {
          runResearchQueries.add(task.replace(/\s+/g, " ").trim().slice(0, 140));
        }
        for (const rec of store.research.search({
          conversationKey: archived.conversationKey,
          limit: 16,
        })) {
          if (rec.runId !== runId) continue;
          if (rec.query) runResearchQueries.add(rec.query.slice(0, 140));
          for (const u of rec.urls) runResearchUrls.add(u);
          if (!runResearchRecords.some((r) => r.recordId === rec.recordId)) {
            runResearchRecords.push({
              recordId: rec.recordId,
              tool: rec.tool,
              query: rec.query,
              urls: rec.urls,
            });
          }
        }
      }
      toolContext.signal.throwIfAborted();
      const ledgerExhausted =
        ledger.modelCalls >= ledger.maxModelCalls ||
        ledger.toolCalls >= ledger.maxToolCalls ||
        ledger.outputTokens >= ledger.maxOutputTokens;
      for (const outcome of outcomes) {
        if (
          outcome.status === "rejected" &&
          (outcome.reason instanceof ToolPolicyError ||
            (outcome.reason instanceof ExecutionBudgetError && ledgerExhausted))
        )
          throw outcome.reason;
      }
      return outcomes.map((outcome) => {
        if (outcome.status !== "fulfilled") {
          return {
            agentId: child.id,
            status: "failed",
            gap:
              outcome.reason instanceof ExecutionBudgetError
                ? outcome.reason.message
                : "子任务未完成；没有可用结论",
          };
        }
        const clamped = clampSubagentOutput(outcome.value.output);
        const usedRefs = refTable.extractUsedRefs(clamped);
        return {
          agentId: child.id,
          status: "done",
          output: clamped,
          ...(usedRefs ? { refs: usedRefs } : {}),
        };
      });
    },
  };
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
    ...(!parent ? { validateOutput: (output: string) => refTable.expandText(output) } : {}),
  };
  return execution;
}
