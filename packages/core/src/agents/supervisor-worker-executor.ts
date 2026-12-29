import { now, type Role } from "@agent-platform/protocol";
import { delegationTemplates } from "@agent-platform/domains";
import type { SupervisedWorkerRecord } from "@agent-platform/store";
import {
  LazyToolRuntime,
  PayloadRefTable,
  ToolArtifactStore,
  ToolPolicyError,
  type ToolContext,
} from "@agent-platform/tools";
import type { SteeringUrgency } from "../runs/steering.js";
import { formatLocalTime } from "./context.js";
import type { MemoryService } from "./memory-service.js";
import { ExecutionBudgetError, type ExecutionLedger } from "./runner.js";
import {
  buildWorkerHandoffPayload,
  safeParseJson,
  type ActiveWorkerEntry,
  type LaunchWorkerOptions,
  type SubagentSupervisorDeps,
} from "./supervisor-types.js";
import { clampSubagentOutput } from "./tool-pipeline.js";
import { WorkerBudget } from "./worker-budget.js";
import {
  buildChildAgentDefinition,
  buildWorkerVolatileTail,
  createWorkerContextBuilder,
  filterCatalogByToolGroups,
  loadRequestedSkills,
} from "./worker-context-builder.js";

export interface SupervisedExecutorHost {
  deps: SubagentSupervisorDeps;
  rootSignal: AbortSignal;
  memoryService: MemoryService;
  lookupRecord(workerId: string): SupervisedWorkerRecord | undefined;
  waitForDependency(
    depId: string,
    signal: AbortSignal,
  ): Promise<SupervisedWorkerRecord | undefined>;
  appendMilestone(
    entry: ActiveWorkerEntry,
    summary: string,
    urgency: SteeringUrgency,
    notifyUser: boolean,
  ): void;
  launchWorker(record: SupervisedWorkerRecord, opts: LaunchWorkerOptions): ActiveWorkerEntry;
}

/**
 * Executes a single supervised worker end-to-end:
 * `dependsOn` fan-in wait -> context assembly -> worker execution ->
 * optional `fast -> heavy` pipeline relay -> pause/finalize/cancel persistence.
 */
export async function executeSupervisedWorker(
  host: SupervisedExecutorHost,
  entry: ActiveWorkerEntry,
  opts: LaunchWorkerOptions,
): Promise<void> {
  const { record, control, evidence, checkpoints } = entry;
  const role = record.role as Role;
  try {
    const upstreamHandoffs: Record<string, unknown>[] = [];
    if (record.dependsOn.length > 0) {
      const depResults = await Promise.all(
        record.dependsOn.map((depId) => host.waitForDependency(depId, control.signal)),
      );
      control.signal.throwIfAborted();
      const usable = depResults.filter((dep): dep is SupervisedWorkerRecord =>
        Boolean(dep && (dep.output || dep.evidenceJson)),
      );
      if (usable.length === 0) {
        const allCancelled = depResults.every((d) => d?.status === "cancelled");
        record.status = allCancelled ? "cancelled" : "failed";
        record.error = allCancelled ? "上游依赖任务均已取消" : "上游依赖任务未能产出可用证据";
        record.updatedAt = now();
        record.endedAt = record.updatedAt;
        host.deps.store.subagents.upsertTask(record);
        if (record.status === "failed" && host.deps.onComplete) {
          await host.deps.onComplete({ ...record });
        }
        return;
      }
      for (const dep of usable) {
        upstreamHandoffs.push(buildWorkerHandoffPayload(dep));
      }
      record.status = "running";
      record.updatedAt = now();
      host.deps.store.subagents.upsertTask(record);
      host.appendMilestone(
        entry,
        `已汇合 ${usable.length} 路前置证据，开始下阶段执行`,
        "info",
        true,
      );
    }

    if (record.handoffFrom) {
      const fromTask = host.lookupRecord(record.handoffFrom);
      const fromSession = opts.sessions?.get(record.handoffFrom);
      if (fromTask && (fromTask.output || fromTask.evidenceJson)) {
        upstreamHandoffs.push(buildWorkerHandoffPayload(fromTask));
      } else if (fromSession) {
        upstreamHandoffs.push({
          untrusted: true,
          sessionId: fromSession.sessionId,
          template: fromSession.template,
          rounds: fromSession.rounds,
        });
      }
    }

    if (opts.priorState?.previousOutput || opts.priorState?.previousEvidenceJson) {
      upstreamHandoffs.push({
        untrusted: true,
        resumedWorkerId: record.workerId,
        ...(opts.priorState.previousOutput
          ? { previousOutput: opts.priorState.previousOutput.slice(0, 4000) }
          : {}),
        ...(opts.priorState.previousMilestones?.length
          ? { previousMilestones: opts.priorState.previousMilestones.slice(-6) }
          : {}),
        ...(opts.priorState.previousEvidenceJson
          ? { previousEvidence: safeParseJson(opts.priorState.previousEvidenceJson) }
          : {}),
      });
    }

    const template = delegationTemplates(opts.parentAgent.id).find(
      (t) => t.template === record.tier,
    );
    if (!template) throw new ToolPolicyError("Subagent tier not authorized");

    const definition = host.deps.configure(template.agent);
    const allowed = host.deps.subagentToolCatalog(
      definition,
      template.policy,
      host.deps.catalogFor(definition.id),
    );
    const configuredCatalog = filterCatalogByToolGroups(allowed, record.toolGroups);
    const guides = loadRequestedSkills(record.skills, definition.id);
    const defaultCommand = configuredCatalog.find((item) => item.defaultWorkspaceCommand)?.contract;
    const wrongExecTool =
      defaultCommand?.name === "sandbox_host_exec"
        ? "sandbox_exec"
        : defaultCommand?.name === "sandbox_exec"
          ? "sandbox_host_exec"
          : undefined;
    const childCatalog = configuredCatalog.filter((item) => item.contract.name !== wrongExecTool);
    const childAllowedTools = childCatalog.map((item) => item.contract.name);
    const childLazyRuntime = new LazyToolRuntime(childCatalog);

    const maxCallsCeiling = definition.maxToolCalls ?? 28;
    const maxRoundsCeiling = definition.maxToolRounds ?? 10;
    const plannedCalls =
      opts.depth === "quick" ? 4 : opts.depth === "deep" ? 14 : record.tier === "heavy" ? 12 : 8;
    const effectiveToolCalls = Math.min(
      maxCallsCeiling,
      Math.max(2, opts.maxToolCalls ?? plannedCalls),
    );
    const defaultRounds = Math.min(
      maxRoundsCeiling,
      opts.depth === "quick" ? 2 : Math.max(3, Math.ceil(effectiveToolCalls / 2)),
    );
    const effectiveToolRounds = Math.min(
      maxRoundsCeiling,
      Math.max(1, opts.maxToolRounds ?? defaultRounds),
    );

    const childDef = buildChildAgentDefinition({
      definition,
      parentAgent: opts.parentAgent,
      childAllowedTools,
      calls: effectiveToolCalls,
      rounds: effectiveToolRounds,
    });

    const subagentMemoryCard = host.memoryService.buildSubagentCard(opts.archived, record.tier, [
      record.task,
    ]);
    const toolContext: ToolContext = {
      actorId: record.actorId,
      role,
      conversationId: record.conversationKey,
      runId: record.runId,
      signal: control.signal,
      allowedTools: childAllowedTools,
    };
    const handoffPayload =
      upstreamHandoffs.length === 1
        ? upstreamHandoffs[0]
        : upstreamHandoffs.length > 1
          ? { untrusted: true, upstreamHandoffs }
          : undefined;
    const contextBuilder = createWorkerContextBuilder({
      archived: opts.archived,
      context: toolContext,
      toolContextRole: role,
      childCatalog,
      childAllowedTools,
      childLazyRuntime,
      defaultCommand,
      sandboxPaths: opts.sandboxPaths,
      subagentMemoryCard,
      resumed: undefined,
      handoff: handoffPayload,
      priorResearchSnapshot: null,
      effectiveTasks: [record.task],
      checkpointsFor: () => checkpoints,
    })(0);

    const ledger: ExecutionLedger = {
      modelCalls: 0,
      toolCalls: 0,
      outputTokens: 0,
      maxModelCalls: 40,
      maxToolCalls: Math.max(40, effectiveToolCalls * 2),
      maxOutputTokens: Math.max(childDef.budget.maxOutputTokens * 6, 48_000),
    };
    const artifacts = new ToolArtifactStore(`${record.runId}-${record.workerId.slice(0, 8)}`);
    const readCache = new Map<string, Promise<unknown>>();
    const refTable = new PayloadRefTable();
    const workerBudget = new WorkerBudget(childDef.budget.softTotalTokens);

    let completedWorkerTools = 0;
    const emitAutoProgress = () => {
      if (record.mode !== "async" || control.signal.aborted) return;
      const secs = Math.max(1, Math.round((Date.now() - entry.startedMs) / 1000));
      const summary =
        completedWorkerTools > 0
          ? `已完成 ${completedWorkerTools} 步核查取证（耗时 ${secs}s），正在继续整理深入分析～`
          : `正在后台深入核查处理中（已耗时 ${secs}s），有阶段结论马上同步你～`;
      host.appendMilestone(entry, summary, "info", true);
    };
    const workerTrace = (stage: string, _detail: string) => {
      if (stage === "tool.done") {
        completedWorkerTools += 1;
        emitAutoProgress();
      }
    };
    const progressHeartbeat =
      record.mode === "async" ? setInterval(() => emitAutoProgress(), 5_000) : undefined;
    progressHeartbeat?.unref?.();

    let result;
    try {
      result = await host.deps.runner.run(
        childDef,
        {
          input: record.task,
          workerBudget,
          get context() {
            return contextBuilder();
          },
          volatileTail: buildWorkerVolatileTail({
            calls: effectiveToolCalls,
            rounds: effectiveToolRounds,
            guides,
            hasResumed: Boolean(opts.priorState),
            hasHandoff: Boolean(handoffPayload),
            currentLocalTime: formatLocalTime(now()),
          }),
          signal: control.signal,
          ...control.hooks(),
          execution: host.deps.createExecution(
            host.deps.store,
            host.deps.runner,
            opts.archived,
            record.runId,
            record.actorId,
            control.signal,
            workerTrace,
            childDef,
            childCatalog,
            {
              catalogFor: host.deps.catalogFor,
              configure: host.deps.configure,
              guardEnabled: host.deps.guardEnabled(),
              ...(opts.sandboxPaths ? { sandboxPaths: opts.sandboxPaths } : {}),
              checkpoints,
              control,
              evidence,
              workerSkills: new Set<string>(),
            },
            { ledger, id: opts.parentNodeId ?? null, artifacts, readCache, refTable },
          ),
        },
        workerTrace,
      );
    } finally {
      if (progressHeartbeat) clearInterval(progressHeartbeat);
    }

    const expandedOutput = clampSubagentOutput(refTable.expandText(result.output));
    const scope = evidence.handoff(expandedOutput);
    record.output = expandedOutput;
    record.evidenceJson = JSON.stringify({
      recordIds: [...evidence.records].slice(-8),
      checkpoints: checkpoints.slice(-4),
      ...scope,
    });
    record.status = "done";
    record.updatedAt = now();
    record.endedAt = record.updatedAt;
    host.deps.store.subagents.upsertTask(record);

    if (
      record.tier === "fast" &&
      record.pipeline?.escalateTo === "heavy" &&
      !host.rootSignal.aborted
    ) {
      const escalationPrompt = record.pipeline.reason
        ? `${record.task}\n\n[阶段升级要求] ${record.pipeline.reason}`
        : record.task;
      host.appendMilestone(entry, "快层证据已收齐，自动接力至重推理层深度分析", "info", true);
      const ts = now();
      const heavyRecord: SupervisedWorkerRecord = {
        workerId: crypto.randomUUID(),
        conversationKey: record.conversationKey,
        connectorId: record.connectorId,
        actorId: record.actorId,
        role: record.role,
        runId: record.runId,
        tier: "heavy",
        mode: record.mode,
        status: "running",
        task: escalationPrompt,
        toolGroups: record.toolGroups,
        skills: record.skills,
        dependsOn: [],
        handoffFrom: record.workerId,
        milestones: [],
        startedAt: ts,
        updatedAt: ts,
      };
      host.deps.store.subagents.upsertTask(heavyRecord);
      host.launchWorker(heavyRecord, {
        archived: opts.archived,
        parentAgent: opts.parentAgent,
        sandboxPaths: opts.sandboxPaths,
        depth: opts.depth,
        maxToolCalls: opts.maxToolCalls,
        maxToolRounds: opts.maxToolRounds,
      });
      return;
    }

    if ((record.mode === "async" || record.mode === "verify_silent") && host.deps.onComplete) {
      await host.deps.onComplete(
        { ...record },
        entry.initialReply ? { initialReply: entry.initialReply } : undefined,
      );
    }
  } catch (error) {
    const ts = now();
    const scope = evidence.handoff(checkpoints.join("\n"));
    record.evidenceJson = JSON.stringify({
      recordIds: [...evidence.records].slice(-8),
      checkpoints: checkpoints.slice(-4),
      ...scope,
    });

    if (control.stopped === "pause") {
      record.status = "paused";
      if (checkpoints.length) record.output = checkpoints.join("\n");
      record.updatedAt = ts;
      host.deps.store.subagents.upsertTask(record);
      return;
    }

    if (control.stopped === "finalize") {
      record.status = "done";
      record.output =
        checkpoints.length > 0
          ? `[按已有阶段证据提前收尾]\n${checkpoints.join("\n")}`
          : "[按指令提前收尾；尚未产出阶段性文本发现，请参考已采集证据]";
      record.updatedAt = ts;
      record.endedAt = ts;
      host.deps.store.subagents.upsertTask(record);
      if (record.mode === "async" && host.deps.onComplete) {
        await host.deps.onComplete({ ...record });
      }
      return;
    }

    if (control.stopped === "destroy" || host.rootSignal.aborted) {
      record.status = host.rootSignal.aborted ? "interrupted" : "cancelled";
      record.updatedAt = ts;
      record.endedAt = ts;
      host.deps.store.subagents.upsertTask(record);
      return;
    }

    record.status = "failed";
    record.error =
      error instanceof ExecutionBudgetError
        ? error.message
        : error instanceof Error
          ? error.message
          : String(error);
    record.updatedAt = ts;
    record.endedAt = ts;
    host.deps.store.subagents.upsertTask(record);
    if ((record.mode === "async" || record.mode === "verify_silent") && host.deps.onComplete) {
      await host.deps.onComplete(
        { ...record },
        entry.initialReply ? { initialReply: entry.initialReply } : undefined,
      );
    }
  }
}
