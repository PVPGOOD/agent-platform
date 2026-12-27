import { messageText } from "@agent-platform/protocol";
import { estimateTextTokens, type ArchivedMessage } from "@agent-platform/store";

const MEDIA_HASH_RE =
  /\b[0-9a-fA-F]{24,}\.(jpg|jpeg|png|webp|gif|bmp|amr|mp3|wav|ogg|m4a|silk|mp4|mov|webm|mkv|zip|pdf|txt)\b/g;
const TRACKING_URL_RE = /https?:\/\/[^\s<>)\]]+/gi;
const RAW_PROBE_LINE_RE =
  /(?:exitCode\s*[:=]\s*\d+|"exit_code"\s*:\s*\d+|"timed_out"\s*:|^\s*(?:traceroute|nexttrace|mtr|ping)\b|^\s*\d{1,2}\s+\*|\b(?:stdout|stderr)\s*[:=]|Traceback \(most recent call last\)|^\s*at\s+\S+\s+\([^)]+:\d+:\d+\))/i;
const MINIAPP_CARD_RE =
  /\[卡片消息\]\s*(?:(?:小程序|\r?\n|\/)\s*)*(?:摘要:\s*([^\r\n/]+))?(?:\s*(?:\r?\n|\/)\s*(?:preview|source|source_logo|url|qqdocurl):\s*(?:https?:\/\/\S+|[^\r\n/]+))*/gi;
const PLACEHOLDER_ONLY_RE =
  /^(?:\[(?:图片|表情|语音|视频|文件|抖音分享|B站分享|网易云分享|卡片消息)\](?:\s*\/\s*|\s+)*)+$/;

export function isPlaceholderOnlyText(text: string): boolean {
  const cleaned = text.trim();
  return !cleaned || PLACEHOLDER_ONLY_RE.test(cleaned);
}

const IMAGE_EXTS = new Set(["jpg", "jpeg", "png", "webp", "gif", "bmp"]);
const AUDIO_EXTS = new Set(["amr", "mp3", "wav", "ogg", "m4a", "silk"]);
const VIDEO_EXTS = new Set(["mp4", "mov", "webm", "mkv"]);

function placeholderForExt(ext: string): string {
  const lower = ext.toLowerCase();
  if (IMAGE_EXTS.has(lower)) return "[图片]";
  if (AUDIO_EXTS.has(lower)) return "[语音]";
  if (VIDEO_EXTS.has(lower)) return "[视频]";
  return "[文件]";
}

function simplifyUrl(raw: string): string {
  try {
    const parsed = new URL(raw);
    const host = parsed.hostname.replace(/^www\./i, "").toLowerCase();
    if (host.includes("douyin.com")) return "[抖音分享]";
    if (host === "b23.tv" || host.includes("bilibili.com")) return "[B站分享]";
    if (host.includes("music.163.com")) return "[网易云分享]";
    // Strip tracking query parameters while keeping readable origin + path.
    const path = parsed.pathname.length > 48 ? `${parsed.pathname.slice(0, 48)}…` : parsed.pathname;
    return `${parsed.origin}${path === "/" ? "" : path}`;
  } catch {
    return raw.slice(0, 64);
  }
}

export interface SanitizeTextOptions {
  /** Compact mode truncates long assistant walls & strips raw command/probe noise. */
  compact?: boolean | undefined;
  /** Maximum characters kept for a single sanitized message. */
  maxChars?: number | undefined;
}

/**
 * 0-Token deterministic sanitizer tailored for real IM group chats:
 * - Replaces 24+ hex media hash filenames with `[图片]` / `[语音]` / `[视频]` / `[文件]`
 * - Simplifies Douyin/Bilibili/NetEase share links and strips tracking query strings
 * - Drops raw traceroute/probe/exitCode/stacktrace lines in compact mode
 */
export function sanitizeChatText(raw: string, options?: SanitizeTextOptions): string {
  const compact = options?.compact ?? false;
  const maxChars = options?.maxChars ?? (compact ? 220 : 800);

  let text = raw.replace(MEDIA_HASH_RE, (_m, ext: string) => placeholderForExt(ext));
  text = text.replace(TRACKING_URL_RE, simplifyUrl);
  text = text.replace(MINIAPP_CARD_RE, (_m, title?: string) =>
    title?.trim() ? `[卡片: ${title.trim().slice(0, 60)}]` : "[卡片消息]",
  );

  if (compact) {
    const lines = text
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line && !RAW_PROBE_LINE_RE.test(line));
    text = lines.join(" / ");
  } else {
    text = text.replace(/[ \t]+/g, " ").replace(/\n{3,}/g, "\n\n");
  }

  text = text.replace(/\s+/g, " ").trim();
  if (!text) return "";
  return text.length > maxChars ? `${text.slice(0, maxChars)}…` : text;
}

export interface SanitizedChatLine {
  ids: string[];
  speakerId: string;
  speakerName: string;
  self: boolean;
  startAt: string;
  endAt: string;
  text: string;
}

export interface SanitizeMessagesOptions {
  compact?: boolean | undefined;
  burstWindowMs?: number | undefined;
  burstMaxMessages?: number | undefined;
  burstMaxSingleChars?: number | undefined;
  userMaxChars?: number | undefined;
  assistantMaxChars?: number | undefined;
  resolveSpeakerId?: ((message: ArchivedMessage) => string) | undefined;
  resolveSpeakerName?: ((message: ArchivedMessage) => string) | undefined;
}

/**
 * Sanitizes archived messages and merges rapid consecutive short bursts from the same speaker
 * (e.g. 4 messages sent within 30s) into a single compact line to save tokens and preserve flow.
 */
export function sanitizeAndMergeBursts(
  messages: readonly ArchivedMessage[],
  options?: SanitizeMessagesOptions,
): SanitizedChatLine[] {
  const compact = options?.compact ?? false;
  const burstWindowMs = options?.burstWindowMs ?? 30_000;
  const burstMaxMessages = options?.burstMaxMessages ?? 6;
  const burstMaxSingleChars = options?.burstMaxSingleChars ?? 32;
  const userMaxChars = options?.userMaxChars ?? (compact ? 220 : 600);
  const assistantMaxChars = options?.assistantMaxChars ?? (compact ? 180 : 300);

  const out: SanitizedChatLine[] = [];
  for (const archived of messages) {
    const rawText = messageText(archived.message);
    const maxChars = archived.self ? assistantMaxChars : userMaxChars;
    const cleaned = sanitizeChatText(rawText, { compact, maxChars });
    if (!cleaned) continue;

    const speakerId = archived.self
      ? "__assistant__"
      : (options?.resolveSpeakerId?.(archived) ?? archived.message.sender.userId);
    const speakerName = archived.self
      ? "assistant"
      : (options?.resolveSpeakerName?.(archived) ??
        archived.message.sender.nickname?.trim() ??
        archived.message.sender.userId);

    const ts = Date.parse(archived.message.sentAt);
    const prev = out.at(-1);
    const prevTs = prev ? Date.parse(prev.endAt) : NaN;
    const canMerge =
      prev &&
      !archived.self &&
      !prev.self &&
      prev.speakerId === speakerId &&
      prev.ids.length < burstMaxMessages &&
      cleaned.length <= burstMaxSingleChars &&
      prev.text.length + cleaned.length + 3 <= userMaxChars &&
      Number.isFinite(ts) &&
      Number.isFinite(prevTs) &&
      ts >= prevTs &&
      ts - prevTs <= burstWindowMs;

    if (canMerge) {
      prev.ids.push(archived.id);
      prev.endAt = archived.message.sentAt;
      prev.text = `${prev.text} / ${cleaned}`;
    } else {
      out.push({
        ids: [archived.id],
        speakerId,
        speakerName,
        self: archived.self,
        startAt: archived.message.sentAt,
        endAt: archived.message.sentAt,
        text: cleaned,
      });
    }
  }
  return out;
}

export interface ConversationSegment {
  messages: ArchivedMessage[];
  startAt: string;
  endAt: string;
  estimatedTokens: number;
}

/**
 * Splits a message stream by natural silence gaps (default 15 minutes) or token budget cap,
 * replacing brittle fixed 24-message chunks for Compact v2.
 */
export function segmentBySilence(
  messages: readonly ArchivedMessage[],
  options?: {
    silenceGapMs?: number | undefined;
    maxSegmentTokens?: number | undefined;
    maxSegmentMessages?: number | undefined;
  },
): ConversationSegment[] {
  const silenceGapMs = options?.silenceGapMs ?? 15 * 60 * 1000;
  const maxSegmentTokens = options?.maxSegmentTokens ?? 3_500;
  const maxSegmentMessages = options?.maxSegmentMessages ?? 48;

  const segments: ConversationSegment[] = [];
  let bucket: ArchivedMessage[] = [];
  let bucketTokens = 0;

  const flush = () => {
    if (!bucket.length) return;
    segments.push({
      messages: bucket,
      startAt: bucket[0]!.message.sentAt,
      endAt: bucket.at(-1)!.message.sentAt,
      estimatedTokens: bucketTokens,
    });
    bucket = [];
    bucketTokens = 0;
  };

  for (const msg of messages) {
    const tokens = estimateTextTokens(
      sanitizeChatText(messageText(msg.message), { compact: true }),
    );
    if (bucket.length > 0) {
      const prevTs = Date.parse(bucket.at(-1)!.message.sentAt);
      const currTs = Date.parse(msg.message.sentAt);
      const gap = Number.isFinite(prevTs) && Number.isFinite(currTs) ? currTs - prevTs : 0;
      if (
        gap >= silenceGapMs ||
        bucket.length >= maxSegmentMessages ||
        bucketTokens + tokens > maxSegmentTokens
      ) {
        flush();
      }
    }
    bucket.push(msg);
    bucketTokens += tokens;
  }
  flush();
  return segments;
}
