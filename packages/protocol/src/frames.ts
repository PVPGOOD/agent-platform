import { z } from "zod";

export const userRefSchema = z.object({
  platform: z.string().min(1),
  userId: z.string().min(1),
  nickname: z.string().optional(),
  platformRole: z.string().optional(),
  avatarUrl: z
    .url({ protocol: /^https?$/ })
    .max(2048)
    .optional()
    .catch(undefined),
});
export const conversationRefSchema = z.object({
  platform: z.string().min(1),
  conversationId: z.string().min(1),
  kind: z.enum(["private", "group", "channel"]),
  name: z.string().optional(),
  memberCount: z.number().int().nonnegative().optional(),
});
// The executable MVP supports text, mentions, quotes, and media. Other segments are retained as unknown.
export const mediaSegmentSchema = z.object({
  type: z.literal("media"),
  kind: z.enum(["image", "audio", "video", "file"]),
  mediaId: z.string().min(1).optional(),
  url: z.string().min(1).optional(),
  sourceUrl: z.string().min(1).optional(),
  fileName: z.string().optional(),
  mimeType: z.string().optional(),
  size: z.number().int().nonnegative().optional(),
  localPath: z.string().optional(),
  summary: z.string().optional(),
  transcript: z.string().optional(),
});
export const segmentSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("text"), text: z.string() }),
  z.object({ type: z.literal("mention"), user: userRefSchema }),
  z.object({ type: z.literal("quote"), messageId: z.string() }),
  mediaSegmentSchema,
  z.object({ type: z.literal("unknown"), raw: z.unknown() }),
]);
export const messageSchema = z.object({
  supportsMarkdown: z.boolean().optional(),
  messageId: z.string().min(1),
  conversation: conversationRefSchema,
  sender: userRefSchema,
  segments: z.array(segmentSchema),
  sentAt: z.iso.datetime({ offset: true }),
});
export const capabilitiesSchema = z.object({
  messageEdit: z.boolean(),
  messageRecall: z.boolean(),
  reaction: z.boolean(),
  typing: z.boolean(),
  quote: z.boolean(),
  mention: z.boolean(),
  segments: z.array(z.string()),
  maxTextLength: z.number().int().positive(),
  historyFetch: z.boolean(),
});
const envelope = { v: z.literal(1), ts: z.iso.datetime({ offset: true }) };
export const frameSchema = z.discriminatedUnion("kind", [
  z.object({
    ...envelope,
    kind: z.literal("hello"),
    payload: z.object({
      connectorId: z.string(),
      protocol: z.literal(1),
      capabilities: capabilitiesSchema,
      lastAckSeq: z.number().int().nonnegative(),
    }),
  }),
  z.object({ ...envelope, kind: z.literal("auth"), payload: z.object({ token: z.string() }) }),
  z.object({ ...envelope, kind: z.literal("ready"), payload: z.object({}) }),
  z.object({
    ...envelope,
    kind: z.literal("resume"),
    payload: z.object({ fromSeq: z.number().int().nonnegative() }),
  }),
  z.object({
    ...envelope,
    kind: z.literal("ack"),
    payload: z.object({ seq: z.number().int().nonnegative() }),
  }),
  z.object({
    ...envelope,
    kind: z.literal("event"),
    seq: z.number().int().positive(),
    payload: z.object({
      type: z.literal("message.created"),
      message: messageSchema,
      self: z.boolean().default(false),
    }),
  }),
  z.object({
    ...envelope,
    kind: z.literal("action"),
    id: z.string().min(1),
    payload: z.object({
      type: z.literal("message.send"),
      conversation: conversationRefSchema,
      segments: z.array(segmentSchema),
    }),
  }),
  z.object({
    ...envelope,
    kind: z.literal("result"),
    id: z.string(),
    payload: z.object({
      ok: z.boolean(),
      data: z.object({ messageId: z.string() }).optional(),
      error: z.object({ code: z.string(), message: z.string() }).optional(),
    }),
  }),
  z.object({ ...envelope, kind: z.enum(["ping", "pong"]), payload: z.object({}) }),
  z.object({
    ...envelope,
    kind: z.literal("error"),
    payload: z.object({ code: z.string(), message: z.string() }),
  }),
]);
export type UserRef = z.infer<typeof userRefSchema>;
export type ConversationRef = z.infer<typeof conversationRefSchema>;
export type Message = z.infer<typeof messageSchema>;
export type MediaSegment = z.infer<typeof mediaSegmentSchema>;
export type Segment = z.infer<typeof segmentSchema>;
export type Frame = z.infer<typeof frameSchema>;
export type MessageEvent = Extract<Frame, { kind: "event" }>;
export type SendAction = Extract<Frame, { kind: "action" }>;
export const now = (): string => new Date().toISOString();
export const encodeFrame = (frame: Frame): string => JSON.stringify(frameSchema.parse(frame));
export const decodeFrame = (raw: string): Frame => frameSchema.parse(JSON.parse(raw));
const mediaKindLabel: Record<MediaSegment["kind"], string> = {
  image: "图片",
  audio: "音频",
  video: "视频",
  file: "文件",
};
function formatBytes(size: number): string {
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`;
  return `${(size / (1024 * 1024)).toFixed(1)} MB`;
}
export const messageText = (message: Message, renderMention?: (user: UserRef) => string): string =>
  message.segments
    .flatMap((s) => {
      if (s.type === "text") return [s.text];
      if (s.type === "mention" && renderMention) return [renderMention(s.user)];
      if (s.type === "media") {
        const label = mediaKindLabel[s.kind];
        const meta = [
          s.fileName,
          s.size != null ? formatBytes(s.size) : undefined,
          s.transcript ? `转写: ${s.transcript}` : undefined,
        ]
          .filter(Boolean)
          .join(" · ");
        return [`[${label}${meta ? `: ${meta}` : ""}]`];
      }
      return [];
    })
    .join("\n");
// JSON tuple keys avoid collisions when identifiers themselves contain separators.
export const conversationKey = (connectorId: string, conversation: ConversationRef): string =>
  JSON.stringify([connectorId, conversation.platform, conversation.conversationId]);
export const identityKey = (user: UserRef): string => JSON.stringify([user.platform, user.userId]);
