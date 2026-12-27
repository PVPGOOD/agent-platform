import { messageText } from "@agent-platform/protocol";
import type { AgentDefinition } from "@agent-platform/domains";
import type { ArchivedMessage, PlatformStore } from "@agent-platform/store";
import type { AgentRunner } from "./runner.js";

export const RESEARCH_TAINT_IDLE_MS = 30 * 60 * 1000;
export const RESEARCH_TAINT_AGE_TURNS = 2;

export async function compactTaintedResearchTurns(
  store: PlatformStore,
  runner: AgentRunner,
  agent: AgentDefinition | null,
  current: ArchivedMessage,
  signal: AbortSignal,
  forceAll = false,
): Promise<{ compactedTurns: number; summaries: { slot: string; content: string }[] }> {
  const uncompacted = store.research.listTaintedTurns(current.conversationKey, true);
  if (!uncompacted.length) return { compactedTurns: 0, summaries: [] };

  const currentMs = Date.parse(current.message.sentAt);
  const recentMessages = store.archive.messages(current.conversationKey);
  const indexById = new Map(recentMessages.map((m, idx) => [m.id, idx]));
  const currentIdx = indexById.get(current.id) ?? recentMessages.length - 1;

  let compactedTurns = 0;
  const summaries: { slot: string; content: string }[] = [];

  for (const turn of uncompacted) {
    signal.throwIfAborted();
    if (turn.triggerMessageId === current.id) continue;
    if (!forceAll) {
      const triggerIdx = indexById.get(turn.triggerMessageId);
      const newerUserTurns =
        triggerIdx === undefined
          ? RESEARCH_TAINT_AGE_TURNS
          : recentMessages.slice(triggerIdx + 1, currentIdx + 1).filter((m) => !m.self).length;
      const ageMs = Number.isFinite(currentMs)
        ? Math.max(0, currentMs - Date.parse(turn.createdAt))
        : 0;
      if (newerUserTurns < RESEARCH_TAINT_AGE_TURNS && ageMs < RESEARCH_TAINT_IDLE_MS) continue;
    }
    const triggerMsg = store.archive.messageById(current.conversationKey, turn.triggerMessageId);
    const run = store.runs.get(turn.runId);
    const questionText = triggerMsg
      ? messageText(triggerMsg.message).replace(/\s+/g, " ").trim()
      : "";
    const answerText = (run?.output ?? "").replace(/\s+/g, " ").trim();
    const fallbackSummary =
      `${questionText ? `问「${questionText.slice(0, 60)}」：` : ""}${answerText.slice(0, 160) || "已完成联网调研并落盘"}`.slice(
        0,
        240,
      );
    let summary = fallbackSummary;
    if (agent && answerText.length > 180) {
      try {
        const output = await runner.run(
          {
            ...agent,
            allowedTools: [],
            instruction:
              "你是联网调研上下文压缩员。将一轮外部联网问答浓缩为不超过 120 字的单行纯文本核心结论（保留关键实体、版本与结论，不写客套话或格式标记；原始详情已落盘到本地研究库）。",
          },
          {
            input: JSON.stringify({
              question: questionText.slice(0, 300),
              answer: answerText.slice(0, 1_800),
              recordIds: turn.recordIds,
            }),
            context: "",
            signal,
            usageMeta: {
              conversationKey: current.conversationKey,
              connectorId: current.connectorId,
              platform: current.message.conversation.platform,
              source: "memory.compact_research",
            },
          },
          () => {},
        );
        const cleaned = output.output.replace(/\s+/g, " ").trim();
        if (cleaned) summary = cleaned.slice(0, 240);
      } catch {
        // Fall back to deterministic summary so tainted cleanup never fails closed.
      }
    }
    if (store.research.compactTaintedTurn(turn.runId, summary)) {
      compactedTurns++;
      summaries.push({
        slot: `联网调研:${turn.recordIds[0] ?? turn.runId.slice(0, 8)}`,
        content: summary,
      });
    }
  }
  return { compactedTurns, summaries };
}
