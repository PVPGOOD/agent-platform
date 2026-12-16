import { messageText, now, type Message, type Role, type UserRef } from "@agent-platform/protocol";
import type { ArchivedMessage, PlatformStore } from "@agent-platform/store";
import {
  buildConversationDecay,
  scoreAndSortMemory,
  type ConversationDecayContext,
} from "./decay.js";

const quoteLimit = 4;
const quoteTextLimit = 1000;
const defaultTimeZone = "Asia/Shanghai";
const ACTIVE_THREAD_WINDOW_MS = 15 * 60 * 1000;
const ACTIVE_THREAD_MAX_ENTRIES = 12;
const ACTIVE_THREAD_TEXT_LIMIT = 800;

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

export interface ActiveThreadEntry {
  at: string;
  speaker: string;
  role: "user" | "assistant";
  replyTo?: string;
  text: string;
}

export interface PartitionedHistory {
  /** Zone 1: Direct turns between the current speaker and the assistant (plus explicit quotes). */
  direct: ArchivedMessage[];
  /**
   * Zone 2: Recent active dialogue between the assistant and OTHER group members (kept full and
   * untruncated within the recent window) so another member who jumps into the ongoing discussion
   * and @mentions the assistant can seamlessly pick up the thread without mixing bystander chatter.
   */
  activeThread: ActiveThreadEntry[];
  /** Zone 3: Low-weight ambient side chatter between other group members, excluded from the primary stream. */
  ambient: string[];
}

/**
 * Three-zone structural isolation for group chats:
 * 1) `direct`: messages directly between the current speaker and the assistant (+ explicit quotes).
 * 2) `activeThread`: recent active turns between the assistant and OTHER members (untruncated),
 *    preserving continuity when a group member joins an ongoing conversation with the assistant.
 * 3) `ambient`: unrelated bystander chatter between other members (short snippets).
 */
export function partitionGroupHistory(
  recent: readonly ArchivedMessage[],
  current: ArchivedMessage,
  quoted: readonly ArchivedMessage[],
  botUserId = "bot",
): PartitionedHistory {
  const previous = recent.filter((item) => item.id !== current.id);
  if (current.message.conversation.kind === "private") {
    return { direct: [...previous], activeThread: [], ambient: [] };
  }
  const speakerId = current.message.sender.userId;
  const quotedIds = new Set(quoted.map((item) => item.id));
  const messageByExternalId = new Map(previous.map((item) => [item.message.messageId, item]));
  const currentMs = Date.parse(current.message.sentAt);

  // First pass: resolve each assistant message's addressee and identify other-speaker active threads.
  const assistantTargetById = new Map<string, { userId: string | null; name: string | null }>();
  const activeOtherMessageIds = new Set<string>();
  const lastHumanByUserId = new Map<string, ArchivedMessage>();
  let lastHuman: ArchivedMessage | null = null;
  let lastSelfTarget: { userId: string | null; name: string | null } = {
    userId: null,
    name: null,
  };
  let lastSelfSentAtMs = 0;

  for (const item of previous) {
    if (!item.self) {
      lastHuman = item;
      lastHumanByUserId.set(item.message.sender.userId, item);
      // Other member explicitly @mentioning bot or quoting bot belongs to an active bot thread.
      if (item.message.sender.userId !== speakerId && !quotedIds.has(item.id)) {
        const mentionsBot = item.message.segments.some(
          (seg) => seg.type === "mention" && seg.user.userId === botUserId,
        );
        const quoteSeg = item.message.segments.find((seg) => seg.type === "quote");
        const quotesBot = Boolean(quoteSeg && messageByExternalId.get(quoteSeg.messageId)?.self);
        if (mentionsBot || quotesBot) {
          activeOtherMessageIds.add(item.id);
        }
      }
      continue;
    }

    const quoteSeg = item.message.segments.find((seg) => seg.type === "quote");
    const quotedTarget = quoteSeg ? messageByExternalId.get(quoteSeg.messageId) : undefined;
    const mentionUser = !quoteSeg
      ? item.message.segments.flatMap((seg) =>
          seg.type === "mention" && seg.user.userId !== botUserId ? [seg.user] : [],
        )[0]
      : undefined;
    const mentionedTarget = mentionUser ? lastHumanByUserId.get(mentionUser.userId) : undefined;
    const sentAtMs = Date.parse(item.message.sentAt);
    const isContinuationBubble: boolean =
      !quoteSeg &&
      !mentionUser &&
      lastSelfTarget.userId !== null &&
      Number.isFinite(sentAtMs) &&
      lastSelfSentAtMs > 0 &&
      Math.abs(sentAtMs - lastSelfSentAtMs) <= 60_000;
    const targetMsg = quotedTarget
      ? quotedTarget
      : mentionedTarget
        ? mentionedTarget
        : isContinuationBubble
          ? lastHumanByUserId.get(lastSelfTarget.userId!)
          : lastHuman;
    const targetUserId = quotedTarget
      ? quotedTarget.message.sender.userId
      : mentionUser
        ? mentionUser.userId
        : isContinuationBubble
          ? lastSelfTarget.userId
          : (lastHuman?.message.sender.userId ?? null);
    const targetName = targetMsg
      ? targetMsg.message.sender.nickname?.trim() || targetMsg.message.sender.userId
      : (mentionUser?.nickname?.trim() ?? mentionUser?.userId ?? lastSelfTarget.name);
    lastSelfTarget = { userId: targetUserId, name: targetName };
    if (Number.isFinite(sentAtMs)) lastSelfSentAtMs = sentAtMs;
    assistantTargetById.set(item.id, { userId: targetUserId, name: targetName });

    const addressedToSpeaker =
      quotedIds.has(item.id) || targetUserId === speakerId || targetUserId === null;
    if (!addressedToSpeaker) {
      activeOtherMessageIds.add(item.id);
      if (
        targetMsg &&
        targetMsg.message.sender.userId !== speakerId &&
        !quotedIds.has(targetMsg.id)
      ) {
        activeOtherMessageIds.add(targetMsg.id);
      }
    }
  }

  // Second pass: route each historical message into Zone 1 (direct), Zone 2 (activeThread), or Zone 3 (ambient).
  const direct: ArchivedMessage[] = [];
  const activeThread: ActiveThreadEntry[] = [];
  const ambient: string[] = [];

  for (const item of previous) {
    const itemMs = Date.parse(item.message.sentAt);
    const withinActiveWindow =
      !Number.isFinite(currentMs) ||
      !Number.isFinite(itemMs) ||
      Math.max(0, currentMs - itemMs) <= ACTIVE_THREAD_WINDOW_MS;

    if (!item.self) {
      if (item.message.sender.userId === speakerId || quotedIds.has(item.id)) {
        direct.push(item);
      } else if (activeOtherMessageIds.has(item.id) && withinActiveWindow) {
        const who = item.message.sender.nickname?.trim() || item.message.sender.userId;
        const text = contextualMessageText(item.message, botUserId)
          .replace(/\s+/g, " ")
          .trim()
          .slice(0, ACTIVE_THREAD_TEXT_LIMIT);
        if (text) {
          activeThread.push({
            at: formatLocalTime(item.message.sentAt),
            speaker: who,
            role: "user",
            text,
          });
        }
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

    const target = assistantTargetById.get(item.id);
    const addressedToSpeaker =
      quotedIds.has(item.id) || target?.userId === speakerId || target?.userId === null;
    if (addressedToSpeaker) {
      direct.push(item);
    } else if (withinActiveWindow) {
      const text = contextualMessageText(item.message, botUserId)
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, ACTIVE_THREAD_TEXT_LIMIT);
      if (text) {
        activeThread.push({
          at: formatLocalTime(item.message.sentAt),
          speaker: "Agent",
          role: "assistant",
          ...(target?.name ? { replyTo: target.name } : {}),
          text,
        });
      }
    } else {
      const snippet = contextualMessageText(item.message, botUserId)
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, 100);
      if (snippet) ambient.push(`[${formatLocalTime(item.message.sentAt)} Agent] ${snippet}`);
    }
  }

  return {
    direct,
    activeThread: activeThread.slice(-ACTIVE_THREAD_MAX_ENTRIES),
    ambient: ambient.slice(-16),
  };
}

export function actorContext({ platformRole, ...sender }: UserRef, role: Role) {
  return { ...sender, role, ...(platformRole ? { groupRole: platformRole } : {}) };
}

export function messageSource(archived: ArchivedMessage): "simulator" | "connector" {
  return archived.connectorId.startsWith("mock-") && archived.message.sender.platform === "mock"
    ? "simulator"
    : "connector";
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
  activeGroupThread?: readonly ActiveThreadEntry[],
  topicDecay?: ConversationDecayContext,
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
  const scoredMemory = memory.length ? scoreAndSortMemory(memory, currentIso, history) : [];
  const computedDecay =
    topicDecay ?? buildConversationDecay(current, history, memory, currentIso, botUserId);

  // Stable instructions stay in system; dynamic data is passed separately at the end.
  return JSON.stringify({
    conversation: current.message.conversation,
    messageSource: messageSource(current),
    historyMessageCount: history.length,
    ...(contextWindow ? { contextWindow } : {}),
    actor: actorContext(current.message.sender, role),
    ...(members.size ? { observedGroupMembers: [...members.values()] } : {}),
    time: currentIso,
    date: localTime.slice(0, 10),
    localTime,
    timezone: defaultTimeZone,
    ...(replyDelimiters ? { replyDelimiters } : {}),
    ...(activeGroupThread?.length ? { activeGroupThread } : {}),
    ...(ambientChatter?.length ? { ambientGroupContext: ambientChatter } : {}),
    ...(computedDecay ? { topicDecay: computedDecay } : {}),
    ...(scoredMemory.length ? { memory: scoredMemory } : {}),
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
