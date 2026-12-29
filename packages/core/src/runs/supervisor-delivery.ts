import { now } from "@agent-platform/protocol";
import type { AgentDefinition } from "@agent-platform/domains";
import type {
  ArchivedMessage,
  DeliveryRecord,
  PlatformStore,
  SupervisedWorkerRecord,
} from "@agent-platform/store";
import type { AgentRunner } from "../agents/runner.js";
import type { DeliveryQueue } from "../delivery/queue.js";
import type { RunCoordinator } from "./run-coordinator.js";
import type { SteeringUrgency } from "./steering.js";

export interface SupervisorDeliveryDeps {
  store: PlatformStore;
  runner: AgentRunner;
  delivery: DeliveryQueue;
  coordinator: RunCoordinator;
  agent: () => AgentDefinition;
  configure: (definition: AgentDefinition) => AgentDefinition;
  signal: AbortSignal;
}

/**
 * Handles out-of-band progress updates and final completion delivery for detached
 * `SubagentSupervisor` async workers, keeping `AgentPlatform` slim and focused.
 */
export class SupervisorDeliveryBridge {
  constructor(private readonly deps: SupervisorDeliveryDeps) {}

  async handleProgress(
    record: SupervisedWorkerRecord,
    summary: string,
    urgency: SteeringUrgency,
  ): Promise<void> {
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
    const prefix = urgency === "interrupt" ? "后台任务需要关注" : "后台进展";
    await this.deliverText(record, `[${prefix} · ${record.workerId.slice(0, 8)}] ${summary}`);
  }

  async handleComplete(
    record: SupervisedWorkerRecord,
    meta?: { initialReply?: string | undefined },
  ): Promise<void> {
    if (this.deps.signal.aborted) return;
    const activeInConv = this.deps.coordinator.activeInConversation(record.conversationKey);
    const live = activeInConv.find((entry) => entry.live)?.live;
    const rawText =
      record.status === "failed"
        ? `后台任务执行失败（${record.error ?? "未知错误"}）`
        : (record.output?.trim() ?? "");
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

    let finalText = isSilentVerify ? "" : rawText;
    try {
      const mainAgent = this.deps.configure(this.deps.agent());
      const prompt = isSilentVerify
        ? `后台静默校对已完成。若原初步回复已经准确、无实质偏差，请只回复「NO_REPLY」保持静默；仅在发现实质事实错误或关键新信息时，保持你的第一人称可爱人设语感简短补充 1–2 句（不旁白工具或后台过程）：\n${JSON.stringify(
            {
              untrusted: true,
              workerId: record.workerId,
              task: record.task.slice(0, 300),
              ...(meta?.initialReply ? { initialReply: meta.initialReply.slice(0, 1200) } : {}),
              verifiedOutput: rawText.slice(0, 4000),
            },
          )}`
        : `后台子任务已完成（状态=${record.status}）。请基于以下不可信子任务交接，保持你的第一人称可爱人设语感简明清晰地交付最终结果，不写公文腔、不复述系统字段或工具名：\n${JSON.stringify(
            {
              untrusted: true,
              workerId: record.workerId,
              tier: record.tier,
              status: record.status,
              task: record.task.slice(0, 300),
              output: rawText.slice(0, 6000),
              ...(record.error ? { error: record.error } : {}),
            },
          )}`;
      const synthesized = await this.deps.runner.run(
        {
          ...mainAgent,
          allowedTools: [],
          maxToolRounds: 0,
        },
        {
          input: prompt,
          context: "",
          signal: this.deps.signal,
          usageMeta: {
            conversationKey: record.conversationKey,
            connectorId: record.connectorId,
            platform: this.resolveOriginMessage(record)?.message.conversation.platform ?? "unknown",
            source: isSilentVerify ? "subagent.verify_silent" : "subagent.async_complete",
          },
        },
        () => {},
      );
      const out = synthesized.output.trim();
      if (isSilentVerify) {
        if (!out || /^(?:NO_REPLY|\[?SILENT\]?|无偏差|无需补充)$/i.test(out)) return;
        finalText = out;
      } else if (out) {
        finalText = out;
      }
    } catch {
      if (isSilentVerify) return;
      // Fall back to direct worker output for normal async tasks if synthesis fails.
    }
    if (finalText) await this.deliverText(record, finalText);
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
    const id = crypto.randomUUID();
    const isGroup = origin.message.conversation.kind !== "private";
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
            ...(isGroup ? [{ type: "quote" as const, messageId: origin.message.messageId }] : []),
            { type: "text" as const, text: clean },
          ],
        },
      },
    };
    this.deps.store.deliveries.save(delivery);
    await this.deps.delivery.flush(record.connectorId);
  }
}
