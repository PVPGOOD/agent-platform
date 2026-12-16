import type { Segment, UserRef } from "@agent-platform/protocol";

export interface OutboundMentionResult {
  segments: Segment[];
  mentionedUserIds: string[];
  startsWithMentionOf(userId: string): boolean;
}

export interface QuoteDecisionInput {
  isGroup: boolean;
  bubbleIndex: number;
  recoveryReply: boolean;
  controlTurn: boolean;
  forceQuote?: boolean | undefined;
  mergedAppendCount: number;
  hasInterveningMessages: boolean;
  hadToolCalls: boolean;
  elapsedMs: number;
  switchedSpeaker: boolean;
  startsWithMentionOfTarget: boolean;
}

const PRECEDING_HANDLE_CHAR = /[A-Za-z0-9._+-]/;
const ASCII_WORD_CHAR = /[A-Za-z0-9_-]/;
const ASCII_TAIL_CHAR = /[A-Za-z0-9_]$/;

/**
 * Converts natural `@nickname` references in group-chat replies into protocol
 * `mention` segments while preserving code blocks, inline code, emails, and
 * scoped package names (e.g. `@scope/pkg`) untouched.
 */
export function buildOutboundSegments(
  text: string,
  participants: readonly UserRef[],
  options: { isGroup: boolean; botUserId?: string },
): OutboundMentionResult {
  const botUserId = options.botUserId ?? "bot";
  if (!options.isGroup || !participants.length || !text.includes("@")) {
    return {
      segments: [{ type: "text", text }],
      mentionedUserIds: [],
      startsWithMentionOf: () => false,
    };
  }

  // Deduplicate by userId and sort candidates longest-label-first to avoid prefix collisions.
  const uniqueByUser = new Map<string, UserRef>();
  for (const user of participants) {
    if (!user.userId || user.userId === botUserId) continue;
    uniqueByUser.set(user.userId, user);
  }
  const candidates: { label: string; user: UserRef }[] = [];
  const seenLabels = new Set<string>();
  for (const user of uniqueByUser.values()) {
    const label = user.nickname?.trim();
    if (!label || seenLabels.has(label)) continue;
    seenLabels.add(label);
    candidates.push({ label, user });
  }
  candidates.sort((a, b) => b.label.length - a.label.length);

  if (!candidates.length) {
    return {
      segments: [{ type: "text", text }],
      mentionedUserIds: [],
      startsWithMentionOf: () => false,
    };
  }

  const segments: Segment[] = [];
  const mentionedUserIds: string[] = [];
  let buffer = "";
  let inFencedCode = false;
  let inInlineCode = false;
  let i = 0;

  const flush = () => {
    if (!buffer) return;
    segments.push({ type: "text", text: buffer });
    buffer = "";
  };

  while (i < text.length) {
    if (!inInlineCode && text.startsWith("```", i)) {
      inFencedCode = !inFencedCode;
      buffer += "```";
      i += 3;
      continue;
    }
    if (!inFencedCode && text[i] === "`") {
      inInlineCode = !inInlineCode;
      buffer += "`";
      i += 1;
      continue;
    }
    if (!inFencedCode && !inInlineCode && text[i] === "@") {
      const prev = i > 0 ? text[i - 1]! : "";
      if (!prev || !PRECEDING_HANDLE_CHAR.test(prev)) {
        const matched = candidates.find(({ label }) => {
          if (!text.startsWith(label, i + 1)) return false;
          const next = text[i + 1 + label.length] ?? "";
          if (next === "/") return false;
          if (ASCII_TAIL_CHAR.test(label) && next && ASCII_WORD_CHAR.test(next)) return false;
          return true;
        });
        if (matched) {
          flush();
          segments.push({
            type: "mention",
            user: {
              platform: matched.user.platform,
              userId: matched.user.userId,
              ...(matched.user.nickname ? { nickname: matched.user.nickname } : {}),
            },
          });
          if (!mentionedUserIds.includes(matched.user.userId)) {
            mentionedUserIds.push(matched.user.userId);
          }
          i += 1 + matched.label.length;
          continue;
        }
      }
    }
    buffer += text[i]!;
    i += 1;
  }
  flush();

  const firstMeaningful = segments.find(
    (seg) => !(seg.type === "text" && seg.text.trim().length === 0),
  );
  return {
    segments: segments.length ? segments : [{ type: "text", text }],
    mentionedUserIds,
    startsWithMentionOf(userId: string) {
      return firstMeaningful?.type === "mention" && firstMeaningful.user.userId === userId;
    },
  };
}

/**
 * Decides whether the first outbound bubble should attach a protocol `quote`
 * segment so QQ / group chats do not ping-quote on every single back-and-forth
 * turn while still anchoring unambiguously when messages interleave, merge, or
 * take noticeable tool time.
 */
export function shouldAttachQuote(input: QuoteDecisionInput): boolean {
  if (input.bubbleIndex > 0) return false;
  if (input.recoveryReply || input.controlTurn || input.forceQuote) return true;
  if (!input.isGroup) return false;
  if (input.hasInterveningMessages) return true;
  if (input.mergedAppendCount > 0) return true;
  if ((input.hadToolCalls || input.elapsedMs >= 10_000) && !input.startsWithMentionOfTarget) {
    return true;
  }
  if (input.switchedSpeaker && !input.startsWithMentionOfTarget) return true;
  return false;
}
