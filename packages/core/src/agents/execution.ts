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
import { restoreBenchmarkLinks, TaskEvidence } from "./task-evidence.js";
import { researchExcerpt } from "./research-session.js";
import type {
  ArchivedMessage,
  ExecutionNode,
  PlatformStore,
  SubagentSession,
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
  sessions?: Map<string, SubagentSession>;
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
  const remainingToolLimits = new Map(options.toolUseLimits);
  const sessions = options.sessions ?? new Map<string, SubagentSession>();
  const benchmarkSources = new Set<string>();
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
    const isDispatch = toolName === "agent_delegate" || toolName === "agent_resume";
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
      options.evidence?.observe(
        toolName,
        args,
        processed.rawCleanResult,
        processed.archivedRecordId,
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
    checkpointResearch: (finding, handoff) => {
      const notes = options.checkpoints;
      if (!notes || agent.id !== "research.agent" || notes.length >= 4)
        throw new Error("无法再记录研究阶段，请汇总已有证据");
      if (!notes.includes(finding)) notes.push(finding);
      return handoff ? new ToolReply("brief", finding) : { saved: true, count: notes.length };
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
    delegate: (...args) => dispatch(...args),
    resume: (id, task, ctx, budget) =>
      withSession(id, async (session) => dispatch(session.template, [task], ctx, budget, session)),
    destroy: (id) =>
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
  async function dispatch(
    name: string,
    tasks: string[],
    toolContext: ToolContext,
    requestedBudget?: Parameters<BuiltinToolHandlers["delegate"]>[3],
    previous?: SubagentSession,
  ) {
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
    const resumed = previous ? { untrusted: true, rounds: previous.rounds } : undefined;
    if (previous && name === "research") trace("research.continued", previous.sessionId);
    const taskState = effectiveTasks.map((task) => ({
      sessionId: previous?.sessionId ?? crypto.randomUUID(),
      checkpoints: [] as string[],
      evidence: new TaskEvidence(task, loadedSkillKeys.has("model-benchmark")),
    }));
    const deep =
      name === "research" &&
      ((requestedBudget?.maxToolRounds ?? 0) > 4 || (requestedBudget?.maxToolCalls ?? 0) > 8);
    const childCatalog = deep
      ? configuredCatalog
      : configuredCatalog.filter((entry) => entry.contract.name !== "research_checkpoint");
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
            const findings = store.executions
              .researchNotes(runId)
              .map((note) => note.finding)
              .filter(Boolean);
            return {
              ...(findings.length
                ? {
                    untrusted: true,
                    findings: [...new Set(findings)]
                      .slice(0, 4)
                      .map((text) => researchExcerpt(text, 400)),
                  }
                : {}),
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
        ...(resumed
          ? name === "research"
            ? { resumedResearch: resumed }
            : { resumedCoding: resumed }
          : {}),
        ...(taskState[taskIndex]?.checkpoints.length
          ? { savedFindings: taskState[taskIndex]!.checkpoints, untrusted: true }
          : {}),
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
        ...(name === "research"
          ? [
              `交付目标约 ${deep ? 1000 : resumed ? 200 : 400} tokens 以内，单项事实一行即可。仅给新增事实、对应出处和必要缺口，保留关键限定，不重述任务或已保存的发现。`,
              ...(resumed
                ? [
                    "先用 resumedResearch 的发现与原始记录，只查新增缺口。要求更新时重新核实最新来源。",
                  ]
                : []),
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
      previous ? "subagent.resume" : "subagent.dispatch",
      JSON.stringify({
        template: name,
        sessionIds: taskState.map((t) => t.sessionId),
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
            ...(previous ? { resumedFromRunId: previous.runId } : {}),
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
              { ...options, ...taskState[taskIndex]!, toolUseLimits: childLimits },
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
            ...(previous ? { resumedFromRunId: previous.runId } : {}),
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
              { ...options, ...taskState[taskIndex]!, toolUseLimits: retryLimits },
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
    return outcomes.map((outcome, idx) => {
      const { sessionId, checkpoints, evidence } = taskState[idx]!;
      const notes = checkpoints.filter(
        (finding) => outcome.status !== "fulfilled" || finding !== outcome.value.output,
      );
      const scope = evidence.handoff();
      const gaps = evidence.scoreGaps(
        [...(outcome.status === "fulfilled" ? [outcome.value.output] : []), ...notes].join("\n"),
      );
      if (scope.evidenceScope) Object.assign(scope.evidenceScope, gaps);
      const partial = {
        ...scope,
        ...evidence.citationRefs((url) => {
          benchmarkSources.add(url);
          return refTable.citeUrl(url);
        }),
        ...(notes.length ? { findings: notes, untrusted: true } : {}),
      };

      if (outcome.status !== "fulfilled") {
        return {
          agentId: child.id,
          status: "failed",
          ...partial,
          gap:
            outcome.reason instanceof ExecutionBudgetError
              ? outcome.reason.message
              : notes.length
                ? "子任务未完成，仅有阶段性发现"
                : "子任务未完成；没有可用结论",
        };
      }
      const clamped = clampSubagentOutput(outcome.value.output);
      const usedRefs = refTable.extractUsedRefs(clamped);
      const round = {
        task: researchExcerpt(effectiveTasks[idx]!, 220),
        findings: [
          researchExcerpt(refTable.expandText(clamped), 900),
          ...notes.slice(-3).map((n) => researchExcerpt(refTable.expandText(n), 300)),
        ],
        recordIds: [...evidence.records].slice(-8),
        ...scope,
      };
      const session: SubagentSession = {
        sessionId,
        role: toolContext.role,
        template: name,
        runId,
        rounds: [round, ...(previous?.rounds.slice(0, 2) ?? [])],
      };
      store.subagents.save(session, archived.conversationKey, actorId);
      sessions.set(sessionId, session);
      return {
        agentId: child.id,
        status: "done",
        sessionId,
        output: clamped,
        ...partial,
        ...(usedRefs ? { refs: usedRefs } : {}),
      };
    });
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
    ...(!parent
      ? {
          validateOutput: (output: string) =>
            restoreBenchmarkLinks(refTable.expandText(output), benchmarkSources),
        }
      : {}),
  };
  return execution;
}
