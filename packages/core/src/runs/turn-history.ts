import type { AgentDefinition } from "@agent-platform/domains";
import { messageText, type Role } from "@agent-platform/protocol";
import type { ArchivedMessage, PlatformStore, RunRecord } from "@agent-platform/store";
import {
  assembleContext,
  contextualMessageText,
  formatLocalTime,
  mentionLabel,
  partitionGroupHistory,
  type SystemEventContextItem,
} from "../agents/context.js";
import { loadConversationMedia } from "../agents/media.js";
import { AUTO_COMPACT_RATIO } from "../agents/compactor.js";
import type { CompactionScheduler } from "./compaction-scheduler.js";

export const OLD_BOT_REPLY_FOLD_CHARS = 400;
const OLD_BOT_REPLY_PREVIEW_CHARS = 120;

export function foldOldBotReply(
  item: ArchivedMessage,
  rawText: string,
  currentLocalDate: string,
  quotedIds: ReadonlySet<string>,
): string {
  if (rawText.length <= OLD_BOT_REPLY_FOLD_CHARS) return rawText;
  if (quotedIds.has(item.message.messageId)) return rawText;
  const itemLocalTime = formatLocalTime(item.message.sentAt);
  // Use a calendar-day boundary so the folded prefix stays stable for KV prompt caching all day.
  if (itemLocalTime.slice(0, 10) >= currentLocalDate) return rawText;
  const preview = rawText.replace(/\s+/g, " ").trim().slice(0, OLD_BOT_REPLY_PREVIEW_CHARS);
  return `${preview}…（${itemLocalTime} 较早长回复已折叠，原长 ${rawText.length} 字；原文保留在归档，如需核实请先检索记忆/归档，切勿声称「没聊过」）`;
}

export interface HistoryMessage {
  role: "user" | "assistant";
  content: string;
}

const OLD_CHATTER_ITEM_MAX_CHARS = 120;
const OLD_CHATTER_GROUP_MAX_ITEMS = 40;
const OLD_CHATTER_REMINDER = "（如需核实更早细节请先查记忆/归档，切勿在未核实时回答「没聊过」）";

/**
 * Coalesces consecutive previous-day unmentioned group chatter items into compact plain-text
 * digest messages to drop repetitive JSON wrappers and timestamps while keeping speaker names
 * and topic keywords visible.
 */
export function formatOldChatterGroup(day: string, entries: readonly string[]): HistoryMessage {
  return {
    role: "user",
    content: `[${day} 较早群聊 · ${entries.length}条] ${entries.join(" | ")}${OLD_CHATTER_REMINDER}`,
  };
}

/** Build a single message/history snapshot. Only per-step evidence and permissions are dynamic. */
export async function prepareTurnHistory({
  window,
  store,
  botUserId,
  run,
  archived,
  quoted,
  agent,
  role,
  signal,
  resolveMedia,
  systemEvents,
}: {
  window: ReturnType<CompactionScheduler["window"]>;
  store: PlatformStore;
  botUserId: string;
  run: RunRecord;
  archived: ArchivedMessage;
  quoted: ArchivedMessage[];
  agent: AgentDefinition;
  role: Role;
  signal: AbortSignal;
  resolveMedia: Parameters<typeof loadConversationMedia>[4];
  systemEvents: readonly SystemEventContextItem[] | undefined;
}) {
  const { contextBudget, compactedThroughId, compactedThroughMsg, recent, uncompacted } = window;
  const isGroup = archived.message.conversation.kind !== "private",
    recoveryReply = archived.replay === "reply",
    segmentConfig = agent.responseSegment?.enabled ? agent.responseSegment : undefined;
  const media = recoveryReply
    ? { textBlocks: [], attachments: [], summary: null, sandboxPaths: [], attachmentOnly: false }
    : await loadConversationMedia(archived, quoted, recent, signal, resolveMedia);

  const platformIdentity = {
    userIdFor: (msg: ArchivedMessage) => store.users.resolveMessageUserId(msg),
    displayNameFor: (userId: string) => store.users.displayNameFor(userId),
    groupNameFor: (conversationKey: string) => store.groups.nameFor(conversationKey),
  };
  const formatSpeaker = (msg: ArchivedMessage) => {
    const userId = platformIdentity.userIdFor(msg);
    return platformIdentity.displayNameFor(userId) || msg.message.sender.nickname?.trim() || userId;
  };
  const formatHistoryTag = (msg: ArchivedMessage["message"]) => {
    if (!isGroup) return "";
    const mentions = msg.segments.flatMap((seg) => (seg.type === "mention" ? [seg.user] : []));
    if (!mentions.length) return " [群内闲聊]";
    if (mentions.every((user) => user.userId === botUserId)) return "";
    return ` -> ${mentions.map((user) => mentionLabel(user, botUserId)).join(" ")}`;
  };
  const userInput = [messageText(archived.message), ...media.textBlocks]
    .filter(Boolean)
    .join("\n\n");
  const contextualInput = [contextualMessageText(archived.message, botUserId), ...media.textBlocks]
    .filter(Boolean)
    .join("\n\n")
    .trim();
  const currentName =
    store.users.displayNameFor(run.actorId) ||
    archived.message.sender.nickname?.trim() ||
    run.actorId;
  const currentSpeaker = currentName;
  const personaAnchor = agent.personaName
    ? `以 ${agent.personaName} 自然的熟人聊天口吻接话，优先听对方本轮及已有的表达偏好。哪怕讲技术、对比或总结，也从开头与行文保持活人口语感，别被资料带偏成公文腔或只在句尾贴后缀；日常闲聊、撒娇或倾诉时不必锁死一两句，可以顺着话题自然发散一点、接梗或轻抛一句有真兴趣的小反问（守住边界，对方收尾时不强拉、不写空洞客服反问）；动作和心声同时出现时按动作、对白、心声排序。`
    : "";
  const quoteHint = quoted[0]
    ? `\n（引用 ${quoted[0].self ? "你" : formatSpeaker(quoted[0])}：「${contextualMessageText(quoted[0].message, botUserId).replace(/\s+/g, " ").trim().slice(0, 120)}」）`
    : "";
  const recalledMemory = recoveryReply ? [] : store.memory.recall(archived);
  const partitioned = partitionGroupHistory(recent, archived, quoted, botUserId, platformIdentity);
  const knownParticipants = [
    ...recent.filter((item) => !item.self).map((item) => item.message.sender),
    archived.message.sender,
  ];
  const previousBeforeCurrent = recent.length >= 2 ? recent[recent.length - 2] : undefined;
  const switchedSpeaker = Boolean(
    isGroup &&
    previousBeforeCurrent &&
    (previousBeforeCurrent.self
      ? partitioned.direct.at(-1)?.id !== previousBeforeCurrent.id
      : store.users.resolveMessageUserId(previousBeforeCurrent) !== run.actorId),
  );
  const compactedReplies = store.research.compactedReplyMap(archived.conversationKey);
  const currentLocalDate = formatLocalTime(archived.message.sentAt).slice(0, 10);
  const quotedExternalIds = new Set(quoted.map((q) => q.message.messageId));
  const historyMessages: HistoryMessage[] = [];
  let pendingChatterDay = "";
  let pendingChatter: string[] = [];
  const flushOldChatter = () => {
    if (!pendingChatter.length) return;
    historyMessages.push(formatOldChatterGroup(pendingChatterDay, pendingChatter));
    pendingChatter = [];
    pendingChatterDay = "";
  };

  for (const item of partitioned.direct) {
    if (item.self) {
      flushOldChatter();
      const compacted = compactedReplies.get(item.message.messageId);
      if (compacted) {
        if (compacted.primaryExternalId !== item.message.messageId) continue;
        const refs = compacted.recordIds.length
          ? ` | 原文已落盘: ${compacted.recordIds.join(", ")}`
          : "";
        historyMessages.push({
          role: "assistant",
          content: `[已压缩外部研究回复${refs}] ${compacted.summary}（如需细节请用 research_read / research_search 回查本地原文）`,
        });
        continue;
      }
      const rawText = contextualMessageText(item.message, botUserId);
      historyMessages.push({
        role: "assistant",
        content: foldOldBotReply(item, rawText, currentLocalDate, quotedExternalIds),
      });
    } else {
      const itemLocalTime = formatLocalTime(item.message.sentAt);
      const itemLocalDate = itemLocalTime.slice(0, 10);
      const tag = formatHistoryTag(item.message);
      const text = messageText(item.message);
      const isOldChatter =
        isGroup &&
        tag === " [群内闲聊]" &&
        itemLocalDate < currentLocalDate &&
        !quotedExternalIds.has(item.message.messageId);
      if (isOldChatter) {
        if (
          pendingChatterDay !== itemLocalDate ||
          pendingChatter.length >= OLD_CHATTER_GROUP_MAX_ITEMS
        ) {
          flushOldChatter();
          pendingChatterDay = itemLocalDate;
        }
        const cleaned = text.replace(/\s+/g, " ").trim().slice(0, OLD_CHATTER_ITEM_MAX_CHARS);
        if (cleaned) pendingChatter.push(`${formatSpeaker(item)}: ${cleaned}`);
        continue;
      }
      flushOldChatter();
      historyMessages.push({
        role: "user",
        content: `[${itemLocalTime} ${formatSpeaker(item)}${tag}] ${text}`,
      });
    }
  }
  flushOldChatter();
  const sessionDigests = store.memory.listDigests(archived.conversationKey, 6);
  const activeSummaryCount = sessionDigests.length;
  const pollutedResearchTurns = store.research.listTaintedTurns(
    archived.conversationKey,
    true,
  ).length;
  const contextWindowSummary = {
    uncompactedMessages: uncompacted.count,
    loadedHistoryMessages: recent.length,
    estimatedActiveTokens: uncompacted.estimatedTokens,
    contextBudgetTokens: contextBudget,
    autoCompactThresholdPercent: Math.round(AUTO_COMPACT_RATIO * 100),
    pollutedResearchTurns,
    hasCompacted: Boolean(compactedThroughId),
    compactedThroughAt: compactedThroughMsg
      ? formatLocalTime(compactedThroughMsg.message.sentAt)
      : null,
    activeSummaryCount,
    ...(sessionDigests.length
      ? {
          sessionDigests: sessionDigests.map((d) => ({
            topic: d.topic,
            summary: d.summary,
            startAt: formatLocalTime(d.startAt),
            endAt: formatLocalTime(d.endAt),
            messageCount: d.messageCount,
            speakers: d.speakers,
          })),
        }
      : {}),
  };
  const fullContext = assembleContext(
    archived,
    recent,
    role,
    quoted,
    recalledMemory,
    segmentConfig
      ? { start: segmentConfig.startDelimiter, end: segmentConfig.endDelimiter }
      : undefined,
    botUserId,
    partitioned.ambient,
    contextWindowSummary,
    partitioned.activeThread,
    undefined,
    platformIdentity,
    systemEvents,
  );

  return {
    media,
    knownParticipants,
    switchedSpeaker,
    userInput,
    contextualInput,
    currentName,
    currentSpeaker,
    personaAnchor,
    quoteHint,
    partitioned,
    historyMessages,
    fullContext,
  };
}
