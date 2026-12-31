import { now, type Role } from "@agent-platform/protocol";
import { delegationTemplates } from "@agent-platform/domains";
import type { ModelMessage } from "@agent-platform/models";
import type { SupervisedWorkerRecord } from "@agent-platform/store";
import {
  LazyToolRuntime,
  PayloadRefTable,
  ToolArtifactStore,
  ToolPolicyError,
  type ToolContext,
} from "@agent-platform/tools";
import type { ProgressTriggerReason } from "../runs/progress-state-machine.js";
import type { SteeringUrgency } from "../runs/steering.js";
import { formatLocalTime } from "./context.js";
import { createExecutionLedger } from "./execution-guardrails.js";
import type { MemoryService } from "./memory-service.js";
import { ExecutionBudgetError } from "./runner.js";
import {
  ProgressTriggerReasonEnum,
  SUPERVISOR_LIMITS,
  WorkerMode,
  WorkerStatus,
  WorkerTier,
} from "./supervisor-enums.js";
import {
  buildWorkerHandoffPayload,
  safeParseJson,
  type ActiveWorkerEntry,
  type LaunchWorkerOptions,
  type SubagentSupervisorDeps,
} from "./supervisor-types.js";
import { clampSubagentOutput } from "./tool-pipeline.js";
import {
  buildChildAgentDefinition,
  buildPriorResearchSnapshot,
  buildWorkerVolatileTail,
  createWorkerContextBuilder,
  filterCatalogByToolGroups,
  loadRequestedSkills,
} from "./worker-context-builder.js";
import { researchExcerpt } from "./research-session.js";

export interface SupervisedExecutorHost {
  deps: SubagentSupervisorDeps;
  rootSignal: AbortSignal;
  memoryService: MemoryService;
  lookupRecord(workerId: string): SupervisedWorkerRecord | undefined;
  hasDownstreamDependent(workerId: string): boolean;
  waitForDependency(
    depId: string,
    signal: AbortSignal,
  ): Promise<SupervisedWorkerRecord | undefined>;
  appendMilestone(
    entry: ActiveWorkerEntry,
    summary: string,
    urgency: SteeringUrgency,
    notifyUser: boolean,
    triggerReason?: ProgressTriggerReason,
  ): void;
  launchWorker(record: SupervisedWorkerRecord, opts: LaunchWorkerOptions): ActiveWorkerEntry;
  replaceBatchMember(batchId: string | undefined, oldWorkerId: string, newWorkerId: string): void;
  notifyWorkerComplete(
    entry: ActiveWorkerEntry,
    record: SupervisedWorkerRecord,
    deliverable: boolean,
  ): Promise<void>;
  saveWarmTranscript?(workerId: string, messages: readonly ModelMessage[] | undefined): void;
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
        await host.notifyWorkerComplete(entry, { ...record }, record.status === "failed");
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

    const hasWarmTranscript = Boolean(opts.priorState?.previousMessages?.length);
    const priorEvidence = opts.priorState?.previousEvidenceJson
      ? (safeParseJson(opts.priorState.previousEvidenceJson) as
          | { recordIds?: unknown }
          | undefined)
      : undefined;
    const priorRecordIds = Array.isArray(priorEvidence?.recordIds)
      ? priorEvidence.recordIds.filter((id): id is string => typeof id === "string")
      : [];
    const resumedPayload = opts.priorState
      ? {
          untrusted: true,
          sessionId: record.workerId,
          template: record.tier,
          rounds: [
            {
              task: researchExcerpt(opts.priorState.previousTask ?? record.task, 220),
              findings: [
                ...(opts.priorState.previousOutput
                  ? [researchExcerpt(opts.priorState.previousOutput, 900)]
                  : []),
                ...(opts.priorState.previousMilestones ?? [])
                  .filter((m) => !m.summary.startsWith("stage_check:"))
                  .slice(-3)
                  .map((m) => researchExcerpt(m.summary, 300)),
              ],
              recordIds: priorRecordIds,
            },
          ],
        }
      : undefined;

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

    const childDef = buildChildAgentDefinition({
      definition,
      childAllowedTools,
      budgetOverride: opts.budget,
    });

    const subagentMemoryCard = host.memoryService.buildSubagentCard(opts.archived, record.tier, [
      record.task,
    ]);
    const toolContext: ToolContext = {
      actorId: record.actorId,
      get role() {
        return host.deps.store.settings.roleFor(record.actorId);
      },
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
    const effectiveTasks = opts.batchTasks?.length ? opts.batchTasks : [record.task];
    const taskIndex = opts.taskIndex ?? 0;
    const priorResearchSnapshot = !opts.priorState
      ? buildPriorResearchSnapshot(host.deps.store, record.conversationKey, record.runId)
      : null;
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
      resumed: resumedPayload,
      handoff: handoffPayload,
      priorResearchSnapshot,
      effectiveTasks,
      checkpointsFor: () => checkpoints,
    })(taskIndex);

    const ledger = opts.ledger ?? createExecutionLedger();
    const artifacts = new ToolArtifactStore(record.runId);
    const readCache =
      host.deps.readCacheFor?.(record.conversationKey, role) ?? new Map<string, Promise<unknown>>();
    const refTable = new PayloadRefTable();
    const workerSkills = new Set<string>(guides.map((guide) => guide.name));

    let lastCheckedCheckpoints = 0;
    const recentToolSteps: string[] = [];
    const recentTargets: string[] = [];
    const syncLiveEvidence = () => {
      const scope = evidence.handoff();
      record.evidenceJson = JSON.stringify({
        recordIds: [...evidence.records].slice(-8),
        checkpoints: checkpoints.slice(-4),
        recentSteps: recentToolSteps.slice(-6),
        ...(recentTargets.length ? { recentTargets: recentTargets.slice(-4) } : {}),
        ...scope,
      });
    };
    const workerTrace = (stage: string, detail: string) => {
      if (record.mode === WorkerMode.Sync) {
        opts.trace?.(stage, detail);
      }
      if (stage !== "tool.end" || record.mode !== "async" || control.signal.aborted) return;
      try {
        const parsed = JSON.parse(detail) as {
          name?: string;
          state?: string;
          target?: string;
          summary?: string;
        };
        if (parsed.state !== "done") return;
        const toolName = typeof parsed.name === "string" ? parsed.name : "";
        if (!toolName || toolName === "tool_exec" || toolName === "research_checkpoint") return;
        recentToolSteps.push(toolName);
        if (recentToolSteps.length > 12) recentToolSteps.shift();
        const candidateTarget =
          typeof parsed.target === "string" && parsed.target.trim()
            ? parsed.target.trim().slice(0, 80)
            : undefined;
        if (candidateTarget && !recentTargets.includes(candidateTarget)) {
          recentTargets.push(candidateTarget);
          if (recentTargets.length > 8) recentTargets.shift();
        }
      } catch {
        return;
      }
      syncLiveEvidence();
      if (checkpoints.length > lastCheckedCheckpoints) {
        lastCheckedCheckpoints = checkpoints.length;
        host.appendMilestone(
          entry,
          `stage_check: reason=major_progress; checkpoints=${checkpoints.length}`,
          "info",
          true,
          "major_progress",
        );
      }
    };

    // Lightweight adaptive long-wait watchdog for stateless IM connectors (e.g. QQ).
    // Starts for both `async` and `sync` (which may auto-promote to `async` mid-flight);
    // gates dynamically on `record.mode === "async"` inside the tick.
    const waitTimer =
      record.mode === WorkerMode.Async || record.mode === WorkerMode.Sync
        ? setInterval(() => {
            if (
              record.mode !== WorkerMode.Async ||
              control.signal.aborted ||
              host.rootSignal.aborted
            ) {
              return;
            }
            syncLiveEvidence();
            host.appendMilestone(
              entry,
              `stage_check: reason=long_wait; checkpoints=${checkpoints.length}`,
              "info",
              true,
              ProgressTriggerReasonEnum.LongWait,
            );
          }, SUPERVISOR_LIMITS.workerWatchdogTickMs)
        : null;
    waitTimer?.unref?.();

    // Pass the exact prior wire messages directly so `runner.ts` appends the new follow-up
    // `record.task` once at `activeUserIndex = previousMessages.length`, keeping messages[0..N-1]
    // byte-identical for warm KV cache hits.
    const warmMessages = hasWarmTranscript ? [...opts.priorState!.previousMessages!] : undefined;

    const result = await host.deps.runner
      .run(
        childDef,
        {
          input: record.task,
          ...(opts.priorState?.previousRunId
            ? { resumedFromRunId: opts.priorState.previousRunId }
            : {}),
          ...(warmMessages ? { messages: warmMessages } : {}),
          get context() {
            return contextBuilder();
          },
          volatileTail: buildWorkerVolatileTail({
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
              ...(opts.priorState?.previousSkills?.length
                ? { resumeSkills: [...opts.priorState.previousSkills] }
                : {}),
              checkpoints,
              control,
              evidence,
              workerSkills,
            },
            { ledger, id: opts.parentNodeId ?? null, artifacts, readCache, refTable },
          ),
        },
        workerTrace,
      )
      .finally(() => {
        if (waitTimer) clearInterval(waitTimer);
      });

    host.saveWarmTranscript?.(record.workerId, result.finalMessages);

    const expandedOutput = clampSubagentOutput(refTable.expandText(result.output));
    const scope = evidence.handoff(expandedOutput);
    record.output = expandedOutput;
    record.skills = [...new Set([...record.skills, ...workerSkills])].slice(-12);
    record.evidenceJson = JSON.stringify({
      recordIds: [...evidence.records].slice(-8),
      checkpoints: checkpoints.slice(-4),
      ...scope,
    });
    record.status = WorkerStatus.Done;
    record.updatedAt = now();
    record.endedAt = record.updatedAt;
    host.deps.store.subagents.upsertTask(record);

    if (
      record.tier === WorkerTier.Fast &&
      record.pipeline?.escalateTo === WorkerTier.Heavy &&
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
        tier: WorkerTier.Heavy,
        mode: record.mode,
        status: WorkerStatus.Running,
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
      host.replaceBatchMember(entry.batchId, record.workerId, heavyRecord.workerId);
      host.launchWorker(heavyRecord, {
        archived: opts.archived,
        parentAgent: opts.parentAgent,
        sandboxPaths: opts.sandboxPaths,
        batchId: entry.batchId,
        budget: opts.budget,
      });
      return;
    }

    // Intermediate fan-in workers feed their downstream `dependsOn` join worker instead of
    // firing premature `[subagent_event:complete]` final replies to the user.
    const fedDownstream =
      record.status === WorkerStatus.Done && host.hasDownstreamDependent(record.workerId);
    const deliverable =
      !fedDownstream &&
      !entry.inlineConsumed &&
      (record.mode === WorkerMode.Async || record.mode === WorkerMode.VerifySilent);
    await host.notifyWorkerComplete(entry, { ...record }, deliverable);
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
      await host.notifyWorkerComplete(entry, { ...record }, false);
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
      await host.notifyWorkerComplete(
        entry,
        { ...record },
        !entry.inlineConsumed && record.mode === "async",
      );
      return;
    }

    if (control.stopped === "destroy" || host.rootSignal.aborted) {
      record.status = host.rootSignal.aborted ? "interrupted" : "cancelled";
      record.updatedAt = ts;
      record.endedAt = ts;
      host.deps.store.subagents.upsertTask(record);
      await host.notifyWorkerComplete(entry, { ...record }, false);
      return;
    }

    record.status = "failed";
    record.error =
      error instanceof ExecutionBudgetError
        ? error.message
        : error instanceof Error
          ? error.message
          : String(error);
    if (error instanceof ToolPolicyError || error instanceof ExecutionBudgetError) {
      entry.fatalError = error;
    }
    record.updatedAt = ts;
    record.endedAt = ts;
    host.deps.store.subagents.upsertTask(record);
    await host.notifyWorkerComplete(
      entry,
      { ...record },
      !entry.inlineConsumed && (record.mode === "async" || record.mode === "verify_silent"),
    );
  }
}
