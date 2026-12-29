import { messageText, now, type Role } from "@agent-platform/protocol";
import {
  readSkills,
  resolveCurrentGuideKey,
  type AgentDefinition,
  type WorkerBudgetOverride,
} from "@agent-platform/domains";
import type { ModelTool } from "@agent-platform/models";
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
  clipHeadTail,
  extractCompactEvidence,
  type SubagentControlRequest,
} from "../agents/supervisor-types.js";
import type { DeliveryQueue } from "../delivery/queue.js";
import {
  parseProgressDecision,
  ProgressDecisionStateMachine,
  type ProgressTriggerReason,
} from "./progress-state-machine.js";
import type { RunCoordinator } from "./run-coordinator.js";
import type { SteeringUrgency } from "./steering.js";

export interface SupervisorDeliveryDeps {
  store: PlatformStore;
  runner: AgentRunner;
  delivery: DeliveryQueue;
  coordinator: RunCoordinator;
  agent: () => AgentDefinition;
  configure: (definition: AgentDefinition) => AgentDefinition;
  mainTools?: (definition: AgentDefinition, role: Role) => readonly ModelTool[];
  controlWorker?: (
    request: SubagentControlRequest,
    ctx: {
      archived: ArchivedMessage;
      actorId: string;
      role: Role;
      parentAgent: AgentDefinition;
      runId: string;
    },
  ) => unknown;
  signal: AbortSignal;
}

const MAX_AUTO_RESUME_ATTEMPTS = 3;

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
  private readonly conversationCooldownMs = 25_000;

  constructor(private readonly deps: SupervisorDeliveryDeps) {}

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
    if (
      record.status === "done" ||
      record.status === "failed" ||
      record.status === "cancelled" ||
      record.status === "interrupted"
    ) {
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
        ? "blocker_interrupt"
        : summary.startsWith("stage_check:")
          ? "major_progress"
          : "pipeline_transition");
    const machine = this.machineFor(record.workerId, record.startedAt);
    const nowMs = Date.now();
    const parsedStartedMs = Date.parse(record.startedAt);
    const startedMs = Number.isFinite(parsedStartedMs) ? parsedStartedMs : nowMs;
    // Share a conversation-level cooldown across parallel workers so N concurrent
    // workers do not spam N separate progress checks for the same user (QQ / IM).
    if (reason !== "blocker_interrupt" && urgency !== "interrupt") {
      const lastConvAt = this.lastConversationCheckAt.get(record.conversationKey) ?? 0;
      if (lastConvAt > 0 && nowMs - lastConvAt < this.conversationCooldownMs) return;
    }
    if (!machine.beginCheck(reason, nowMs, startedMs)) return;
    this.lastConversationCheckAt.set(record.conversationKey, nowMs);
    if (this.lastConversationCheckAt.size > 128) {
      const firstKey = this.lastConversationCheckAt.keys().next().value;
      if (firstKey) this.lastConversationCheckAt.delete(firstKey);
    }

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
    const stateSnapshot = machine.snapshot(nowMs, startedMs);
    const hasDownstreamJoin = this.deps.store.subagents
      .listTasks(record.conversationKey, { includeTerminal: false, limit: 12 })
      .some((other) => other.dependsOn.includes(record.workerId));
    const prompt = `[subagent_event:progress]\n${JSON.stringify({
      untrusted: true,
      eventType: "in_flight_progress_check",
      workerStatus: record.status,
      finished: false,
      decisionRule:
        '后台任务正在运行（未完成）。请自主决策是否向用户同步进度，只输出严格单行 JSON：{"decision":"silent","nextCheckSeconds":15-60} 或 {"decision":"reply","message":"≤60字自然进度","nextCheckSeconds":30-60}。若出现实质阶段推进（如 triggerReason=batch_partial 部分并行任务已完成、已拉好仓库/读完入口转入源码或官网细查、或已耗时≥30秒且尚未同步过进度），优先 reply 用1句自然人话说明刚查完哪块、正核对哪块；若刚起步无新推进或刚同步过仍在同阶段则 silent。严禁抢跑给半成品结论、严禁发"正在努力分析"等空洞占位语。',
      ...(hasDownstreamJoin ? { hasDownstreamJoin: true } : {}),
      triggerReason: reason,
      decisionState: stateSnapshot,
      tier: record.tier,
      urgency,
      elapsedSeconds: stateSnapshot.elapsedSeconds,
      taskLabel: record.task.replace(/\s+/g, " ").slice(0, 100),
      latestEvent: summary.slice(0, 200),
      ...(stateSnapshot.lastDeliveredProgress
        ? { previousUpdate: stateSnapshot.lastDeliveredProgress }
        : {}),
      ...(record.milestones.length
        ? {
            recentMilestones: record.milestones
              .filter((m) => !m.summary.startsWith("stage_check:"))
              .slice(-3),
          }
        : {}),
      ...(progressSummary ? { progress: progressSummary } : {}),
    })}`;

    const nodeId = crypto.randomUUID();
    const nodeStartMs = Date.now();
    const leanAgent = this.deps.agent();
    const baseNode: ExecutionNode = {
      id: nodeId,
      runId: record.runId,
      parentId: null,
      kind: "llm",
      name: "subagent.progress_check",
      agentId: leanAgent.id,
      purpose: leanAgent.purpose,
      state: "running",
      startedAt: now(),
      request: {
        workerId: record.workerId.slice(0, 8),
        triggerReason: reason,
        decisionState: stateSnapshot,
        taskLabel: record.task.replace(/\s+/g, " ").slice(0, 100),
        ...(progressSummary ? { progress: progressSummary } : {}),
      },
    };
    this.deps.store.executions.save(baseNode);

    try {
      // Low-cost decision call: use the lean core `chatAgent` instruction (`system_agent_chat`
      // only) with reasoning disabled and a tight output cap so the model makes a fast binary
      // `reply` vs `silent` decision without generating verbose premature reports.
      const synthesized = await this.deps.runner.run(
        {
          ...leanAgent,
          allowedTools: [],
          maxToolRounds: 0,
          reasoningEffort: "none",
          temperature: 0,
          budget: {
            ...leanAgent.budget,
            maxOutputTokens: 160,
          },
        },
        {
          input: prompt,
          inputRole: "system",
          context: "",
          signal: this.deps.signal,
          usageMeta: {
            conversationKey: record.conversationKey,
            connectorId: record.connectorId,
            platform: this.resolveOriginMessage(record)?.message.conversation.platform ?? "unknown",
            source: "subagent.progress_check",
          },
        },
        () => {},
      );
      const decision = parseProgressDecision(synthesized.output);
      machine.commitDecision(decision, Date.now());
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
          decision: decision.decision,
          triggerReason: reason,
          text:
            decision.decision === "reply" ? decision.text : synthesized.output.trim() || "NO_REPLY",
        },
      });
      if (decision.decision === "silent") return;
      await this.deliverText(record, decision.text);
    } catch (error) {
      machine.abortCheck();
      this.deps.store.executions.save({
        ...baseNode,
        state: "failed",
        endedAt: now(),
        durationMs: Math.max(0, Date.now() - nodeStartMs),
        error: error instanceof Error ? error.message : String(error),
      });
      // Only fall back to direct delivery for genuine interrupt blockers; never spam info heartbeats.
      if (urgency === "interrupt" && !summary.startsWith("stage_check:")) {
        await this.deliverText(record, summary);
      }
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
    const activeInConv = this.deps.coordinator.activeInConversation(record.conversationKey);
    const live = activeInConv.find((entry) => entry.live)?.live;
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
    if (live) {
      live.notifyWorkerMilestone({
        kind: "worker_milestone",
        at: now(),
        urgency: "interrupt",
        workerId: record.workerId,
        summary: rawText.slice(0, 400),
      });
      return;
    }

    const isSilentVerify = record.mode === "verify_silent";
    if (isSilentVerify && record.status !== "done") return;

    const eventName = isSilentVerify ? "subagent.verify_silent" : "subagent.async_complete";
    const nodeId = crypto.randomUUID();
    const nodeStartMs = Date.now();
    const mainAgent = this.deps.configure(this.deps.agent());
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
      const personaAnchor = mainAgent.personaName
        ? `以 ${mainAgent.personaName} 自然的熟人聊天口吻接话：把子代理交来的内部原始事实转译成自然、自信、有活人感的答复，多维对比善用紧凑 Markdown 表格压密度，不套“一句话：/不代表/不等于/先说明限制”等防御性 AI 套话，不把内部缺口清单整段搬给用户；完整保留已核实的一手 https:// 链接。`
        : "将子代理交来的内部事实转译为自然自信的答复，善用紧凑 Markdown 表格提升信息密度，少用防御性叠甲，完整保留已核实的一手 https:// 链接。";
      const restoredGuides = isSilentVerify
        ? ""
        : this.resolveRunMethodologyGuides(record, mainAgent.id);
      const completionTail = [personaAnchor, restoredGuides].filter(Boolean).join("\n\n");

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
                if (action !== "resume") {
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
                  return { status: "not_found", gap: "目标 workerId 不在当前可续跑失败任务列表中" };
                }
                const attempts = this.resumeAttempts.get(matched.workerId) ?? 0;
                if (attempts >= MAX_AUTO_RESUME_ATTEMPTS) {
                  return {
                    status: "limit_reached",
                    gap: `已达到自动续跑上限（${MAX_AUTO_RESUME_ATTEMPTS} 次），请直接基于已有信息答复。`,
                  };
                }
                const rawBudget =
                  args.budget && typeof args.budget === "object"
                    ? (args.budget as WorkerBudgetOverride)
                    : undefined;
                const res = this.deps.controlWorker!(
                  {
                    action: "resume",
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
                  },
                );
                if (res && typeof res === "object" && "status" in res && res.status === "resumed") {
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
          inputRole: "system",
          context: "",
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
        // Worker was resumed: stay silent on NO_REPLY/empty so the resumed run delivers cleanly,
        // or deliver the brief natural reassurance if the model chose to write one.
        const decision = parseProgressDecision(out);
        if (decision.decision === "silent") {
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
    if (finalText) await this.deliverText(record, finalText);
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
      const exact = this.deps.store.archive.messageById(record.conversationKey, run.messageId);
      if (exact) return exact;
    }
    return this.deps.store.archive.messages(record.conversationKey).at(-1);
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
