import { WorkerBudget } from "./worker-budget.js";
import {
  LazyToolRuntime,
  ToolPolicyError,
  type BuiltinToolHandlers,
  type ToolContext,
} from "@agent-platform/tools";
import {
  delegationTemplates,
  resolveTemplateAlias,
  type AgentDefinition,
} from "@agent-platform/domains";
import { now } from "@agent-platform/protocol";
import type { SubagentSession } from "@agent-platform/store";
import { TaskEvidence } from "./task-evidence.js";
import { formatLocalTime } from "./context.js";
import { ExecutionBudgetError, type AgentRunner } from "./runner.js";
import type { ExecutionScope } from "./execution.js";
import type { MemoryService } from "./memory-service.js";
import { WorkerControl } from "./live-run.js";
import {
  buildChildAgentDefinition,
  buildPriorResearchSnapshot,
  buildWorkerVolatileTail,
  createWorkerContextBuilder,
  filterCatalogByToolGroups,
  formatResumedSession,
  loadRequestedSkills,
} from "./worker-context-builder.js";
import { buildWorkerHandoffs } from "./worker-handoff.js";

interface DispatcherContext extends ExecutionScope {
  runner: AgentRunner;
  sessions: Map<string, SubagentSession>;
  loadedSkillKeys: Set<string>;
  memoryService: MemoryService;
  nested: boolean;
  createExecution: typeof import("./execution.js").createExecution;
  subagentToolCatalog: typeof import("./execution.js").subagentToolCatalog;
}

export function createDispatcher({
  store,
  runner,
  archived,
  runId,
  actorId,
  trace,
  agent,
  options,
  context,
  ledger,
  artifacts,
  readCache,
  refTable,
  sessions,
  memoryService,
  nested,
  createExecution,
  subagentToolCatalog,
}: DispatcherContext) {
  const workerBudgets = new Map<string, WorkerBudget>();
  const runResearchUrls = new Set<string>();
  const runResearchQueries = new Set<string>();
  const runResearchRecords: { recordId: string; tool: string; query: string; urls: string[] }[] =
    [];

  return dispatch;

  async function dispatch(
    rawName: string,
    tasks: string[],
    toolContext: ToolContext,
    requestedBudget?: Parameters<BuiltinToolHandlers["delegate"]>[3],
    previous?: SubagentSession,
  ) {
    const canonicalName = resolveTemplateAlias(rawName);
    const template = delegationTemplates(agent.id).find(
      (entry) => entry.template === canonicalName,
    );
    if (nested || !template) throw new ToolPolicyError("Subagent template not authorized");

    const definition = options.configure(template.agent);
    const policy = template.policy;
    const priorBudget = previous && workerBudgets.get(previous.sessionId);
    if (priorBudget && !priorBudget.canRestart) {
      trace(
        `${canonicalName}.budget_exhausted`,
        JSON.stringify({ sessionId: previous.sessionId, spent: priorBudget.spent }),
      );
      return {
        status: "budget_reached",
        sessionId: previous.sessionId,
        recordIds: previous.rounds[0]?.recordIds,
        gap: "该子任务本轮已用完执行预算，请直接基于已有交接作答并标注缺口。",
      };
    }

    const allowed = subagentToolCatalog(definition, policy, options.catalogFor(definition.id));
    const configuredCatalog = filterCatalogByToolGroups(allowed, requestedBudget?.toolGroups);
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

    const guides = loadRequestedSkills(requestedBudget?.skills, definition.id);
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

    const handoffSession = requestedBudget?.handoffFrom
      ? sessions.get(requestedBudget.handoffFrom)
      : undefined;
    const authorizedHandoff =
      handoffSession && handoffSession.role === context.role ? handoffSession : undefined;
    const supervisedHandoff =
      !authorizedHandoff && requestedBudget?.handoffFrom
        ? (() => {
            const task = store.subagents.getTask(requestedBudget.handoffFrom);
            if (!task || task.conversationKey !== archived.conversationKey) return undefined;
            if (task.actorId !== actorId && task.role !== context.role) return undefined;
            return {
              untrusted: true,
              workerId: task.workerId,
              tier: task.tier,
              status: task.status,
              task: task.task.slice(0, 300),
              ...(task.output ? { output: task.output.slice(0, 4000) } : {}),
            };
          })()
        : undefined;
    const resumed = formatResumedSession(previous);
    const handoff = formatResumedSession(authorizedHandoff) ?? supervisedHandoff;
    if (previous) trace("subagent.continued", previous.sessionId);

    const taskState = effectiveTasks.map((task) => {
      const sessionId = previous?.sessionId ?? crypto.randomUUID();
      const checkpoints: string[] = [];
      const workerBudget = priorBudget ?? new WorkerBudget(definition.budget.softTotalTokens);
      if (!options.live?.question) {
        workerBudgets.set(sessionId, workerBudget);
      }
      const control = new WorkerControl(
        sessionId,
        task,
        checkpoints,
        toolContext.signal,
        () => options.live?.progress(),
        (event) => options.live?.notifyWorkerMilestone(event),
      );
      return {
        sessionId,
        workerBudget,
        workerSkills: new Set<string>(),
        resumeSkills: previous?.skillKeys ?? [],
        checkpoints,
        control,
        evidence: new TaskEvidence(task),
      };
    });

    const depth = requestedBudget?.depth;
    const deep =
      depth === "deep" ||
      canonicalName === "heavy" ||
      (requestedBudget?.maxToolRounds ?? 0) > 4 ||
      (requestedBudget?.maxToolCalls ?? 0) > 8;
    const defaultCommand = configuredCatalog.find(
      (entry) => entry.defaultWorkspaceCommand,
    )?.contract;
    const wrongExecTool =
      defaultCommand?.name === "sandbox_host_exec"
        ? "sandbox_exec"
        : defaultCommand?.name === "sandbox_exec"
          ? "sandbox_host_exec"
          : undefined;
    const childCatalog = (
      deep
        ? configuredCatalog
        : configuredCatalog.filter((entry) => entry.contract.name !== "research_checkpoint")
    ).filter((entry) => entry.contract.name !== wrongExecTool);
    const childAllowedTools = childCatalog.map((entry) => entry.contract.name);
    const childLazyRuntime = new LazyToolRuntime(childCatalog);
    const subagentMemoryCard = memoryService.buildSubagentCard(
      archived,
      canonicalName,
      effectiveTasks,
    );
    const priorResearchSnapshot = !resumed
      ? buildPriorResearchSnapshot(store, archived.conversationKey, runId, {
          queries: runResearchQueries,
          urls: runResearchUrls,
          records: runResearchRecords,
        })
      : null;

    const childContextFor = createWorkerContextBuilder({
      archived,
      context,
      toolContextRole: toolContext.role,
      childCatalog,
      childAllowedTools,
      childLazyRuntime,
      defaultCommand,
      sandboxPaths: options.sandboxPaths,
      subagentMemoryCard,
      resumed,
      handoff,
      priorResearchSnapshot,
      effectiveTasks,
      checkpointsFor: (idx) => taskState[idx]?.checkpoints ?? [],
    });

    const maxCallsCeiling = definition.maxToolCalls ?? 28;
    const maxRoundsCeiling = definition.maxToolRounds ?? 10;
    const plannedCalls =
      depth === "quick" ? 4 : depth === "deep" ? 14 : canonicalName === "heavy" ? 12 : 8;
    // Each concurrent worker gets its own healthy budget (no brittle 16 / N slicing).
    const effectiveToolCalls = Math.min(
      priorBudget ? Math.min(maxCallsCeiling, 6) : maxCallsCeiling,
      Math.max(2, requestedBudget?.maxToolCalls ?? plannedCalls),
    );
    const defaultRounds = Math.min(
      maxRoundsCeiling,
      depth === "quick" ? 2 : Math.max(3, Math.ceil(effectiveToolCalls / 2)),
    );
    const effectiveToolRounds = Math.min(
      priorBudget ? Math.min(maxRoundsCeiling, 3) : maxRoundsCeiling,
      Math.max(1, requestedBudget?.maxToolRounds ?? defaultRounds),
    );

    const buildChild = (calls: number, rounds: number): AgentDefinition =>
      buildChildAgentDefinition({
        definition,
        parentAgent: agent,
        childAllowedTools,
        calls,
        rounds,
      });
    const child = buildChild(effectiveToolCalls, effectiveToolRounds);

    if (guides.length) {
      trace(
        "skill.inline",
        JSON.stringify({ agent: definition.id, guides: guides.map((g) => g.name) }),
      );
    }
    trace(
      previous ? "subagent.resume" : "subagent.dispatch",
      JSON.stringify({
        template: canonicalName,
        ...(depth ? { depth } : {}),
        ...(requestedBudget?.toolGroups?.length ? { toolGroups: requestedBudget.toolGroups } : {}),
        ...(requestedBudget?.handoffFrom ? { handoffFrom: requestedBudget.handoffFrom } : {}),
        ...(guides.length ? { guides: guides.map((g) => g.name) } : {}),
        sessionIds: taskState.map((t) => t.sessionId),
        count: effectiveTasks.length,
        maxToolCalls: effectiveToolCalls,
        maxToolRounds: effectiveToolRounds,
      }),
    );

    const runSingleTask = async (task: string, taskIndex: number) => {
      const { control, workerBudget } = taskState[taskIndex]!;
      const contextGetter = childContextFor(taskIndex);
      const attempt = (childDef: AgentDefinition, calls: number, rounds: number, retry = false) =>
        runner.run(
          childDef,
          {
            input: task,
            workerBudget,
            ...(previous ? { resumedFromRunId: previous.runId } : {}),
            get context() {
              return contextGetter();
            },
            volatileTail: buildWorkerVolatileTail({
              calls,
              rounds,
              guides,
              hasResumed: Boolean(resumed),
              hasHandoff: Boolean(handoff),
              currentLocalTime,
              retry,
            }),
            signal: control.signal,
            ...control.hooks(),
            execution: createExecution(
              store,
              runner,
              archived,
              runId,
              actorId,
              control.signal,
              trace,
              childDef,
              childCatalog,
              { ...options, ...taskState[taskIndex]! },
              { ledger, id: toolContext.traceParentId ?? null, artifacts, readCache, refTable },
            ),
          },
          trace,
        );

      try {
        return await attempt(child, effectiveToolCalls, effectiveToolRounds);
      } catch (firstError) {
        control.signal.throwIfAborted();
        if (
          firstError instanceof ToolPolicyError ||
          options.live?.question ||
          !workerBudget.canRestart
        )
          throw firstError;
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
          JSON.stringify({ template: canonicalName, reason, retryCalls, retryRounds }),
        );
        return attempt(buildChild(retryCalls, retryRounds), retryCalls, retryRounds, true);
      }
    };

    const progress = requestedBudget?.progress;
    const notice =
      progress && options.live && toolContext.allowedTools.includes("send_message")
        ? options.live
            .send(refTable.expandText(progress))
            .catch(() => trace("delivery.progress_failed", "阶段消息投递失败"))
        : undefined;

    const outcomes = await Promise.allSettled(
      effectiveTasks.map(async (task, idx) => {
        const { control } = taskState[idx]!;
        options.live?.register(control);
        try {
          const result = await runSingleTask(task, idx);
          options.live?.completedWorker(control, result.output);
          return result;
        } finally {
          options.live?.remove(control);
        }
      }),
    );

    if (policy.archiveAssignedResults) {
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

    await notice;
    toolContext.signal.throwIfAborted();
    const ledgerExhausted =
      ledger.modelCalls >= ledger.maxModelCalls ||
      ledger.toolCalls >= ledger.maxToolCalls ||
      ledger.outputTokens >= ledger.maxOutputTokens;
    for (const [index, outcome] of outcomes.entries()) {
      if (taskState[index]?.control.stopped) continue;
      if (
        outcome.status === "rejected" &&
        (outcome.reason instanceof ToolPolicyError ||
          (outcome.reason instanceof ExecutionBudgetError && ledgerExhausted))
      )
        throw outcome.reason;
    }

    return buildWorkerHandoffs({
      outcomes,
      taskState,
      effectiveTasks,
      templateName: canonicalName,
      child,
      guides,
      previous,
      runId,
      conversationKey: archived.conversationKey,
      actorId,
      role: toolContext.role,
      store,
      sessions,
      refTable,
      trace,
    });
  }
}
