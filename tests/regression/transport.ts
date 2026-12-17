import type { ConversationRef, Segment } from "@agent-platform/protocol";
import { createMockConnector } from "../../backends/mock-connector/src/app.js";
import type { ScriptTurn } from "./scenario.js";

export type Transport = "qq" | "mock";

export function createRegressionConnector(
  databasePath: string,
  token: string,
  transport: Transport,
) {
  return createMockConnector({
    databasePath,
    token,
    ...(transport === "qq"
      ? {
          fixture: {
            connectorId: "shirobot-qq-regression",
            maxTextLength: 4500,
            segments: ["text", "mention", "quote", "media"],
          },
        }
      : {}),
  });
}

export function regressionConversation(
  platform: Transport,
  kind: ConversationRef["kind"],
  label: string,
): ConversationRef {
  return {
    platform,
    kind,
    conversationId:
      platform === "qq"
        ? String(crypto.getRandomValues(new Uint32Array(1))[0])
        : crypto.randomUUID(),
    name: platform === "qq" && kind === "group" ? `测试群 · ${label}` : label,
    ...(platform === "qq" && kind === "group" ? { memberCount: 12 } : {}),
  };
}

export function publishTurn(
  connector: Pick<ReturnType<typeof createRegressionConnector>, "publishMessage">,
  conversation: ConversationRef,
  turn: Pick<
    ScriptTurn,
    "userId" | "nickname" | "text" | "mentionBot" | "mentionUserId" | "platformRole"
  >,
  quoteMessageId?: string,
  sentAt = new Date().toISOString(),
) {
  const { platform } = conversation;
  const segments: Segment[] = [];
  if (quoteMessageId) segments.push({ type: "quote", messageId: quoteMessageId });
  if (turn.mentionBot) segments.push({ type: "mention", user: { platform, userId: "bot" } });
  if (turn.mentionUserId)
    segments.push({ type: "mention", user: { platform, userId: turn.mentionUserId } });
  segments.push({ type: "text", text: turn.text });
  const messageId = crypto.randomUUID();
  connector.publishMessage({
    messageId,
    conversation,
    sender: {
      platform,
      userId: turn.userId,
      nickname: turn.nickname,
      ...(turn.platformRole || (platform === "qq" && conversation.kind === "group")
        ? { platformRole: turn.platformRole ?? "member" }
        : {}),
    },
    segments,
    sentAt,
  });
  return messageId;
}
