import { messageText, now, type Message, type Role, type UserRef } from "@agent-platform/protocol";
import type { ArchivedMessage, PlatformStore } from "@agent-platform/store";

const quoteLimit = 4;
const quoteTextLimit = 1000;
const defaultTimeZone = "Asia/Shanghai";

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

export function assembleContext(
  current: ArchivedMessage,
  history: ArchivedMessage[],
  role: Role,
  quoted: ArchivedMessage[],
  memory: ReturnType<PlatformStore["memory"]["recall"]>,
  replyDelimiters?: { start: string; end: string },
  botUserId = "bot",
): string {
  const currentIso = now();
  const localTime = formatLocalTime(currentIso);
  // Stable instructions stay in system; dynamic data is passed separately at the end.
  return JSON.stringify({
    conversation: current.message.conversation,
    historyMessageCount: history.length,
    actor: { ...current.message.sender, role },
    time: currentIso,
    date: localTime.slice(0, 10),
    localTime,
    timezone: defaultTimeZone,
    ...(replyDelimiters ? { replyDelimiters } : {}),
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
