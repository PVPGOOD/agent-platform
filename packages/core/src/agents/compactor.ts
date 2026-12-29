import { z } from "zod";
import {
  COMPACT_MEMORY_INSTRUCTION,
  MEMORY_DIGEST_SUMMARY_MAX,
  MEMORY_DIGEST_TOPIC_MAX,
  type AgentDefinition,
} from "@agent-platform/domains";
import type { ArchivedMessage, PlatformStore } from "@agent-platform/store";
import {
  isPlaceholderOnlyText,
  sanitizeAndMergeBursts,
  segmentBySilence,
} from "./chat-sanitize.js";
import { formatLocalTime } from "./context.js";
import { parseJsonl } from "./jsonl.js";
import type { AgentRunner } from "./runner.js";

export const DEFAULT_CONTEXT_BUDGET_TOKENS = 256_000;
export const AUTO_COMPACT_RATIO = 0.75;
export const COMPACT_BATCH_SIZE = 24;
export const DEFAULT_AUTO_COMPACT_KEEP_RECENT = 6;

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
  skippedSegments?: number;
  remainingMessages: number;
  compactedThroughAt: string | null;
  summaries: { slot: string; content: string }[];
  modelId?: string;
}

const compactSummaryLineSchema = z.object({
  action: z.enum(["summary"]).optional().default("summary"),
  kind: z.literal("summary").optional().default("summary"),
  slot: z
    .string()
    .trim()
    .min(1)
    .transform((s) => s.slice(0, MEMORY_DIGEST_TOPIC_MAX + 16)),
  content: z
    .string()
    .trim()
    .min(1)
    .transform((s) =>
      // Strip any model-emitted leading timestamp/date header to prevent duplicate headers.
      s
        .replace(/^(?:\[[^\]]{4,64}\]\s*)+/, "")
        .replace(/^\d{4}-\d{2}-\d{2}(?:\s+\d{2}:\d{2}(?:[–~-]\d{2}:\d{2})?)?\s*\|\s*/, "")
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, MEMORY_DIGEST_SUMMARY_MAX),
    ),
  evidence: z
    .array(z.string().trim().min(1))
    .optional()
    .default([])
    .transform((arr) => arr.slice(0, 8)),
});

interface BatchSummaryOutcome {
  skipped: boolean;
  summaries: { slot: string; content: string; evidence?: string[] }[];
  modelId: string;
}

async function summarizeCompactSegment(
  runner: AgentRunner,
  agent: AgentDefinition,
  current: ArchivedMessage,
  batch: ArchivedMessage[],
  signal: AbortSignal,
): Promise<BatchSummaryOutcome> {
  const validBatchIds = new Set(batch.map((m) => m.id));
  const sanitizedLines = sanitizeAndMergeBursts(batch, {
    compact: true,
    burstWindowMs: 30_000,
    burstMaxMessages: 6,
    userMaxChars: 220,
    assistantMaxChars: 180,
  });

  // 0-Token fast skip when the entire segment was empty media/stickers/placeholders/probes.
  if (!sanitizedLines.length || sanitizedLines.every((line) => isPlaceholderOnlyText(line.text))) {
    return { skipped: true, summaries: [], modelId: "sanitizer-skip" };
  }

  const startLabel = formatLocalTime(batch[0]!.message.sentAt);
  const endLabel = formatLocalTime(batch.at(-1)!.message.sentAt);
  const speakers = [
    ...new Set(sanitizedLines.filter((line) => !line.self).map((line) => line.speakerName)),
  ];

  const payload = JSON.stringify({
    trigger: current.id,
    timeSpan: { startAt: startLabel, endAt: endLabel, messageCount: batch.length, speakers },
    lines: sanitizedLines.map((line) => ({
      ids: line.ids,
      at: formatLocalTime(line.startAt).slice(11),
      speaker: line.self ? "assistant" : line.speakerName,
      text: line.text,
    })),
  });

  const baseAgent: AgentDefinition = {
    ...agent,
    allowedTools: [],
    instruction: COMPACT_MEMORY_INSTRUCTION,
    budget: {
      ...agent.budget,
      wallMs: Math.max(agent.budget.wallMs, 90_000),
      maxOutputTokens: Math.max(agent.budget.maxOutputTokens ?? 2_048, 2_048),
      maxOutputCharacters: Math.max(agent.budget.maxOutputCharacters ?? 6_000, 6_000),
    },
  };

  let lastModelId = "";
  let lastError: unknown;
  for (let attempt = 0; attempt < 2; attempt++) {
    const output = await runner.run(
      attempt === 0
        ? baseAgent
        : {
            ...baseAgent,
            instruction: `${COMPACT_MEMORY_INSTRUCTION}\n注意：上一次输出未通过严格 JSONL 校验。每行必须是一个独立单行 JSON 对象，严禁外层包裹或解释文字。纯噪音直接输出 {"action":"skip"}。`,
          },
      {
        input: payload,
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
    lastModelId = output.modelId;

    const parsed = parseJsonl(output.output, compactSummaryLineSchema, {
      maxItems: 3,
      allowSkipAction: true,
    });
    if (parsed.items.length > 0) {
      const summaries = parsed.items
        .filter((item) => item.content.length > 0)
        .map(({ slot, content, evidence }) => {
          const matchedEvidence = evidence.filter((id) => validBatchIds.has(id));
          return {
            slot: slot.slice(0, 48),
            content,
            ...(matchedEvidence.length ? { evidence: matchedEvidence } : {}),
          };
        });
      return { skipped: false, summaries, modelId: lastModelId };
    }
    if (parsed.skipped > 0 && parsed.invalidLines === 0) {
      return { skipped: true, summaries: [], modelId: lastModelId };
    }
    if (parsed.invalidLines === 0) {
      return { skipped: true, summaries: [], modelId: lastModelId };
    }
    lastError = new SyntaxError(
      `Compact v2 JSONL parse failed: ${parsed.errors.join("; ") || "no valid lines"}`,
    );
  }
  throw lastError;
}

/**
 * Token-budget driven automatic compaction (Compact v2):
 * - Splits history by natural silence gaps (15 min) or token cap rather than rigid 24-message chunks
 * - Pre-sanitizes messages (0-Token) and merges rapid bursts
 * - Allows SKIP for pure chatter/media/probe segments while advancing cursor cleanly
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
  const keepRecent =
    pending.length > DEFAULT_AUTO_COMPACT_KEEP_RECENT + 2 ? DEFAULT_AUTO_COMPACT_KEEP_RECENT : 0;
  const maxCompactable = Math.max(0, pending.length - keepRecent);
  if (maxCompactable < 2) return false;

  await beforeCompact?.();

  const targetCount = Math.min(Math.max(1, Math.floor(maxCompactable / 2)), COMPACT_BATCH_SIZE * 3);
  const segments = segmentBySilence(pending.slice(0, targetCount), {
    silenceGapMs: 15 * 60 * 1000,
    maxSegmentMessages: COMPACT_BATCH_SIZE,
    maxSegmentTokens: 3_500,
  });

  let cursor = previous;
  let progressed = false;
  for (const seg of segments) {
    signal.throwIfAborted();
    const outcome = await summarizeCompactSegment(runner, agent, current, seg.messages, signal);
    const last = seg.messages.at(-1)!;
    if (outcome.skipped || !outcome.summaries.length) {
      if (!store.memory.advanceCompactedThrough(current.conversationKey, last.id, cursor)) break;
      cursor = last.id;
      progressed = true;
      continue;
    }
    const speakers = [
      ...new Set(
        seg.messages
          .filter((m) => !m.self)
          .map((m) => m.message.sender.nickname?.trim() || m.message.sender.userId),
      ),
    ];
    if (
      !store.memory.commitDigests(
        seg.messages[0]!,
        last,
        cursor,
        outcome.summaries.map(({ slot, content, evidence }) => ({
          topic: slot,
          summary: content,
          speakers,
          messageCount: seg.messages.length,
          ...(evidence ? { evidence } : {}),
        })),
      )
    )
      break;
    cursor = last.id;
    progressed = true;
  }
  return progressed;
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
      skippedSegments: 0,
      remainingMessages: stats.count,
      compactedThroughAt: compactedTimestamp(cursor),
      summaries: [],
    };
  }
  const eligible = pending.slice(0, Math.min(eligibleCount, COMPACT_BATCH_SIZE * maxBatches));
  const segments = segmentBySilence(eligible, {
    silenceGapMs: 15 * 60 * 1000,
    maxSegmentMessages: COMPACT_BATCH_SIZE,
    maxSegmentTokens: 3_500,
  });

  const writtenSummaries: { slot: string; content: string }[] = [];
  let compactedMessages = 0;
  let skippedSegments = 0;
  let lastModelId: string | undefined;

  for (const seg of segments) {
    signal.throwIfAborted();
    const outcome = await summarizeCompactSegment(runner, agent, current, seg.messages, signal);
    lastModelId = outcome.modelId;
    const last = seg.messages.at(-1)!;
    if (outcome.skipped || !outcome.summaries.length) {
      if (!store.memory.advanceCompactedThrough(current.conversationKey, last.id, cursor)) break;
      skippedSegments++;
      cursor = last.id;
      compactedMessages += seg.messages.length;
      continue;
    }
    const speakers = [
      ...new Set(
        seg.messages
          .filter((m) => !m.self)
          .map((m) => m.message.sender.nickname?.trim() || m.message.sender.userId),
      ),
    ];
    const committed = store.memory.commitDigests(
      seg.messages[0]!,
      last,
      cursor,
      outcome.summaries.map(({ slot, content, evidence }) => ({
        topic: slot,
        summary: content,
        speakers,
        messageCount: seg.messages.length,
        ...(evidence ? { evidence } : {}),
      })),
    );
    if (!committed) {
      if (compactedMessages === 0) {
        const stats = store.archive.uncompactedStats(current.conversationKey, cursor, current.id);
        return {
          compacted: false,
          reason: "压缩结果未能写入（可能存在并发压缩或摘要槽位已被人工锁定）",
          compactedMessages: 0,
          skippedSegments,
          remainingMessages: stats.count,
          compactedThroughAt: compactedTimestamp(cursor),
          summaries: [],
          modelId: lastModelId,
        };
      }
      break;
    }
    cursor = last.id;
    compactedMessages += seg.messages.length;
    writtenSummaries.push(...outcome.summaries);
  }

  const remaining = store.archive.uncompactedStats(current.conversationKey, cursor, current.id);
  return {
    compacted: compactedMessages > 0,
    compactedMessages,
    skippedSegments,
    remainingMessages: remaining.count,
    compactedThroughAt: compactedTimestamp(cursor),
    summaries: writtenSummaries,
    ...(lastModelId ? { modelId: lastModelId } : {}),
  };
}
