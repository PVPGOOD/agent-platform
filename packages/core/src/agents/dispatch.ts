import { LazyToolRuntime, ToolPolicyError, type ToolContext } from "@agent-platform/tools";
import {
  delegationTemplates,
  resolveTemplateAlias,
  type AgentDefinition,
  type WorkerBudgetOverride,
} from "@agent-platform/domains";
import { now } from "@agent-platform/protocol";
import type { SubagentSession } from "@agent-platform/store";
import { TaskEvidence } from "./task-evidence.js";
import { formatLocalTime } from "./context.js";
import { isLedgerSafetyCapReached } from "./execution-guardrails.js";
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

export interface SubagentDispatchOptions {
  toolGroups?: string[] | undefined;
  skills?: string[] | undefined;
  handoffFrom?: string | undefined;
  progress?: string | undefined;
  budget?: WorkerBudgetOverride | undefined;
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
  const runResearchUrls = new Set<string>();
  const runResearchQueries = new Set<string>();
  const runResearchRecords: { recordId: string; tool: string; query: string; urls: string[] }[] =
    [];

  return dispatch;

  async function dispatch(
    rawName: string,
    tasks: string[],
    toolContext: ToolContext,
    requestedBudget?: SubagentDispatchOptions,
    previous?: SubagentSession,
  ) {
    const canonicalName = resolveTemplateAlias(rawName);
    const template = delegationTemplates(agent.id).find(
      (entry) => entry.template === canonicalName,
    );
    if (nested || !template) throw new ToolPolicyError("Subagent template not authorized");

    const definition = options.configure(template.agent);
    const policy = template.policy;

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
        workerSkills: new Set<string>(guides.map((guide) => guide.name)),
        resumeSkills: previous?.skillKeys ?? [],
        checkpoints,
        control,
        evidence: new TaskEvidence(task),
      };
    });

    const defaultCommand = configuredCatalog.find(
      (entry) => entry.defaultWorkspaceCommand,
    )?.contract;
    const wrongExecTool =
      defaultCommand?.name === "sandbox_host_exec"
        ? "sandbox_exec"
        : defaultCommand?.name === "sandbox_exec"
          ? "sandbox_host_exec"
          : undefined;
    const childCatalog = configuredCatalog.filter((entry) => entry.contract.name !== wrongExecTool);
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

    const child = buildChildAgentDefinition({
      definition,
      childAllowedTools,
      budgetOverride: requestedBudget?.budget,
    });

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
        ...(requestedBudget?.toolGroups?.length ? { toolGroups: requestedBudget.toolGroups } : {}),
        ...(requestedBudget?.handoffFrom ? { handoffFrom: requestedBudget.handoffFrom } : {}),
        ...(requestedBudget?.budget ? { budget: requestedBudget.budget } : {}),
        ...(guides.length ? { guides: guides.map((g) => g.name) } : {}),
        sessionIds: taskState.map((t) => t.sessionId),
        count: effectiveTasks.length,
      }),
    );

    const runSingleTask = async (task: string, taskIndex: number) => {
      const { control } = taskState[taskIndex]!;
      const contextGetter = childContextFor(taskIndex);
      const attempt = (childDef: AgentDefinition, retry = false) =>
        runner.run(
          childDef,
          {
            input: task,
            ...(previous ? { resumedFromRunId: previous.runId } : {}),
            get context() {
              return contextGetter();
            },
            volatileTail: buildWorkerVolatileTail({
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
        return await attempt(child);
      } catch (firstError) {
        control.signal.throwIfAborted();
        if (
          firstError instanceof ToolPolicyError ||
          firstError instanceof ExecutionBudgetError ||
          options.live?.question
        )
          throw firstError;
        const remainingLedgerModels = Math.max(0, ledger.maxModelCalls - ledger.modelCalls);
        if (remainingLedgerModels < 2) throw firstError;
        const reason = firstError instanceof Error ? firstError.message : "unknown error";
        trace("subagent.retry", JSON.stringify({ template: canonicalName, reason }));
        return attempt(child, true);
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
    const ledgerExhausted = isLedgerSafetyCapReached(ledger);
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
