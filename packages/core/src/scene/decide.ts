import { messageText, type Message } from "@agent-platform/protocol";

export interface SceneDecision {
  respond: boolean;
  reason: string;
}
export function decideScene(
  message: Message,
  botUserId: string,
  repliedToBot: boolean,
): SceneDecision {
  if (message.sender.userId === botUserId) return { respond: false, reason: "bot 自身消息" };
  const mentions = message.segments.filter((s) => s.type === "mention");
  if (
    mentions.some((s) => s.user.userId !== botUserId) &&
    !mentions.some((s) => s.user.userId === botUserId)
  ) {
    return { respond: false, reason: "消息明确指向其他成员" };
  }
  if (
    message.conversation.kind === "private" ||
    mentions.some((s) => s.user.userId === botUserId) ||
    repliedToBot ||
    messageText(message).startsWith("/ask ")
  ) {
    return { respond: true, reason: "私聊、被 @、引用 bot 或命令" };
  }
  return { respond: false, reason: "MVP 保守策略：未明确呼叫 bot，不主动插话" };
}
