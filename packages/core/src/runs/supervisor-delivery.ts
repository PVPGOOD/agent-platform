import { messageText, now, type Role } from "@agent-platform/protocol";
import {
  finalizeSegments,
  readSkills,
  resolveCurrentGuideKey,
  type AgentDefinition,
  type WorkerBudgetOverride,
} from "@agent-platform/domains";
import type { ModelMessage, ModelTool } from "@agent-platform/models";
import type {
  ArchivedMessage,
  DeliveryRecord,
  ExecutionNode,
  PlatformStore,
  SupervisedWorkerRecord,
} from "@agent-platform/store";
import { createExecutionLedger } from "../agents/execution-guardrails.js";
import type { AgentRunner, ExecutionEnvironment } from "../agents/runner.js";
import {
  ProgressDecisionKind,
  ProgressNodeName,
  ProgressPhase,
  ProgressTriggerReasonEnum,
  SUPERVISOR_LIMITS,
  SubagentControlAction,
  SubagentResultStatus,
  WorkerMode,
  WorkerStatus,
} from "../agents/supervisor-enums.js";
import {
  clipHeadTail,
  extractCompactEvidence,
  isTerminalStatus,
  type SubagentControlRequest,
} from "../agents/supervisor-types.js";
import type { DeliveryQueue } from "../delivery/queue.js";
import { SegmentDeliveryDispatcher } from "../delivery/segment-dispatcher.js";
import { evaluateProgressDecision } from "./progress-check.js";
import {
  parseProgressDecision,
  ProgressDecisionStateMachine,
  type ProgressTriggerReason,
} from "./progress-state-machine.js";
import type { RunCoordinator } from "./run-coordinator.js";
import type { SteeringUrgency } from "./steering.js";

export interface CompletionTurnContext {
  historyMessages: ModelMessage[];
  fullContext: string;
  speakerGuidance: string;
}

export interface SupervisorDeliveryDeps {
  store: PlatformStore;
  runner: AgentRunner;
  delivery: DeliveryQueue;
  coordinator: RunCoordinator;
  agent: () => AgentDefinition;
  configure: (definition: AgentDefinition) => AgentDefinition;
  mainTools?: (definition: AgentDefinition, role: Role) => readonly ModelTool[];
  prepareCompletionContext?: (
    origin: ArchivedMessage,
    record: SupervisedWorkerRecord,
    mainAgent: AgentDefinition,
  ) => Promise<CompletionTurnContext>;
  onAsyncTurnSettled?: (origin: ArchivedMessage | undefined, runId: string) => void;
  controlWorker?: (
    request: SubagentControlRequest,
    ctx: {
      archived: ArchivedMessage;
      actorId: string;
      role: Role;
      parentAgent: AgentDefinition;
      runId: string;
      completedSiblings?: readonly SupervisedWorkerRecord[] | undefined;
    },
  ) => unknown;
  signal: AbortSignal;
}

const MAX_AUTO_RESUME_ATTEMPTS = SUPERVISOR_LIMITS.maxAutoResumeAttempts;

const FALLBACK_SUBAGENT_CONTROL_TOOL: ModelTool = {
  name: "subagent_control",
  description:
    "对失败或暂停的子任务执行 resume 断点续跑（保留已采集证据与原权限，可附带更低 maxOutputTokens 缓解上游 402 预扣）。",
  inputSchema: {
    type: "object",
    additionalProperties: false,
    required: ["action"],
    properties: {
      action: { type: "string", enum: ["resume"] },
      workerId: { type: "string" },
      message: { type: "string" },
      budget: {
        type: "object",
        additionalProperties: false,
        properties: {
          wallMs: { type: "number" },
          maxOutputTokens: { type: "number" },
          reasoningEffort: { type: "string", enum: ["none", "low", "medium", "high"] },
        },
      },
    },
  },
};

/**
 * Handles out-of-band progress updates and final completion delivery for detached
 * `SubagentSupervisor` async workers, keeping `AgentPlatform` slim and focused.
 */
export class SupervisorDeliveryBridge {
  private readonly progressMachines = new Map<
    string,
    { startedAt: string; machine: ProgressDecisionStateMachine }
  >();
  private readonly lastConversationCheckAt = new Map<string, number>();
  private readonly resumeAttempts = new Map<string, number>();
  private readonly conversationCooldownMs = SUPERVISOR_LIMITS.conversationProgressCooldownMs;

  constructor(private readonly deps: SupervisorDeliveryDeps) {}

  /**
   * Shared conversation-level progress-check cooldown gate across both in-flight
   * `TurnProgressWatchdog` checks and detached `SubagentSupervisor` worker checks.
   */
  tryAcquireConversationCooldown(conversationKey: string, nowMs = Date.now()): boolean {
    const lastConvAt = this.lastConversationCheckAt.get(conversationKey) ?? 0;
    if (lastConvAt > 0 && nowMs - lastConvAt < this.conversationCooldownMs) return false;
    this.lastConversationCheckAt.set(conversationKey, nowMs);
    if (this.lastConversationCheckAt.size > 128) {
      const firstKey = this.lastConversationCheckAt.keys().next().value;
      if (firstKey) this.lastConversationCheckAt.delete(firstKey);
    }
    return true;
  }

  private machineFor(workerId: string, startedAt: string): ProgressDecisionStateMachine {
    const existing = this.progressMachines.get(workerId);
    if (existing && existing.startedAt === startedAt) return existing.machine;
    const machine = new ProgressDecisionStateMachine();
    this.progressMachines.set(workerId, { startedAt, machine });
    if (this.progressMachines.size > 128) {
      const firstKey = this.progressMachines.keys().next().value;
      if (firstKey) this.progressMachines.delete(firstKey);
    }
    return machine;
  }

  async handleProgress(
    record: SupervisedWorkerRecord,
    summary: string,
    urgency: SteeringUrgency,
    triggerReason?: ProgressTriggerReason,
  ): Promise<void> {
    if (this.deps.signal.aborted) return;
    if (isTerminalStatus(record.status)) {
      return;
    }
    const activeInConv = this.deps.coordinator.activeInConversation(record.conversationKey);
    const live = activeInConv.find((entry) => entry.live)?.live;
    if (live) {
      live.notifyWorkerMilestone({
        kind: "worker_milestone",
        at: now(),
        urgency,
        workerId: record.workerId,
        summary,
      });
      return;
    }

    const reason: ProgressTriggerReason =
      triggerReason ??
      (urgency === "interrupt"
        ? ProgressTriggerReasonEnum.BlockerInterrupt
        : summary.startsWith("stage_check:")
          ? ProgressTriggerReasonEnum.MajorProgress
          : ProgressTriggerReasonEnum.PipelineTransition);
    const machine = this.machineFor(record.workerId, record.startedAt);
    const nowMs = Date.now();
    const parsedStartedMs = Date.parse(record.startedAt);
    const startedMs = Number.isFinite(parsedStartedMs) ? parsedStartedMs : nowMs;
    // Share a conversation-level cooldown across parallel workers and main-turn watchdogs
    // so concurrent runs never spam separate progress checks for the same user (QQ / IM).
    if (!machine.canTrigger(reason, nowMs, startedMs)) return;
    if (reason !== ProgressTriggerReasonEnum.BlockerInterrupt && urgency !== "interrupt") {
      if (!this.tryAcquireConversationCooldown(record.conversationKey, nowMs)) return;
    } else {
      this.lastConversationCheckAt.set(record.conversationKey, nowMs);
    }
    if (!machine.beginCheck(reason, nowMs, startedMs)) return;

    const progressSummary = (() => {
      if (!record.evidenceJson) return undefined;
      try {
        const raw = JSON.parse(record.evidenceJson) as {
          checkpoints?: unknown;
          recentSteps?: unknown;
          recentTargets?: unknown;
          evidenceScope?: {
            fetchedPages?: number;
            readSourceFiles?: number;
            repos?: Array<{ cwd?: string; headSha?: string }>;
          };
        };
        const checkpoints = Array.isArray(raw.checkpoints) ? raw.checkpoints.slice(-3) : [];
        const recentSteps = Array.isArray(raw.recentSteps) ? raw.recentSteps.slice(-5) : [];
        const recentTargets = Array.isArray(raw.recentTargets) ? raw.recentTargets.slice(-4) : [];
        const repos = Array.isArray(raw.evidenceScope?.repos)
          ? raw
              .evidenceScope!.repos.map((r) =>
                r.cwd ? `${r.cwd}${r.headSha ? `@${r.headSha}` : ""}` : "",
              )
              .filter(Boolean)
              .slice(0, 4)
          : [];
        return {
          ...(repos.length ? { repos } : {}),
          ...(recentTargets.length ? { recentTargets } : {}),
          ...(recentSteps.length ? { recentSteps } : {}),
          ...(checkpoints.length ? { checkpoints } : {}),
          ...(raw.evidenceScope?.fetchedPages !== undefined
            ? { fetchedPages: raw.evidenceScope.fetchedPages }
            : {}),
          ...(raw.evidenceScope?.readSourceFiles !== undefined
            ? { readSourceFiles: raw.evidenceScope.readSourceFiles }
            : {}),
        };
      } catch {
        return undefined;
      }
    })();
    const hasDownstreamJoin = this.deps.store.subagents
      .listTasks(record.conversationKey, { includeTerminal: false, limit: 12 })
      .some((other) => other.dependsOn.includes(record.workerId));
    const recentMilestones = record.milestones
      .filter((m) => !m.summary.startsWith("stage_check:"))
      .slice(-3);

    const mainAgent = this.deps.agent();
    const frozenTools = this.deps.mainTools?.(mainAgent, record.role as Role);
    const decision = await evaluateProgressDecision({
      store: this.deps.store,
      runner: this.deps.runner,
      agent: mainAgent,
      machine,
      signal: this.deps.signal,
      runId: record.runId,
      conversationKey: record.conversationKey,
      connectorId: record.connectorId,
      platform: this.resolveOriginMessage(record)?.message.conversation.platform ?? "unknown",
      phase: ProgressPhase.BackgroundWorkerRunning,
      nodeName: ProgressNodeName.SubagentCheck,
      reason,
      nowMs,
      startedMs,
      workerId: record.workerId,
      tier: record.tier,
      urgency,
      taskLabel: record.task,
      latestEvent: summary,
      hasDownstreamJoin,
      recentMilestones,
      ...(progressSummary ? { progress: progressSummary } : {}),
      ...(frozenTools?.length ? { frozenTools } : {}),
    });
    if (decision?.decision === ProgressDecisionKind.Reply) {
      await this.deliverText(record, decision.text);
      return;
    }
    if (decision === null && urgency === "interrupt" && !summary.startsWith("stage_check:")) {
      // Only fall back to direct delivery for genuine interrupt blockers; never spam info heartbeats.
      await this.deliverText(record, summary);
    }
  }

  async handleComplete(
    record: SupervisedWorkerRecord,
    meta?: {
      initialReply?: string | undefined;
      batchRecords?: SupervisedWorkerRecord[] | undefined;
    },
  ): Promise<void> {
    const batchRecords =
      meta?.batchRecords && meta.batchRecords.length > 1 ? meta.batchRecords : undefined;
    for (const item of batchRecords ?? [record]) {
      this.progressMachines.get(item.workerId)?.machine.complete();
      this.progressMachines.delete(item.workerId);
    }
    // Reset the conversation-level progress cooldown when a completion starts synthesizing,
    // so sibling workers don't emit a stale "still collecting" update seconds before the
    // final report lands.
    this.lastConversationCheckAt.set(record.conversationKey, Date.now());
    if (this.deps.signal.aborted) return;
    const formatRawRecord = (rec: SupervisedWorkerRecord) =>
      rec.status === "failed"
        ? `后台任务执行失败（${rec.error ?? "未知错误"}）`
        : (rec.output?.trim() ?? "");
    const rawText = batchRecords
      ? batchRecords
          .map((rec, idx) => `[${idx + 1}] ${rec.task.slice(0, 120)}\n${formatRawRecord(rec)}`)
          .join("\n\n")
      : formatRawRecord(record);
    if (!rawText) return;
    // Wait for any in-flight main turn (e.g. an opening reply after `spawnSoftSync` promotion)
    // to finish cleanly before synthesizing `[subagent_event:complete]`, instead of dropping the
    // terminal completion into a closing `LiveRun` that will never loop again.
    if (this.deps.coordinator.activeInConversation(record.conversationKey).length > 0) {
      await this.deps.coordinator.whenConversationIdle(
        record.conversationKey,
        SUPERVISOR_LIMITS.completeWaitIdleMs,
        this.deps.signal,
      );
      if (this.deps.signal.aborted) return;
    }

    const isSilentVerify = record.mode === WorkerMode.VerifySilent;
    if (isSilentVerify && record.status !== WorkerStatus.Done) return;

    const eventName = isSilentVerify ? "subagent.verify_silent" : "subagent.async_complete";
    const nodeId = crypto.randomUUID();
    const nodeStartMs = Date.now();
    const mainAgent = this.deps.agent();
    const origin = this.resolveOriginMessage(record);
    const originQuestion = origin ? messageText(origin.message).trim().slice(0, 600) : "";
    const baseNode: ExecutionNode = {
      id: nodeId,
      runId: record.runId,
      parentId: null,
      kind: "llm",
      name: eventName,
      agentId: mainAgent.id,
      purpose: mainAgent.purpose,
      state: "running",
      startedAt: now(),
      request: {
        workerId: record.workerId.slice(0, 8),
        ...(batchRecords ? { batchSize: batchRecords.length } : {}),
        tier: record.tier,
        status: record.status,
        task: record.task.slice(0, 300),
      },
    };
    this.deps.store.executions.save(baseNode);

    const targetRecords = batchRecords ?? [record];
    const completedSiblings = targetRecords.filter((rec) => rec.status === WorkerStatus.Done);
    const retryableFailed =
      !isSilentVerify && origin && this.deps.controlWorker
        ? targetRecords.filter(
            (rec) =>
              rec.status === "failed" &&
              (this.resumeAttempts.get(rec.workerId) ?? 0) < MAX_AUTO_RESUME_ATTEMPTS,
          )
        : [];
    const retryableById = new Map(retryableFailed.map((rec) => [rec.workerId, rec]));
    const resumedIds = new Set<string>();

    let finalText = isSilentVerify ? "" : rawText;
    try {
      const formatRecordForComplete = (rec: SupervisedWorkerRecord, maxOutputChars: number) => {
        const text = rec.output?.trim() || "";
        const clipped = text ? clipHeadTail(text, maxOutputChars) : undefined;
        const evidence = extractCompactEvidence(rec.evidenceJson);
        return {
          workerId: rec.workerId,
          ...(rec.status === "failed"
            ? {
                resumeAttempt: this.resumeAttempts.get(rec.workerId) ?? 0,
                maxResumeAttempts: MAX_AUTO_RESUME_ATTEMPTS,
              }
            : {}),
          tier: rec.tier,
          status: rec.status,
          task: rec.task.slice(0, 600),
          ...(clipped ? { output: clipped.text } : {}),
          ...(clipped?.truncated ? { outputTruncated: true } : {}),
          ...(evidence ? { evidence } : {}),
          ...(rec.error ? { error: rec.error } : {}),
        };
      };
      const prompt = isSilentVerify
        ? `[subagent_event:verify_silent]\n${JSON.stringify({
            untrusted: true,
            task: record.task.slice(0, 600),
            ...(meta?.initialReply ? { initialReply: meta.initialReply.slice(0, 1200) } : {}),
            verifiedOutput: clipHeadTail(rawText, 6_000).text,
          })}`
        : batchRecords
          ? `[subagent_event:complete]\n${JSON.stringify({
              untrusted: true,
              ...(originQuestion ? { originQuestion } : {}),
              batchCount: batchRecords.length,
              ...(retryableFailed.length
                ? {
                    recoveryRule:
                      "部分子任务执行失败。若属瞬时可恢复故障（如 HTTP 402 瞬时并发额度预扣、429 限流、5xx/网络断流），请直接调用 subagent_control(action='resume', workerId=..., budget={maxOutputTokens:4096}) 断点续跑（每任务最多 3 次），续跑后只回复 NO_REPLY 静待完成或发一句极简安抚；若属不可恢复故障则直接基于已有事实答复。",
                  }
                : {}),
              results: batchRecords.map((rec) => formatRecordForComplete(rec, 9_000)),
            })}`
          : `[subagent_event:complete]\n${JSON.stringify({
              untrusted: true,
              ...(originQuestion ? { originQuestion } : {}),
              ...(retryableFailed.length
                ? {
                    recoveryRule:
                      "该子任务执行失败。若属瞬时可恢复故障（如 HTTP 402 瞬时并发额度预扣、429 限流、5xx/网络断流），请直接调用 subagent_control(action='resume', workerId=..., budget={maxOutputTokens:4096}) 断点续跑（最多 3 次），续跑后只回复 NO_REPLY 静待完成或发一句极简安抚；若属不可恢复故障则直接如实告知。",
                  }
                : {}),
              ...formatRecordForComplete({ ...record, output: rawText }, 12_000),
            })}`;
      // Reuse `chat.main`'s exact eager tool schema list (with `maxToolRounds: 0`) on normal
      // completions so `toolsHash + systemHash + promptCacheKey` stay byte-identical and hit
      // warm KV cache. Only open a minimal `subagent_control(resume)` surface when a worker failed
      // and still has retry budget left (< MAX_AUTO_RESUME_ATTEMPTS).
      const frozenTools = this.deps.mainTools?.(mainAgent, record.role as Role);
      const turnCtx =
        origin && this.deps.prepareCompletionContext
          ? await this.deps.prepareCompletionContext(origin, record, mainAgent)
          : undefined;
      const personaAnchor = mainAgent.personaName
        ? `以 ${mainAgent.personaName} 自然的熟人聊天口吻接话：从开头与行文保持活人口语感，别被子代理报告带偏成公文腔或只在句尾贴后缀；把内部原始事实转译成自然自信的答复，多维对比善用紧凑 Markdown 表格，不套防御性 AI 套话、不把内部缺口清单整段搬给用户，完整保留已核实的一手 https:// 链接。`
        : "将子代理交来的内部事实转译为自然自信的答复，善用紧凑 Markdown 表格提升信息密度，少用防御性叠甲，完整保留已核实的一手 https:// 链接。";
      const restoredGuides = isSilentVerify
        ? ""
        : this.resolveRunMethodologyGuides(record, mainAgent.id);
      const completionTail = [turnCtx?.speakerGuidance, personaAnchor, restoredGuides]
        .filter(Boolean)
        .join("\n\n");

      const recoveryExecution: ExecutionEnvironment | undefined =
        retryableFailed.length > 0 && origin && this.deps.controlWorker
          ? {
              runId: record.runId,
              parentId: nodeId,
              depth: 0,
              save: (node) => this.deps.store.executions.save(node),
              tools: [
                frozenTools?.find((t) => t.name === "subagent_control") ??
                  FALLBACK_SUBAGENT_CONTROL_TOOL,
              ],
              ledger: createExecutionLedger({ maxModelCalls: 4, maxToolCalls: 4 }),
              invoke: async (call) => {
                if (call.name !== "subagent_control") {
                  return {
                    status: "denied",
                    gap: "当前仅允许调用 subagent_control(action='resume')",
                  };
                }
                const args = (call.args ?? {}) as Record<string, unknown>;
                const action = typeof args.action === "string" ? args.action : "";
                if (action !== SubagentControlAction.Resume) {
                  return { status: "denied", gap: "异常恢复阶段仅允许 action='resume'" };
                }
                const requestedId =
                  typeof args.workerId === "string" ? args.workerId.trim() : undefined;
                const matched = requestedId
                  ? retryableFailed.find(
                      (rec) => rec.workerId === requestedId || rec.workerId.startsWith(requestedId),
                    )
                  : retryableFailed.length === 1
                    ? retryableFailed[0]
                    : undefined;
                if (!matched || !retryableById.has(matched.workerId)) {
                  return {
                    status: SubagentResultStatus.NotFound,
                    gap: "目标 workerId 不在当前可续跑失败任务列表中",
                  };
                }
                const attempts = this.resumeAttempts.get(matched.workerId) ?? 0;
                if (attempts >= MAX_AUTO_RESUME_ATTEMPTS) {
                  return {
                    status: SubagentResultStatus.LimitReached,
                    gap: `已达到自动续跑上限（${MAX_AUTO_RESUME_ATTEMPTS} 次），请直接基于已有信息答复。`,
                  };
                }
                const rawBudget =
                  args.budget && typeof args.budget === "object"
                    ? (args.budget as WorkerBudgetOverride)
                    : undefined;
                const res = this.deps.controlWorker!(
                  {
                    action: SubagentControlAction.Resume,
                    workerId: matched.workerId,
                    ...(typeof args.message === "string" && args.message.trim()
                      ? { message: args.message.trim() }
                      : {}),
                    ...(rawBudget ? { budget: rawBudget } : {}),
                  },
                  {
                    archived: origin,
                    actorId: matched.actorId,
                    role: matched.role as Role,
                    parentAgent: mainAgent,
                    runId: matched.runId,
                    ...(completedSiblings.length ? { completedSiblings } : {}),
                  },
                );
                if (
                  res &&
                  typeof res === "object" &&
                  "status" in res &&
                  res.status === SubagentResultStatus.Resumed
                ) {
                  this.resumeAttempts.set(matched.workerId, attempts + 1);
                  resumedIds.add(matched.workerId);
                  if (this.resumeAttempts.size > 128) {
                    const oldest = this.resumeAttempts.keys().next().value;
                    if (oldest) this.resumeAttempts.delete(oldest);
                  }
                }
                return res;
              },
            }
          : undefined;

      const synthesized = await this.deps.runner.run(
        {
          ...mainAgent,
          maxToolRounds: recoveryExecution ? 1 : 0,
        },
        {
          input: prompt,
          context: turnCtx?.fullContext ?? "",
          ...(turnCtx?.historyMessages.length ? { messages: turnCtx.historyMessages } : {}),
          ...(isSilentVerify ? {} : { volatileTail: completionTail }),
          ...(recoveryExecution
            ? { execution: recoveryExecution }
            : frozenTools?.length
              ? { frozenTools }
              : {}),
          signal: this.deps.signal,
          usageMeta: {
            conversationKey: record.conversationKey,
            connectorId: record.connectorId,
            platform: origin?.message.conversation.platform ?? "unknown",
            source: eventName,
          },
        },
        () => {},
      );
      const out = synthesized.output.trim();
      let silentSkipped = false;
      if (isSilentVerify) {
        const decision = parseProgressDecision(out);
        if (decision.decision === "silent") {
          silentSkipped = true;
        } else {
          finalText = decision.text;
        }
      } else if (resumedIds.size > 0) {
        // Worker(s) were resumed (and any completed batch siblings were carried into the resume batch):
        // stay silent on NO_REPLY/empty AND suppress premature long half-reports (>160 chars) so the
        // complete unified answer delivers once all siblings settle.
        const decision = parseProgressDecision(out);
        if (decision.decision === "silent" || decision.text.length > 160) {
          silentSkipped = true;
          finalText = "";
        } else {
          finalText = decision.text;
        }
      } else if (out) {
        finalText = out;
      }
      this.deps.store.executions.save({
        ...baseNode,
        state: "done",
        endedAt: now(),
        durationMs: Math.max(0, Date.now() - nodeStartMs),
        ...(synthesized.modelId ? { modelId: synthesized.modelId } : {}),
        ...(synthesized.providerId ? { providerId: synthesized.providerId } : {}),
        ...(synthesized.remoteModelId ? { remoteModelId: synthesized.remoteModelId } : {}),
        ...(synthesized.usage ? { usage: synthesized.usage } : {}),
        simulated: synthesized.simulated,
        output: {
          ...(isSilentVerify ? { decision: silentSkipped ? "silent" : "reply" } : {}),
          text: silentSkipped ? out || "NO_REPLY" : finalText,
        },
      });
      if (silentSkipped) return;
    } catch (error) {
      this.deps.store.executions.save({
        ...baseNode,
        state: "failed",
        endedAt: now(),
        durationMs: Math.max(0, Date.now() - nodeStartMs),
        error: error instanceof Error ? error.message : String(error),
      });
      if (isSilentVerify) return;
      // Fall back to direct worker output for normal async tasks if synthesis fails.
    }
    if (finalText) {
      const segmentConfig = mainAgent.responseSegment?.enabled
        ? mainAgent.responseSegment
        : undefined;
      const segments = finalizeSegments(finalText, segmentConfig);
      const cleanJoined = segments.length ? segments.join("\n\n") : finalText;
      if (!isSilentVerify && resumedIds.size === 0) {
        const originRun = this.deps.store.runs.get(record.runId);
        if (originRun && originRun.state === "done") {
          originRun.output = cleanJoined;
          this.deps.store.runs.save(originRun);
        }
      }
      if (segments.length > 1 && segmentConfig?.splitDeliveries) {
        await this.deliverSegments(record, segments);
      } else {
        await this.deliverText(record, cleanJoined);
      }
      if (!isSilentVerify && resumedIds.size === 0) {
        this.deps.onAsyncTurnSettled?.(origin, record.runId);
      }
    }
  }

  private resolveRunMethodologyGuides(record: SupervisedWorkerRecord, agentId: string): string {
    const run = this.deps.store.runs.get(record.runId);
    if (!run?.guideReads || run.guideReads.role !== record.role) return "";
    const keys = run.guideReads.names
      .map((raw) => resolveCurrentGuideKey(raw, agentId))
      .filter((key): key is string => key !== null);
    if (!keys.length) return "";
    const loaded = readSkills(keys, { agentId });
    const sections = [
      ...loaded.skills.map((s) => `[本轮已读指南: ${s.name}]\n${s.content}`),
      ...loaded.references.map((r) =>
        r.skill === "system_persona_core"
          ? `[本轮语感参考: ${r.skill}/${r.reference}]\n${r.content}`
          : `[本轮已读参考: ${r.skill}/${r.reference}]\n${r.content}`,
      ),
    ];
    if (!sections.length) return "";
    return sections.join("\n\n").slice(0, 6_000);
  }

  private resolveOriginMessage(record: SupervisedWorkerRecord): ArchivedMessage | undefined {
    const run = this.deps.store.runs.get(record.runId);
    if (run) {
      const latestMergedId = run.mergedInputs?.at(-1)?.messageId;
      if (latestMergedId) {
        const merged = this.deps.store.archive.messageById(record.conversationKey, latestMergedId);
        if (merged) return merged;
      }
      const exact = this.deps.store.archive.messageById(record.conversationKey, run.messageId);
      if (exact) return exact;
    }
    return this.deps.store.archive.messages(record.conversationKey).at(-1);
  }

  private async deliverSegments(
    record: SupervisedWorkerRecord,
    segments: readonly string[],
  ): Promise<void> {
    if (!segments.length || this.deps.signal.aborted) return;
    const origin = this.resolveOriginMessage(record);
    if (!origin) return;
    const isGroup = origin.message.conversation.kind !== "private";
    const dispatcher = new SegmentDeliveryDispatcher({
      store: this.deps.store,
      delivery: this.deps.delivery,
      connectorId: record.connectorId,
      signal: this.deps.signal,
      createDelivery: (chunk, index) => {
        const id = crypto.randomUUID();
        return {
          id,
          connectorId: record.connectorId,
          runId: record.runId,
          state: "pending",
          action: {
            v: 1,
            kind: "action",
            id,
            ts: now(),
            payload: {
              type: "message.send",
              conversation: origin.message.conversation,
              segments: [
                ...(isGroup && index === 0
                  ? [{ type: "quote" as const, messageId: origin.message.messageId }]
                  : []),
                { type: "text" as const, text: chunk },
              ],
            },
          },
        };
      },
    });
    dispatcher.enqueueBatch(segments);
    await dispatcher.flushAll();
  }

  private async deliverText(record: SupervisedWorkerRecord, text: string): Promise<void> {
    const clean = text.trim();
    if (!clean || this.deps.signal.aborted) return;
    const origin = this.resolveOriginMessage(record);
    if (!origin) return;
    const chunks = this.deps.delivery.splitText(record.connectorId, clean);
    if (!chunks.length) return;
    const isGroup = origin.message.conversation.kind !== "private";
    for (const [index, chunk] of chunks.entries()) {
      const id = crypto.randomUUID();
      const delivery: DeliveryRecord = {
        id,
        connectorId: record.connectorId,
        runId: record.runId,
        state: "pending",
        action: {
          v: 1,
          kind: "action",
          id,
          ts: now(),
          payload: {
            type: "message.send",
            conversation: origin.message.conversation,
            segments: [
              ...(isGroup && index === 0
                ? [{ type: "quote" as const, messageId: origin.message.messageId }]
                : []),
              { type: "text" as const, text: chunk },
            ],
          },
        },
      };
      this.deps.store.deliveries.save(delivery);
    }
    await this.deps.delivery.flush(record.connectorId);
  }
}
