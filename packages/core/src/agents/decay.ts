import { messageText } from "@agent-platform/protocol";
import type { ArchivedMessage } from "@agent-platform/store";
import { formatLocalTime, type RecalledMemory } from "./context.js";

export type HeatTier = "hot" | "warm" | "cooling" | "cold";

export interface DecayMetrics {
  weight: number;
  heat: HeatTier;
  elapsedMinutes: number;
  messagesSince: number;
  mentionCount: number;
  followUpCount: number;
  doNotChase: boolean;
}

export interface PendingQuestionDecay {
  at: string;
  askedTo: string;
  excerpt: string;
  elapsedMinutes: number;
  messagesSince: number;
  weight: number;
  heat: HeatTier;
  doNotChase: boolean;
}

export interface TopicDecayEntry {
  topic: string;
  source: "memory" | "active_chat";
  speakers: string[];
  lastAt: string;
  mentionCount: number;
  elapsedMinutes: number;
  messagesSince: number;
  weight: number;
  heat: HeatTier;
  doNotChase: boolean;
}

export interface ConversationDecayContext {
  rules: string;
  pendingQuestions: PendingQuestionDecay[];
  recentTopics: TopicDecayEntry[];
}

export interface ScoredMemoryItem {
  id: string;
  scope: "conversation" | "speaker";
  tier: "user_long" | "group_short" | "group_long";
  kind: string;
  slot: string;
  content: string;
  validFrom: string;
  evidenceId: string | null;
  repeatCount: number;
  elapsedMinutes: number;
  weight: number;
  heat: HeatTier;
}

export const TOPIC_TIME_HALF_LIFE_MINUTES = 25;
export const TOPIC_MESSAGE_HALF_LIFE = 10;
export const QUESTION_TIME_HALF_LIFE_MINUTES = 10;
export const QUESTION_MESSAGE_HALF_LIFE = 5;
export const LONG_MEMORY_HALF_LIFE_MINUTES = 30 * 24 * 60; // 30 days

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

export function heatFromWeight(weight: number): HeatTier {
  if (weight >= 0.7) return "hot";
  if (weight >= 0.4) return "warm";
  if (weight >= 0.18) return "cooling";
  return "cold";
}

/**
 * Computes a combined decay weight from elapsed wall-clock minutes, intervening message count,
 * repeat mentions, and unanswered follow-up count.
 */
export function computeDecay(input: {
  elapsedMinutes: number;
  messagesSince: number;
  mentionCount?: number;
  followUpCount?: number;
  timeHalfLifeMinutes?: number;
  messageHalfLife?: number;
}): DecayMetrics {
  const elapsedMinutes = Math.max(
    0,
    Number.isFinite(input.elapsedMinutes) ? input.elapsedMinutes : 0,
  );
  const messagesSince = Math.max(0, Math.floor(input.messagesSince));
  const mentionCount = Math.max(1, Math.floor(input.mentionCount ?? 1));
  const followUpCount = Math.max(0, Math.floor(input.followUpCount ?? 0));
  const timeHalfLife = Math.max(1, input.timeHalfLifeMinutes ?? TOPIC_TIME_HALF_LIFE_MINUTES);
  const msgHalfLife = Math.max(1, input.messageHalfLife ?? TOPIC_MESSAGE_HALF_LIFE);

  const timeFactor = 0.5 ** (elapsedMinutes / timeHalfLife);
  const msgFactor = 0.5 ** (messagesSince / msgHalfLife);
  // Multiplicative decay: EITHER long wall-clock time OR many intervening messages cools the topic.
  const baseWeight = timeFactor * msgFactor;
  // Repeatedly chasing an unanswered topic suppresses weight unless it was just re-raised.
  const freshlyReheated = messagesSince <= 2 && elapsedMinutes <= 5;
  const repeatSuppression =
    freshlyReheated || followUpCount === 0 ? 1 : 1 / (1 + followUpCount * 0.85);
  // Slight fatigue when the same topic has already been repeated many times and is no longer immediate.
  const saturationPenalty =
    !freshlyReheated && mentionCount >= 4 && (messagesSince >= 6 || elapsedMinutes >= 15)
      ? 0.75
      : 1;
  const weight = round2(
    Math.max(0, Math.min(1, baseWeight * repeatSuppression * saturationPenalty)),
  );
  const heat = heatFromWeight(weight);
  const doNotChase =
    heat === "cold" ||
    heat === "cooling" ||
    (followUpCount >= 1 && (messagesSince >= 4 || elapsedMinutes >= 8));

  return {
    weight,
    heat,
    elapsedMinutes: Math.round(elapsedMinutes),
    messagesSince,
    mentionCount,
    followUpCount,
    doNotChase,
  };
}

/**
 * Scores and ranks recalled long-term and short-term memories by recency + repeat reinforcement
 * while keeping stale entries retrievable (never deleted).
 */
export function scoreAndSortMemory(
  memory: RecalledMemory,
  nowIso: string,
  history: readonly ArchivedMessage[],
): ScoredMemoryItem[] {
  const nowMs = Date.parse(nowIso);
  const totalHistory = history.length;
  const indexById = new Map(history.map((m, idx) => [m.id, idx]));

  const scored: ScoredMemoryItem[] = memory.map((item) => {
    const validMs = Date.parse(item.validFrom);
    const elapsedMinutes =
      Number.isFinite(nowMs) && Number.isFinite(validMs)
        ? Math.max(0, (nowMs - validMs) / 60_000)
        : 0;
    const isShort = item.subject === "group" && item.kind === "summary";
    const evIdx = item.evidenceId ? indexById.get(item.evidenceId) : undefined;
    const messagesSince =
      evIdx !== undefined ? Math.max(0, totalHistory - 1 - evIdx) : isShort ? 12 : 0;
    const repeatCount = Math.max(1, item.revision);

    let weight: number;
    if (isShort) {
      weight = computeDecay({
        elapsedMinutes,
        messagesSince,
        mentionCount: repeatCount,
        timeHalfLifeMinutes: 90,
        messageHalfLife: 24,
      }).weight;
    } else {
      const timeFactor = 0.5 ** (elapsedMinutes / LONG_MEMORY_HALF_LIFE_MINUTES);
      // Repeated reinforcement gently boosts long-term user/group facts, capped at 1.0.
      const reinforcement = Math.min(1.25, 1 + (repeatCount - 1) * 0.08);
      // Keep a floor of 0.15 so durable facts stay readable even after months.
      weight = round2(Math.max(0.15, Math.min(1, timeFactor * reinforcement)));
    }

    return {
      id: item.id,
      scope: item.subject === "group" ? "conversation" : "speaker",
      tier:
        item.subject !== "group"
          ? "user_long"
          : item.kind === "summary"
            ? "group_short"
            : "group_long",
      kind: item.kind,
      slot: item.slot,
      content: item.content,
      validFrom: item.validFrom,
      evidenceId: item.evidenceId,
      repeatCount,
      elapsedMinutes: Math.round(elapsedMinutes),
      weight,
      heat: heatFromWeight(weight),
    };
  });

  return scored.sort((a, b) => {
    if (b.weight !== a.weight) return b.weight - a.weight;
    return b.validFrom.localeCompare(a.validFrom);
  });
}

function normalizeTopicKey(text: string): string {
  return text
    .toLowerCase()
    .replace(/[\s\p{P}\p{S}]+/gu, "")
    .slice(0, 24);
}

/**
 * Extracts dynamic topic & unanswered-question decay metadata from recent messages + stored
 * group memories so the assistant avoids chasing cooled topics or repeating already-asked questions.
 */
export function buildConversationDecay(
  current: ArchivedMessage,
  history: readonly ArchivedMessage[],
  memory: RecalledMemory,
  nowIso: string,
  botUserId = "bot",
): ConversationDecayContext | undefined {
  const nowMs = Date.parse(nowIso);
  const previous = history.filter((item) => item.id !== current.id);
  const totalPrev = previous.length;
  const messageByExternalId = new Map(previous.map((item) => [item.message.messageId, item]));

  // 1. Track recent questions asked BY the assistant that have aged without a direct follow-up.
  const pendingQuestions: PendingQuestionDecay[] = [];
  let lastHumanSpeaker: { userId: string; name: string } | null = null;
  const assistantFollowUps: Array<{
    idx: number;
    at: string;
    sentAtMs: number;
    targetUserId: string | null;
    askedTo: string;
    excerpt: string;
  }> = [];

  for (let i = 0; i < totalPrev; i++) {
    const item = previous[i]!;
    if (!item.self) {
      lastHumanSpeaker = {
        userId: item.message.sender.userId,
        name: item.message.sender.nickname?.trim() || item.message.sender.userId,
      };
      continue;
    }
    const text = messageText(item.message).replace(/\s+/g, " ").trim();
    if (!/[？?]/.test(text)) continue;
    const quoteSeg = item.message.segments.find((seg) => seg.type === "quote");
    const quotedTarget = quoteSeg ? messageByExternalId.get(quoteSeg.messageId) : undefined;
    const targetUserId = quotedTarget
      ? quotedTarget.message.sender.userId
      : (lastHumanSpeaker?.userId ?? null);
    const askedTo = quotedTarget
      ? quotedTarget.message.sender.nickname?.trim() || quotedTarget.message.sender.userId
      : (lastHumanSpeaker?.name ?? "群友");
    const sentAtMs = Date.parse(item.message.sentAt);
    assistantFollowUps.push({
      idx: i,
      at: formatLocalTime(item.message.sentAt),
      sentAtMs,
      targetUserId,
      askedTo,
      excerpt: text.slice(0, 100),
    });
  }

  for (const q of assistantFollowUps.slice(-4)) {
    const messagesSince = Math.max(0, totalPrev - 1 - q.idx);
    // Check if the addressed user already replied after this question.
    const repliedByTarget =
      q.targetUserId !== null &&
      previous
        .slice(q.idx + 1)
        .some((later) => !later.self && later.message.sender.userId === q.targetUserId);
    if (repliedByTarget) continue;
    const elapsedMinutes =
      Number.isFinite(nowMs) && Number.isFinite(q.sentAtMs)
        ? Math.max(0, (nowMs - q.sentAtMs) / 60_000)
        : 0;
    const metrics = computeDecay({
      elapsedMinutes,
      messagesSince,
      followUpCount: 1,
      timeHalfLifeMinutes: QUESTION_TIME_HALF_LIFE_MINUTES,
      messageHalfLife: QUESTION_MESSAGE_HALF_LIFE,
    });
    if (messagesSince >= 2 || elapsedMinutes >= 5) {
      pendingQuestions.push({
        at: q.at,
        askedTo: q.askedTo,
        excerpt: q.excerpt,
        elapsedMinutes: metrics.elapsedMinutes,
        messagesSince: metrics.messagesSince,
        weight: metrics.weight,
        heat: metrics.heat,
        doNotChase: metrics.doNotChase,
      });
    }
  }

  // 2. Track group topics from both persisted group memories and recent member questions to the bot.
  const topicMap = new Map<string, TopicDecayEntry>();
  const indexById = new Map(previous.map((item, idx) => [item.id, idx]));

  for (const item of memory) {
    if (item.subject !== "group") continue;
    if (
      item.kind !== "summary" &&
      item.kind !== "background" &&
      item.kind !== "consensus" &&
      item.kind !== "decision"
    ) {
      continue;
    }
    const validMs = Date.parse(item.validFrom);
    const elapsedMinutes =
      Number.isFinite(nowMs) && Number.isFinite(validMs)
        ? Math.max(0, (nowMs - validMs) / 60_000)
        : 0;
    const evIdx = item.evidenceId ? indexById.get(item.evidenceId) : undefined;
    const messagesSince = evIdx !== undefined ? Math.max(0, totalPrev - 1 - evIdx) : totalPrev;
    const metrics = computeDecay({
      elapsedMinutes,
      messagesSince,
      mentionCount: Math.max(1, item.revision),
    });
    const key = normalizeTopicKey(item.slot) || item.id;
    topicMap.set(key, {
      topic: `${item.slot}：${item.content.replace(/\s+/g, " ").trim().slice(0, 90)}`,
      source: "memory",
      speakers: [],
      lastAt: formatLocalTime(item.validFrom),
      mentionCount: Math.max(1, item.revision),
      elapsedMinutes: metrics.elapsedMinutes,
      messagesSince: metrics.messagesSince,
      weight: metrics.weight,
      heat: metrics.heat,
      doNotChase: metrics.doNotChase,
    });
  }

  // Also capture recent questions / topics raised to the bot inside the live window.
  for (let i = Math.max(0, totalPrev - 24); i < totalPrev; i++) {
    const item = previous[i]!;
    if (item.self) continue;
    const mentionsBot = item.message.segments.some(
      (seg) => seg.type === "mention" && seg.user.userId === botUserId,
    );
    const raw = messageText(item.message).replace(/\s+/g, " ").trim();
    if (!raw || raw.length < 6) continue;
    if (!mentionsBot && !/[？?]/.test(raw)) continue;
    const speaker = item.message.sender.nickname?.trim() || item.message.sender.userId;
    const key = normalizeTopicKey(raw);
    if (!key) continue;
    const sentAtMs = Date.parse(item.message.sentAt);
    const elapsedMinutes =
      Number.isFinite(nowMs) && Number.isFinite(sentAtMs)
        ? Math.max(0, (nowMs - sentAtMs) / 60_000)
        : 0;
    const messagesSince = Math.max(0, totalPrev - 1 - i);
    const existing = topicMap.get(key);
    const mentionCount = (existing?.mentionCount ?? 0) + 1;
    const speakers = [...new Set([...(existing?.speakers ?? []), speaker])];
    const metrics = computeDecay({
      elapsedMinutes,
      messagesSince,
      mentionCount,
    });
    topicMap.set(key, {
      topic: raw.slice(0, 90),
      source: "active_chat",
      speakers,
      lastAt: formatLocalTime(item.message.sentAt),
      mentionCount,
      elapsedMinutes: metrics.elapsedMinutes,
      messagesSince: metrics.messagesSince,
      weight: metrics.weight,
      heat: metrics.heat,
      doNotChase: metrics.doNotChase,
    });
  }

  const recentTopics = [...topicMap.values()].sort((a, b) => b.weight - a.weight).slice(0, 8);

  if (!pendingQuestions.length && !recentTopics.length) return undefined;

  return {
    rules:
      "heat=cooling/cold 或 doNotChase=true 的旧话题与未回复追问视为已自然降温，不要再反复追着问或硬拉回旧话头；仅当当前发言人主动重提时才自然接续。",
    pendingQuestions,
    recentTopics,
  };
}
