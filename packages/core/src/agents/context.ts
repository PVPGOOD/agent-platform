import { messageText, now, type Message, type Role, type UserRef } from "@agent-platform/protocol";
import type { ArchivedMessage, PlatformStore } from "@agent-platform/store";

const quoteLimit = 4;
const quoteTextLimit = 1000;
const defaultTimeZone = "Asia/Shanghai";

export type RecalledMemory = ReturnType<PlatformStore["memory"]["recall"]>;

export function mentionLabel(user: UserRef, botUserId: string): string {
  return `@${user.userId === botUserId ? "你" : user.nickname?.trim() || user.userId}`;
}

export function contextualMessageText(message: Message, botUserId: string): string {
  return messageText(message, (user) => mentionLabel(user, botUserId));
}

export function formatLocalTime(iso: string, timeZone = defaultTimeZone): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return new Intl.DateTimeFormat("sv-SE", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).format(date);
}

/**
 * L1 lightweight memory card (~150-250 tokens) for the turn router and persona-free execution
 * layer so search / repo / research workers know the speaker's stack, active projects, and
 * identity without loading the full L2 memory store.
 */
export function extractLightMemoryCard(memory: RecalledMemory): string {
  if (!memory.length) return "";
  const sorted = [...memory].sort((a, b) => {
    const aSpeaker = a.subject !== "group" ? 0 : 1;
    const bSpeaker = b.subject !== "group" ? 0 : 1;
    return aSpeaker - bSpeaker;
  });
  return sorted
    .slice(0, 6)
    .map((item) => {
      const scope = item.subject === "group" ? "群背景" : "用户";
      const label = item.slot || item.kind;
      const text = item.content.replace(/\s+/g, " ").trim().slice(0, 120);
      return `- [${scope}/${label}] ${text}`;
    })
    .join("\n");
}

export interface PartitionedHistory {
  /** Direct turns between the current speaker and the assistant (plus explicit quotes). */
  direct: ArchivedMessage[];
  /** Low-weight ambient chatter from other group members, excluded from the primary messages stream. */
  ambient: string[];
}

/**
 * Structurally isolates a group chat's message stream so bystander chatter from other members
 * never sits directly inside the user/assistant dialogue stream as a competing user turn.
 */
export function partitionGroupHistory(
  recent: readonly ArchivedMessage[],
  current: ArchivedMessage,
  quoted: readonly ArchivedMessage[],
  botUserId = "bot",
): PartitionedHistory {
  const previous = recent.filter((item) => item.id !== current.id);
  if (current.message.conversation.kind === "private") {
    return { direct: [...previous], ambient: [] };
  }
  const speakerId = current.message.sender.userId;
  const quotedIds = new Set(quoted.map((item) => item.id));
  const messageByExternalId = new Map(previous.map((item) => [item.message.messageId, item]));
  const direct: ArchivedMessage[] = [];
  const ambient: string[] = [];
  let lastHumanUserId: string | null = null;
  let lastSelfTargetUserId: string | null = null;
  let lastSelfSentAtMs = 0;

  for (const item of previous) {
    if (!item.self) {
      lastHumanUserId = item.message.sender.userId;
      if (item.message.sender.userId === speakerId || quotedIds.has(item.id)) {
        direct.push(item);
      } else {
        const who = item.message.sender.nickname?.trim() || item.message.sender.userId;
        const snippet = contextualMessageText(item.message, botUserId)
          .replace(/\s+/g, " ")
          .trim()
          .slice(0, 100);
        if (snippet) ambient.push(`[${formatLocalTime(item.message.sentAt)} ${who}] ${snippet}`);
      }
      continue;
    }

    const quoteSeg = item.message.segments.find((seg) => seg.type === "quote");
    const quotedTarget = quoteSeg ? messageByExternalId.get(quoteSeg.messageId) : undefined;
    const sentAtMs = Date.parse(item.message.sentAt);
    const isContinuationBubble: boolean =
      !quoteSeg &&
      lastSelfTargetUserId !== null &&
      Number.isFinite(sentAtMs) &&
      lastSelfSentAtMs > 0 &&
      Math.abs(sentAtMs - lastSelfSentAtMs) <= 60_000;
    const targetUserId: string | null = quotedTarget
      ? quotedTarget.message.sender.userId
      : isContinuationBubble
        ? lastSelfTargetUserId
        : lastHumanUserId;
    lastSelfTargetUserId = targetUserId;
    if (Number.isFinite(sentAtMs)) lastSelfSentAtMs = sentAtMs;

    const addressedToSpeaker =
      quotedIds.has(item.id) || targetUserId === speakerId || targetUserId === null;

    if (addressedToSpeaker) {
      direct.push(item);
    } else {
      const snippet = contextualMessageText(item.message, botUserId)
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, 100);
      if (snippet) ambient.push(`[${formatLocalTime(item.message.sentAt)} Agent] ${snippet}`);
    }
  }

  return { direct, ambient: ambient.slice(-16) };
}

export function actorContext({ platformRole, ...sender }: UserRef, role: Role) {
  return { ...sender, role, ...(platformRole ? { groupRole: platformRole } : {}) };
}

export interface ContextWindowSummary {
  uncompactedMessages: number;
  loadedHistoryMessages: number;
  estimatedActiveTokens: number;
  contextBudgetTokens: number;
  autoCompactThresholdPercent: number;
  pollutedResearchTurns: number;
  hasCompacted: boolean;
  compactedThroughAt: string | null;
  activeSummaryCount: number;
}

export function assembleContext(
  current: ArchivedMessage,
  history: ArchivedMessage[],
  role: Role,
  quoted: ArchivedMessage[],
  memory: RecalledMemory,
  replyDelimiters?: { start: string; end: string },
  botUserId = "bot",
  ambientChatter?: readonly string[],
  contextWindow?: ContextWindowSummary,
): string {
  const currentIso = now();
  const localTime = formatLocalTime(currentIso);
  const members = new Map<string, Omit<UserRef, "platformRole"> & { groupRole?: string }>();
  if (current.message.conversation.kind !== "private") {
    const observed = history
      .filter(
        (item) =>
          !item.self &&
          item.connectorId === current.connectorId &&
          item.conversationKey === current.conversationKey &&
          item.id !== current.id,
      )
      .sort((a, b) => a.message.sentAt.localeCompare(b.message.sentAt));
    for (const item of [...observed, current]) {
      if (item.self) continue;
      const { platformRole, ...sender } = item.message.sender;
      members.set(`${sender.platform}:${sender.userId}`, {
        ...sender,
        ...(platformRole ? { groupRole: platformRole } : {}),
      });
    }
  }
  // Stable instructions stay in system; dynamic data is passed separately at the end.
  return JSON.stringify({
    conversation: current.message.conversation,
    historyMessageCount: history.length,
    ...(contextWindow ? { contextWindow } : {}),
    actor: actorContext(current.message.sender, role),
    ...(members.size ? { observedGroupMembers: [...members.values()] } : {}),
    time: currentIso,
    date: localTime.slice(0, 10),
    localTime,
    timezone: defaultTimeZone,
    ...(replyDelimiters ? { replyDelimiters } : {}),
    ...(ambientChatter?.length ? { ambientGroupContext: ambientChatter } : {}),
    ...(memory.length
      ? {
          memory: memory.map(({ id, subject, kind, slot, content, validFrom, evidenceId }) => ({
            id,
            scope: subject === "group" ? "conversation" : "speaker",
            tier:
              subject !== "group" ? "user_long" : kind === "summary" ? "group_short" : "group_long",
            kind,
            slot,
            content,
            validFrom,
            evidenceId,
          })),
        }
      : {}),
    ...(quoted.length
      ? {
          quotedMessages: quoted.slice(0, quoteLimit).map(({ id, message, self }) => {
            const text = Array.from(contextualMessageText(message, botUserId));
            return {
              archiveId: id,
              sender: message.sender.nickname ?? message.sender.userId,
              sentAt: message.sentAt,
              fromAssistant: self,
              excerpt: text.slice(0, quoteTextLimit).join(""),
              truncated: text.length > quoteTextLimit,
            };
          }),
        }
      : {}),
  });
}
