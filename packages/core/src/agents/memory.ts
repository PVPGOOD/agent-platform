import { z } from "zod";
import { messageText } from "@agent-platform/protocol";
import { COMPACT_MEMORY_INSTRUCTION, type AgentDefinition } from "@agent-platform/domains";
import {
  estimateTextTokens,
  type ArchivedMessage,
  type PlatformStore,
} from "@agent-platform/store";
import { formatLocalTime } from "./context.js";
import { formatAgeLabel } from "./decay.js";
import type { AgentRunner } from "./runner.js";

const memoryKindSchema = z.enum([
  "profile",
  "preference",
  "summary",
  "background",
  "consensus",
  "decision",
]);

const compactResultSchema = z.strictObject({
  items: z
    .array(
      z.strictObject({
        kind: memoryKindSchema,
        slot: z.string().trim().min(1).max(48),
        content: z.string().trim().min(1).max(1200),
        evidence: z.array(z.string()).min(1).max(12),
      }),
    )
    .max(8),
});

const organizerItemSchema = z.object({
  action: z.enum(["upsert", "retire"]).optional().default("upsert"),
  kind: memoryKindSchema,
  slot: z
    .string()
    .trim()
    .min(1)
    .transform((s) => s.slice(0, 48)),
  content: z
    .string()
    .trim()
    .optional()
    .default("")
    .transform((s) => s.slice(0, 1200)),
  horizon: z.enum(["short", "medium", "long"]).optional(),
  activation: z.enum(["global", "contextual"]).optional(),
  tags: z
    .array(
      z
        .string()
        .trim()
        .min(1)
        .transform((s) => s.slice(0, 24)),
    )
    .optional()
    .transform((arr) => (arr ? arr.slice(0, 8) : undefined)),
  evidence: z
    .array(z.string().trim().min(1))
    .optional()
    .default([])
    .transform((arr) => arr.slice(0, 12)),
  supersedes: z
    .array(
      z
        .string()
        .trim()
        .min(1)
        .transform((s) => s.slice(0, 48)),
    )
    .optional()
    .transform((arr) => (arr ? arr.slice(0, 6) : undefined)),
});

function parseOrganizerItems(raw: unknown): z.infer<typeof organizerItemSchema>[] {
  if (!raw || typeof raw !== "object" || !Array.isArray((raw as { items?: unknown }).items)) {
    throw new SyntaxError("Memory organizer JSON missing items array");
  }
  const accepted: z.infer<typeof organizerItemSchema>[] = [];
  for (const entry of (raw as { items: unknown[] }).items.slice(0, 12)) {
    const parsed = organizerItemSchema.safeParse(entry);
    if (parsed.success) accepted.push(parsed.data);
  }
  return accepted;
}

export const DEFAULT_CONTEXT_BUDGET_TOKENS = 256_000;
export const AUTO_COMPACT_RATIO = 0.75;
export const COMPACT_BATCH_SIZE = 24;
export const DEFAULT_AUTO_COMPACT_KEEP_RECENT = 6;
const MEMORY_ORGANIZER_CONTEXT_TOKENS = 1_200;
export const MEMORY_BATCH_MESSAGES = 15;
export const MEMORY_BATCH_TOKENS = 2_400;
export const MEMORY_BATCH_DEBOUNCE_MS = 60_000;
export const MEMORY_BATCH_MAX_WAIT_MS = 300_000;
const MEMORY_MESSAGE_CHARACTERS = 800;
export const RESEARCH_TAINT_IDLE_MS = 30 * 60 * 1000;
export const RESEARCH_TAINT_AGE_TURNS = 2;

export function resolveContextBudget(
  nativeWindow: number | null | undefined,
  configuredCap?: number,
): number {
  const cap = configuredCap ?? DEFAULT_CONTEXT_BUDGET_TOKENS;
  return nativeWindow != null ? Math.min(nativeWindow, cap) : cap;
}

export interface ManualCompactResult {
  compacted: boolean;
  reason?: string;
  compactedMessages: number;
  compactedResearchTurns?: number;
  remainingMessages: number;
  compactedThroughAt: string | null;
  summaries: { slot: string; content: string }[];
  modelId?: string;
}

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

async function summarizeCompactBatch(
  runner: AgentRunner,
  agent: AgentDefinition,
  current: ArchivedMessage,
  batch: ArchivedMessage[],
  signal: AbortSignal,
): Promise<{
  summaries: { slot: string; content: string; evidence?: string[] }[];
  modelId: string;
}> {
  const validBatchIds = new Set(batch.map((m) => m.id));
  const startLabel = formatLocalTime(batch[0]!.message.sentAt);
  const endLabel = formatLocalTime(batch.at(-1)!.message.sentAt);
  const speakers = [
    ...new Set(
      batch
        .filter((m) => !m.self)
        .map((m) => m.message.sender.nickname?.trim() || m.message.sender.userId),
    ),
  ];
  const spanHeader = `[${startLabel}~${endLabel.slice(11)} · ${batch.length}条${speakers.length ? ` · 发言人:${speakers.slice(0, 6).join(",")}` : ""}]`;

  const output = await runner.run(
    {
      ...agent,
      allowedTools: [],
      instruction: COMPACT_MEMORY_INSTRUCTION,
      budget: {
        ...agent.budget,
        wallMs: Math.max(agent.budget.wallMs, 90_000),
        maxOutputTokens: Math.max(agent.budget.maxOutputTokens, 4_096),
        maxOutputCharacters: Math.max(agent.budget.maxOutputCharacters, 12_000),
      },
    },
    {
      input: JSON.stringify({
        trigger: current.id,
        timeSpan: { startAt: startLabel, endAt: endLabel, messageCount: batch.length, speakers },
        messages: batch.map(({ id, self, message }) => ({
          id,
          sentAt: formatLocalTime(message.sentAt),
          speaker: self ? "assistant" : (message.sender.nickname ?? message.sender.userId),
          text: messageText(message).slice(0, 800) || "[非文本消息]",
        })),
      }),
      context: "",
      signal,
      usageMeta: {
        conversationKey: current.conversationKey,
        connectorId: current.connectorId,
        platform: current.message.conversation.platform,
        source: "memory.compact",
      },
    },
    () => {},
  );
  signal.throwIfAborted();
  const summaries = compactResultSchema
    .parse(parseMemoryJson(output.output))
    .items.filter(({ kind }) => kind === "summary")
    .slice(0, 4)
    .map(({ slot, content, evidence }) => {
      const cleaned = content.trim();
      const stamped = cleaned.startsWith("[") ? cleaned : `${spanHeader} ${cleaned}`;
      const matchedEvidence = evidence.filter((id) => validBatchIds.has(id));
      return {
        slot,
        content: stamped.slice(0, 1200),
        ...(matchedEvidence.length ? { evidence: matchedEvidence } : {}),
      };
    });
  return { summaries, modelId: output.modelId };
}

export function parseMemoryJson(raw: string): unknown {
  const trimmed = raw.trim();
  const fenced = trimmed.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  const candidate = fenced ? fenced[1]!.trim() : trimmed;
  try {
    return JSON.parse(candidate);
  } catch {
    const start = candidate.indexOf("{");
    const end = candidate.lastIndexOf("}");
    if (start !== -1 && end > start) return JSON.parse(candidate.slice(start, end + 1));
    throw new SyntaxError("Invalid memory organizer JSON");
  }
}

function formatTimeGap(prevIso: string | undefined, currIso: string): string | undefined {
  if (!prevIso) return undefined;
  const prevMs = Date.parse(prevIso);
  const currMs = Date.parse(currIso);
  if (!Number.isFinite(prevMs) || !Number.isFinite(currMs)) return undefined;
  const diffMin = Math.round((currMs - prevMs) / 60_000);
  if (diffMin < 30) return undefined;
  if (diffMin < 60) return `${diffMin}分钟`;
  const hours = Math.round(diffMin / 60);
  if (hours < 24) return `${hours}小时`;
  const days = Math.round(hours / 24);
  return `${days}天`;
}

export async function organizeMemory(
  store: PlatformStore,
  runner: AgentRunner,
  agent: AgentDefinition,
  current: ArchivedMessage,
  signal: AbortSignal,
  batch: readonly ArchivedMessage[] = [current],
) {
  const compactedThrough = store.memory.compactedThrough(current.conversationKey);
  const freshIds = new Set(batch.map(({ id }) => id));
  const recent = store.archive.historyThrough(
    current.id,
    current.conversationKey,
    compactedThrough,
    MEMORY_ORGANIZER_CONTEXT_TOKENS +
      batch.reduce((total, item) => total + estimateMemoryMessageTokens(item), 0),
  );
  const recentAll = [
    ...store.archive.messagesByRawIds([...recent, ...batch].map(({ id }) => id)).values(),
  ].filter((item) => messageText(item.message).trim());

  const currentSpeaker = store.users.resolveMessageUserId(current);
  const currentSpeakerName =
    store.users.displayNameFor(currentSpeaker) ||
    current.message.sender.nickname?.trim() ||
    currentSpeaker;
  const currentMs = Date.parse(current.message.sentAt);
  const assistantIds = new Set(recentAll.filter((message) => message.self).map((item) => item.id));

  const formatted = recentAll.map((item, idx) => {
    const { id, self, message } = item;
    const gap = formatTimeGap(recentAll[idx - 1]?.message.sentAt, message.sentAt);
    if (self) {
      return {
        sentAt: formatLocalTime(message.sentAt),
        ...(gap ? { gapFromPrevious: gap } : {}),
        role: "assistant",
        contextOnly: true,
        text: messageText(message).slice(0, 300),
      };
    }
    const speakerId = store.users.resolveMessageUserId(item);
    return {
      id,
      sentAt: formatLocalTime(message.sentAt),
      ...(gap ? { gapFromPrevious: gap } : {}),
      role: "user",
      speaker: speakerId,
      speakerName:
        store.users.displayNameFor(speakerId) || message.sender.nickname?.trim() || speakerId,
      text: messageText(message).slice(0, MEMORY_MESSAGE_CHARACTERS),
    };
  });
  const selectedIds = new Set(freshIds);
  let contextBudget = MEMORY_ORGANIZER_CONTEXT_TOKENS;
  for (let idx = recentAll.length - 1; idx >= 0; idx--) {
    const { id } = recentAll[idx]!;
    if (freshIds.has(id)) continue;
    const cost = estimateTextTokens(JSON.stringify(formatted[idx]!));
    if (cost > contextBudget) continue;
    selectedIds.add(id);
    contextBudget -= cost;
  }
  const formattedMessages = formatted.filter((_, idx) => selectedIds.has(recentAll[idx]!.id));
  const userRecent = recentAll.filter((item) => !item.self && selectedIds.has(item.id));
  const externalToArchiveId = new Map(userRecent.map((item) => [item.message.messageId, item.id]));
  const evidence = new Map(
    userRecent.map((item) => [item.id, store.users.resolveMessageUserId(item)]),
  );

  const speakers = new Map(batch.map((item) => [store.users.resolveMessageUserId(item), item]));
  const existingEntries = [];
  let groupBudget = 320;
  for (const [speaker, message] of speakers) {
    let speakerBudget = Math.floor(1_000 / speakers.size);
    const speakerText = formattedMessages
      .filter((entry) => "speaker" in entry && entry.speaker === speaker)
      .map(({ text }) => text.toLowerCase())
      .join("\n");
    const related = (entry: { slot: string; tags: readonly string[] }) =>
      [entry.slot, ...entry.tags].some(
        (term) => term.length >= 2 && speakerText.includes(term.toLowerCase()),
      );
    const entries = store.memory
      .existingForOrganizer(message)
      .sort((a, b) => Number(related(b)) - Number(related(a)));
    for (const entry of entries) {
      const group = entry.subject === "group";
      if (group && speaker !== currentSpeaker) continue;
      const validMs = Date.parse(entry.validFrom);
      const formatted = {
        scope: group ? "group" : "speaker",
        ...(group ? {} : { speaker }),
        kind: entry.kind,
        slot: entry.slot,
        horizon: entry.horizon,
        activation: entry.activation,
        tags: entry.tags,
        content: entry.content,
        recordedAt: formatLocalTime(entry.validFrom),
        ageLabel: formatAgeLabel(
          Number.isFinite(currentMs - validMs) ? Math.max(0, (currentMs - validMs) / 60_000) : 0,
        ),
      };
      const cost = estimateTextTokens(JSON.stringify(formatted));
      if (group) {
        if (cost > groupBudget) continue;
        groupBudget -= cost;
      } else {
        if (cost > speakerBudget) continue;
        speakerBudget -= cost;
      }
      existingEntries.push(formatted);
    }
  }

  const input = JSON.stringify({
    trigger: current.id,
    triggers: batch.map(({ id }) => id),
    triggerSpeaker: currentSpeaker,
    triggerSpeakerName: currentSpeakerName,
    currentTime: formatLocalTime(current.message.sentAt),
    currentDate: formatLocalTime(current.message.sentAt).slice(0, 10),
    messages: formattedMessages,
    existing: existingEntries,
  });
  const output = await runner.run(
    agent,
    {
      input,
      context: "",
      signal,
      usageMeta: {
        conversationKey: current.conversationKey,
        connectorId: current.connectorId,
        platform: current.message.conversation.platform,
        source: "memory.organize",
      },
    },
    () => {},
  );
  signal.throwIfAborted();
  const items = parseOrganizerItems(parseMemoryJson(output.output));
  const accepted = new Map<string, number>();
  const recordAccepted = (id: string) => accepted.set(id, (accepted.get(id) ?? 0) + 1);
  const batchOrder = new Map(batch.map((message, index) => [message.id, index]));
  const updates = new Map<
    string,
    { item: (typeof items)[number]; anchor: ArchivedMessage; rawIds: string[]; order: number }
  >();
  for (const item of items) {
    // Summaries belong exclusively to compact flows.
    if (item.kind === "summary" || (item.action === "upsert" && !item.content)) continue;
    // Strip any accidental assistant IDs, map external messageIds to archive IDs,
    // then require fresh evidence and derive ownership from that evidence.
    const mappedIds = [
      ...new Set(
        item.evidence
          .map((id) => (evidence.has(id) ? id : (externalToArchiveId.get(id) ?? id)))
          .filter((id) => !assistantIds.has(id)),
      ),
    ];
    if (mappedIds.some((id) => !evidence.has(id))) continue;
    const multiParty = item.kind === "consensus" || item.kind === "decision";
    const anchor =
      batch.findLast(({ id }) => mappedIds.includes(id)) ??
      (batch.length === 1 && !multiParty ? current : undefined);
    if (!anchor) continue;
    const speaker = evidence.get(anchor.id);
    const rawIds = mappedIds.includes(anchor.id) ? mappedIds : [...mappedIds, anchor.id];
    if (multiParty) {
      if (new Set(rawIds.map((id) => evidence.get(id))).size < 2) continue;
    } else if (item.kind !== "background") {
      if (!speaker || rawIds.some((id) => evidence.get(id) !== speaker)) continue;
    }
    const subject = item.kind === "profile" || item.kind === "preference" ? speaker : "group";
    const key = JSON.stringify([subject, item.kind, item.slot.toLowerCase()]);
    const order = batchOrder.get(anchor.id)!;
    if (order > (updates.get(key)?.order ?? -1)) updates.set(key, { item, anchor, rawIds, order });
  }
  for (const { item, anchor, rawIds } of [...updates.values()].sort((a, b) => a.order - b.order)) {
    if (item.action === "retire") {
      if (store.memory.retire(anchor, item.kind, item.slot, item.content || undefined)) {
        recordAccepted(anchor.id);
      }
      continue;
    }
    const saved = store.memory.capture(anchor, item.kind, item.slot, item.content, rawIds, {
      ...(item.horizon ? { horizon: item.horizon } : {}),
      ...(item.activation ? { activation: item.activation } : {}),
      ...(item.tags ? { tags: item.tags } : {}),
    });
    if (saved) recordAccepted(anchor.id);
    // Silently retire duplicate/obsolete slots consolidated into this canonical slot (speaker scope only).
    if ((item.kind === "profile" || item.kind === "preference") && item.supersedes?.length) {
      for (const oldSlot of item.supersedes) {
        if (oldSlot.toLowerCase() === item.slot.toLowerCase()) continue;
        if (store.memory.retire(anchor, item.kind, oldSlot, `合并至 ${item.slot}`) && !saved) {
          recordAccepted(anchor.id);
        }
      }
    }
  }
  return {
    accepted,
    model: { id: output.modelId, simulated: output.simulated },
    estimatedInputTokens: estimateTextTokens(agent.instruction) + estimateTextTokens(input),
    estimatedOutputTokens: estimateTextTokens(output.output),
  };
}

export function estimateMemoryMessageTokens(message: ArchivedMessage): number {
  return estimateTextTokens(messageText(message.message).slice(0, MEMORY_MESSAGE_CHARACTERS));
}

/**
 * Token-budget driven automatic compaction.
 * Never triggers on low message counts (e.g. 24/30 turns) or 1h idle; only compacts
 * the oldest half of the uncompacted window once measured/estimated tokens reach
 * AUTO_COMPACT_RATIO (75%) of the active context budget (~256k default).
 */
export async function compactConversationIfNeeded(
  store: PlatformStore,
  runner: AgentRunner,
  agent: AgentDefinition,
  current: ArchivedMessage,
  signal: AbortSignal,
  contextBudget = DEFAULT_CONTEXT_BUDGET_TOKENS,
  measuredContextTokens?: number | null,
  beforeCompact?: () => Promise<void>,
): Promise<boolean> {
  const previous = store.memory.compactedThrough(current.conversationKey);
  const stats = store.archive.uncompactedStats(current.conversationKey, previous, current.id);
  const effectiveTokens = Math.max(measuredContextTokens ?? 0, stats.estimatedTokens);
  const thresholdTokens = Math.floor(Math.max(4_000, contextBudget) * AUTO_COMPACT_RATIO);
  if (effectiveTokens < thresholdTokens) return false;

  const pending = store.archive.compactWindowBefore(current, previous, 500);
  // Keep recent live messages uncompacted so ongoing group threads never break mid-conversation.
  const keepRecent =
    pending.length > DEFAULT_AUTO_COMPACT_KEEP_RECENT + 2 ? DEFAULT_AUTO_COMPACT_KEEP_RECENT : 0;
  const maxCompactable = Math.max(0, pending.length - keepRecent);
  if (maxCompactable < 2) return false;

  // Flush any deferred memory batch before compacting older messages out of the active window.
  await beforeCompact?.();

  // Compact the oldest half of the compactable history so recent turns stay warm.
  const targetCount = Math.min(Math.max(1, Math.floor(maxCompactable / 2)), COMPACT_BATCH_SIZE * 3);
  const eligible = pending.slice(0, targetCount);
  let cursor = previous;
  let wroteAny = false;
  for (let offset = 0; offset < eligible.length; offset += COMPACT_BATCH_SIZE) {
    signal.throwIfAborted();
    const chunk = eligible.slice(offset, offset + COMPACT_BATCH_SIZE);
    const { summaries } = await summarizeCompactBatch(runner, agent, current, chunk, signal);
    if (!summaries.length) break;
    if (!store.memory.commitCompact(chunk[0]!, chunk.at(-1)!, cursor, summaries)) break;
    cursor = chunk.at(-1)!.id;
    wroteAny = true;
  }
  return wroteAny;
}

export async function compactConversationNow(
  store: PlatformStore,
  runner: AgentRunner,
  agent: AgentDefinition,
  current: ArchivedMessage,
  signal: AbortSignal,
  options?: { keepRecent?: number | undefined; maxBatches?: number | undefined },
): Promise<ManualCompactResult> {
  const keepRecent = Math.max(0, Math.min(10, options?.keepRecent ?? 0));
  const maxBatches = Math.max(1, Math.min(8, options?.maxBatches ?? 4));
  let cursor = store.memory.compactedThrough(current.conversationKey);
  const pending = store.archive.compactWindowBefore(current, cursor, 400);
  const eligibleCount = Math.max(0, pending.length - keepRecent);
  const compactedTimestamp = (id: string | undefined) => {
    const msg = id ? store.archive.messageById(current.conversationKey, id) : undefined;
    return msg ? formatLocalTime(msg.message.sentAt) : null;
  };
  if (eligibleCount === 0) {
    const stats = store.archive.uncompactedStats(current.conversationKey, cursor, current.id);
    return {
      compacted: false,
      reason:
        keepRecent > 0
          ? `当前活跃窗口内除需保留的最近 ${keepRecent} 条外，没有可压缩的历史消息`
          : "当前活跃窗口内没有可压缩的历史消息",
      compactedMessages: 0,
      remainingMessages: stats.count,
      compactedThroughAt: compactedTimestamp(cursor),
      summaries: [],
    };
  }
  const eligible = pending.slice(0, Math.min(eligibleCount, COMPACT_BATCH_SIZE * maxBatches));
  const writtenSummaries: { slot: string; content: string }[] = [];
  let compactedMessages = 0;
  let lastModelId: string | undefined;

  for (let offset = 0; offset < eligible.length; offset += COMPACT_BATCH_SIZE) {
    signal.throwIfAborted();
    const chunk = eligible.slice(offset, offset + COMPACT_BATCH_SIZE);
    const { summaries, modelId } = await summarizeCompactBatch(
      runner,
      agent,
      current,
      chunk,
      signal,
    );
    lastModelId = modelId;
    if (!summaries.length) {
      if (compactedMessages === 0) {
        const stats = store.archive.uncompactedStats(current.conversationKey, cursor, current.id);
        return {
          compacted: false,
          reason: "压缩模型未产出有效摘要，未推进压缩游标",
          compactedMessages: 0,
          remainingMessages: stats.count,
          compactedThroughAt: compactedTimestamp(cursor),
          summaries: [],
          modelId: lastModelId,
        };
      }
      break;
    }
    const committed = store.memory.commitCompact(chunk[0]!, chunk.at(-1)!, cursor, summaries);
    if (!committed) {
      if (compactedMessages === 0) {
        const stats = store.archive.uncompactedStats(current.conversationKey, cursor, current.id);
        return {
          compacted: false,
          reason: "压缩结果未能写入（可能存在并发压缩或摘要槽位已被人工锁定）",
          compactedMessages: 0,
          remainingMessages: stats.count,
          compactedThroughAt: compactedTimestamp(cursor),
          summaries: [],
          modelId: lastModelId,
        };
      }
      break;
    }
    cursor = chunk.at(-1)!.id;
    compactedMessages += chunk.length;
    writtenSummaries.push(...summaries);
  }

  const remaining = store.archive.uncompactedStats(current.conversationKey, cursor, current.id);
  return {
    compacted: compactedMessages > 0,
    compactedMessages,
    remainingMessages: remaining.count,
    compactedThroughAt: compactedTimestamp(cursor),
    summaries: writtenSummaries,
    ...(lastModelId ? { modelId: lastModelId } : {}),
  };
}
