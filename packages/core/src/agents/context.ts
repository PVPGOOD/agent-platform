import { messageText, now, type Message, type Role, type UserRef } from "@agent-platform/protocol";
import type { ArchivedMessage, PlatformStore } from "@agent-platform/store";
import {
  buildConversationDecay,
  EPISODIC_L1_MIN_WEIGHT,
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

export interface MemoryIndexEntry {
  slot: string;
  kind: string;
  horizon: string;
  heat: string;
  weight: number;
  ageLabel: string;
  tags: string[];
}

/**
 * Task-scoped progressive memory card for subagents (`coding` / `research`) so they can
 * personalize research focus, tech stack, maintained projects, and communication style
 * without leaking unrelated lifestyle/private health memories.
 */
export function extractSubagentMemoryCard(
  memory: RecalledMemory,
  template: string,
  tasks: readonly string[],
  nowIso = now(),
): {
  communicationStyle: string[];
  relevantMemory: {
    slot: string;
    kind: string;
    horizon: string;
    ageLabel: string;
    content: string;
  }[];
} | null {
  if (!memory.length) return null;
  const scored = scoreAndSortMemory(memory, nowIso, []).filter(
    (item) => !(item.horizon === "short" && item.weight < EPISODIC_L1_MIN_WEIGHT),
  );
  const taskText = tasks.join(" ").toLowerCase();
  const codingHint =
    /项目|生态|仓库|技术|代码|语言|框架|开发|工具|环境|设备|系统|架构|运维|维护|github|git|pr|编程|前端|后端|agent/i;
  const communicationHint = /沟通|表达|回答|风格|雷点|边界|偏好|结论|篇幅/;

  const communicationStyle: string[] = [];
  const relevantMemory: {
    slot: string;
    kind: string;
    horizon: string;
    ageLabel: string;
    content: string;
  }[] = [];

  for (const item of scored) {
    if (item.scope !== "speaker") continue;
    const hay = `${item.slot} ${item.tags.join(" ")} ${item.content}`;
    if (item.activation === "global" && item.kind === "preference" && communicationHint.test(hay)) {
      communicationStyle.push(`[${item.slot}] ${item.content.slice(0, 180)}`);
      continue;
    }
    if (item.horizon === "short") continue;
    const tagMatched = item.tags.some((tag) => {
      const lower = tag.toLowerCase();
      return lower.length >= 2 && taskText.includes(lower);
    });
    const slotStem = item.slot
      .replace(/^(?:项目|生态|关注|阶段|偏好|喜好)[：:\s]+/, "")
      .trim()
      .toLowerCase();
    const slotMatched = slotStem.length >= 2 && taskText.includes(slotStem);
    const domainMatched =
      template === "coding"
        ? codingHint.test(hay)
        : item.horizon === "medium" || codingHint.test(hay);
    if (tagMatched || slotMatched || domainMatched) {
      relevantMemory.push({
        slot: item.slot,
        kind: item.kind,
        horizon: item.horizon,
        ageLabel: item.ageLabel,
        content: item.content.slice(0, 260),
      });
    }
  }

  const trimmedStyle = communicationStyle.slice(0, 4);
  const trimmedRelevant = relevantMemory.slice(0, 6);
  if (!trimmedStyle.length && !trimmedRelevant.length) return null;
  return { communicationStyle: trimmedStyle, relevantMemory: trimmedRelevant };
}

export interface ActiveThreadEntry {
  at: string;
  sentAt?: string;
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
const speakerKeyOf = (item: ArchivedMessage) => item.userId ?? item.message.sender.userId;

export interface PlatformIdentityResolver {
  userIdFor(archived: ArchivedMessage): string;
  displayNameFor(userId: string): string | null;
  groupNameFor?(conversationKey: string): string | null;
}

export function partitionGroupHistory(
  recent: readonly ArchivedMessage[],
  current: ArchivedMessage,
  quoted: readonly ArchivedMessage[],
  botUserId = "bot",
  identity?: PlatformIdentityResolver,
): PartitionedHistory {
  const previous = recent.filter((item) => item.id !== current.id);
  if (current.message.conversation.kind === "private") {
    return { direct: [...previous], activeThread: [], ambient: [] };
  }
  const keyOf = (item: ArchivedMessage) =>
    item.self ? "__bot__" : identity ? identity.userIdFor(item) : speakerKeyOf(item);
  const nameOf = (item: ArchivedMessage) => {
    if (item.self) return "Agent";
    const key = keyOf(item);
    return (
      (identity ? identity.displayNameFor(key) : null) ||
      item.message.sender.nickname?.trim() ||
      item.message.sender.userId
    );
  };
  const speakerId = keyOf(current);
  const quotedIds = new Set(quoted.map((item) => item.id));
  const messageByExternalId = new Map(previous.map((item) => [item.message.messageId, item]));
  const currentMs = Date.parse(current.message.sentAt);

  // First pass: resolve each assistant message's addressee and identify other-speaker active threads.
  const assistantTargetById = new Map<string, { userId: string | null; name: string | null }>();
  const activeOtherMessageIds = new Set<string>();
  const lastHumanByUserId = new Map<string, ArchivedMessage>();
  const lastHumanByExternalId = new Map<string, ArchivedMessage>();
  let lastHuman: ArchivedMessage | null = null;
  let lastSelfTarget: { userId: string | null; name: string | null } = {
    userId: null,
    name: null,
  };
  let lastSelfSentAtMs = 0;

  for (const item of previous) {
    if (!item.self) {
      lastHuman = item;
      const itemSpeaker = keyOf(item);
      lastHumanByUserId.set(itemSpeaker, item);
      lastHumanByExternalId.set(item.message.sender.userId, item);
      // Other member explicitly @mentioning bot or quoting bot belongs to an active bot thread.
      if (itemSpeaker !== speakerId && !quotedIds.has(item.id)) {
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
    const mentionedTarget = mentionUser
      ? (lastHumanByUserId.get(mentionUser.userId) ?? lastHumanByExternalId.get(mentionUser.userId))
      : undefined;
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
    const targetUserId = targetMsg
      ? keyOf(targetMsg)
      : mentionUser
        ? mentionUser.userId
        : isContinuationBubble
          ? lastSelfTarget.userId
          : null;
    const targetName = targetMsg
      ? nameOf(targetMsg)
      : (mentionUser?.nickname?.trim() ?? mentionUser?.userId ?? lastSelfTarget.name);
    lastSelfTarget = { userId: targetUserId, name: targetName };
    if (Number.isFinite(sentAtMs)) lastSelfSentAtMs = sentAtMs;
    assistantTargetById.set(item.id, { userId: targetUserId, name: targetName });

    const addressedToSpeaker =
      quotedIds.has(item.id) || targetUserId === speakerId || targetUserId === null;
    if (!addressedToSpeaker) {
      activeOtherMessageIds.add(item.id);
      if (targetMsg && keyOf(targetMsg) !== speakerId && !quotedIds.has(targetMsg.id)) {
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
      if (keyOf(item) === speakerId || quotedIds.has(item.id)) {
        direct.push(item);
      } else if (activeOtherMessageIds.has(item.id) && withinActiveWindow) {
        const who = nameOf(item);
        const text = contextualMessageText(item.message, botUserId)
          .replace(/\s+/g, " ")
          .trim()
          .slice(0, ACTIVE_THREAD_TEXT_LIMIT);
        if (text) {
          activeThread.push({
            at: formatLocalTime(item.message.sentAt),
            sentAt: item.message.sentAt,
            speaker: who,
            role: "user",
            text,
          });
        }
      } else {
        const who = nameOf(item);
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
          sentAt: item.message.sentAt,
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

export function actorContext(
  { platformRole, ...sender }: UserRef,
  role: Role,
  canonical?: { userId: string; displayName: string | null },
) {
  if (canonical) {
    return {
      userId: canonical.userId,
      nickname: canonical.displayName || sender.nickname || canonical.userId,
      ...(sender.avatarUrl ? { avatarUrl: sender.avatarUrl } : {}),
      role,
      ...(platformRole ? { groupRole: platformRole } : {}),
    };
  }
  return { ...sender, role, ...(platformRole ? { groupRole: platformRole } : {}) };
}

export function messageSource(archived: ArchivedMessage): "simulator" | "connector" {
  return archived.connectorId.startsWith("mock-") && archived.message.sender.platform === "mock"
    ? "simulator"
    : "connector";
}

const MARKDOWN_PLATFORMS = new Set([
  "mock",
  "web",
  "console",
  "discord",
  "feishu",
  "lark",
  "slack",
  "telegram",
  "matrix",
  "dingtalk",
]);

export function messageOutputFormat(archived: ArchivedMessage): "markdown" | "plain_im" {
  if (archived.message.supportsMarkdown !== undefined)
    return archived.message.supportsMarkdown ? "markdown" : "plain_im";
  const platform = (
    archived.message.conversation.platform ||
    archived.message.sender.platform ||
    ""
  )
    .trim()
    .toLowerCase();
  return MARKDOWN_PLATFORMS.has(platform) ? "markdown" : "plain_im";
}

export interface SystemEventContextItem {
  id: string;
  kind: string;
  title: string;
  summary: string;
  at: string;
  payload?: Record<string, unknown> | undefined;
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
  sessionDigests?: {
    topic: string;
    summary: string;
    startAt: string;
    endAt: string;
    messageCount: number;
    speakers: string[];
  }[];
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
  identity?: PlatformIdentityResolver,
  systemEvents?: readonly SystemEventContextItem[],
): string {
  const currentIso = now();
  const localTime = formatLocalTime(currentIso);
  const members = new Map<
    string,
    {
      platform?: string | undefined;
      userId: string;
      nickname?: string | undefined;
      avatarUrl?: string | undefined;
      groupRole?: string | undefined;
    }
  >();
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
      if (identity) {
        const canonicalId = identity.userIdFor(item);
        const canonicalName =
          identity.displayNameFor(canonicalId) || sender.nickname || canonicalId;
        members.set(canonicalId, {
          userId: canonicalId,
          nickname: canonicalName,
          ...(sender.avatarUrl ? { avatarUrl: sender.avatarUrl } : {}),
          ...(platformRole ? { groupRole: platformRole } : {}),
        });
      } else {
        members.set(`${sender.platform}:${sender.userId}`, {
          ...sender,
          ...(platformRole ? { groupRole: platformRole } : {}),
        });
      }
    }
  }
  const allScored = memory.length
    ? scoreAndSortMemory(memory, currentIso, history).filter(
        (item) => !(item.horizon === "short" && item.weight < EPISODIC_L1_MIN_WEIGHT),
      )
    : [];
  // Progressive memory exposure:
  // - `memory` carries always-on global user core (identity, personality/style, boundaries, hot/warm short states) + active group memories.
  // - `memoryIndex` carries compact 1-line directory entries for contextual domain memories (coffee, music, pets, projects, etc.)
  //   so the agent proactively reads relevant slots via `memory_recall` BEFORE answering or dispatching subagents, without cross-domain pollution.
  const activeMemory = allScored.filter(
    (item) => item.scope === "conversation" || item.activation === "global",
  );
  const memoryIndex: MemoryIndexEntry[] = allScored
    .filter((item) => item.scope === "speaker" && item.activation === "contextual")
    .map((item) => ({
      slot: item.slot,
      kind: item.kind,
      horizon: item.horizon,
      heat: item.heat,
      weight: item.weight,
      ageLabel: item.ageLabel,
      tags: item.tags,
    }));
  // Dynamic multi-turn re-activation (A -> B -> D -> E -> ... in the trailing dynamic context):
  // Score contextual memories against the entire active human turn sequence with recency decay
  // (zero hardcoded 2-turn cutoff, zero prefix KV-Cache churn) so the model plans its reply
  // dynamically based on whatever memories resonate with the evolving conversation.
  const humanTurns = [
    ...history
      .filter((item) => !item.self && item.id !== current.id)
      .map((item) => contextualMessageText(item.message, botUserId).toLowerCase()),
    contextualMessageText(current.message, botUserId).toLowerCase(),
  ].filter(Boolean);
  const scoredHits = allScored
    .filter((item) => item.scope === "speaker" && item.activation === "contextual")
    .map((item) => {
      const terms = [item.slot, ...item.tags]
        .map((t) => t.trim().toLowerCase())
        .filter((t) => t.length >= 2);
      if (!terms.length) return null;
      let score = 0;
      const lastIdx = humanTurns.length - 1;
      for (let i = lastIdx; i >= 0; i--) {
        const text = humanTurns[i]!;
        const hitCount = terms.reduce((sum, term) => sum + (text.includes(term) ? 1 : 0), 0);
        if (hitCount > 0) {
          // Recency decay across arbitrarily long chains (A->B->D->E->F->G)
          const distance = lastIdx - i;
          score += hitCount * 0.72 ** distance;
        }
      }
      if (score <= 0) return null;
      return {
        item,
        relevance: Math.round(Math.min(1, score * (0.6 + item.weight * 0.4)) * 100) / 100,
      };
    })
    .filter((entry): entry is NonNullable<typeof entry> => entry !== null)
    .sort((a, b) => b.relevance - a.relevance)
    .slice(0, 4);
  const activeMemoryHits = scoredHits.map(({ item, relevance }) => ({
    slot: item.slot,
    kind: item.kind,
    content: item.content,
    relevance,
    ageLabel: item.ageLabel,
    ...(item.tags.length ? { tags: item.tags } : {}),
  }));
  const computedDecay =
    topicDecay ?? buildConversationDecay(current, history, memory, currentIso, botUserId);

  const canonicalActor = identity
    ? (() => {
        const userId = identity.userIdFor(current);
        return { userId, displayName: identity.displayNameFor(userId) };
      })()
    : undefined;
  const resolvedConversation = identity
    ? {
        id: current.conversationKey,
        kind: current.message.conversation.kind,
        name:
          identity.groupNameFor?.(current.conversationKey) ||
          current.message.conversation.name ||
          current.message.conversation.conversationId,
        ...(current.message.conversation.memberCount !== undefined
          ? { memberCount: current.message.conversation.memberCount }
          : {}),
      }
    : current.message.conversation;

  // Stable instructions stay in system; dynamic data is passed separately at the end.
  return JSON.stringify({
    conversation: resolvedConversation,
    messageSource: messageSource(current),
    outputFormat: messageOutputFormat(current),
    historyMessageCount: history.length,
    ...(contextWindow ? { contextWindow } : {}),
    actor: actorContext(current.message.sender, role, canonicalActor),
    ...(members.size ? { observedGroupMembers: [...members.values()] } : {}),
    time: currentIso,
    date: localTime.slice(0, 10),
    localTime,
    timezone: defaultTimeZone,
    ...(replyDelimiters ? { replyDelimiters } : {}),
    ...(activeGroupThread?.length
      ? {
          activeGroupThread: activeGroupThread.map(({ sentAt: _, ...entry }) => entry),
        }
      : {}),
    ...(ambientChatter?.length ? { ambientGroupContext: ambientChatter } : {}),
    ...(computedDecay ? { topicDecay: computedDecay } : {}),
    ...(activeMemory.length ? { memory: activeMemory } : {}),
    ...(memoryIndex.length ? { memoryIndex } : {}),
    ...(activeMemoryHits.length ? { activeMemoryHits } : {}),
    ...(systemEvents?.length ? { systemEvents } : {}),
    ...(quoted.length
      ? {
          quotedMessages: quoted.slice(0, quoteLimit).map((q) => {
            const { id, message, self } = q;
            const text = Array.from(contextualMessageText(message, botUserId));
            const senderLabel = self
              ? (message.sender.nickname ?? message.sender.userId)
              : identity
                ? identity.displayNameFor(identity.userIdFor(q)) ||
                  message.sender.nickname ||
                  message.sender.userId
                : (message.sender.nickname ?? message.sender.userId);
            return {
              archiveId: id,
              sender: senderLabel,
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
