import { z } from "zod";
import { messageText } from "@agent-platform/protocol";
import {
  normalizeMemorySlot,
  validateAtomicMemoryContent,
  type AgentDefinition,
} from "@agent-platform/domains";
import {
  estimateTextTokens,
  type ArchivedMessage,
  type PlatformStore,
} from "@agent-platform/store";
import { sanitizeAndMergeBursts } from "./chat-sanitize.js";
import { formatLocalTime } from "./context.js";
import { formatAgeLabel } from "./decay.js";
import { parseJsonl } from "./jsonl.js";
import type { AgentRunner } from "./runner.js";

const MEMORY_ORGANIZER_CONTEXT_TOKENS = 1_200;
export const MEMORY_BATCH_MESSAGES = 15;
export const MEMORY_BATCH_TOKENS = 2_400;
export const MEMORY_BATCH_DEBOUNCE_MS = 60_000;
export const MEMORY_BATCH_MAX_WAIT_MS = 300_000;
const MEMORY_MESSAGE_CHARACTERS = 600;

const memoryKindSchema = z.enum([
  "profile",
  "preference",
  "summary",
  "background",
  "consensus",
  "decision",
]);

const organizerItemSchema = z.object({
  action: z.enum(["upsert", "retire"]).optional().default("upsert"),
  scope: z.enum(["user", "member", "group"]).optional(),
  kind: memoryKindSchema,
  slot: z
    .string()
    .trim()
    .min(1)
    .transform((s) => s.slice(0, 48)),
  content: z
    .string()
    .trim()
    .optional()
    .default("")
    .transform((s) => s.slice(0, 240)),
  horizon: z.enum(["short", "medium", "long"]).optional(),
  activation: z.enum(["global", "contextual"]).optional(),
  tags: z
    .array(
      z
        .string()
        .trim()
        .min(1)
        .transform((s) => s.slice(0, 24)),
    )
    .optional()
    .transform((arr) => (arr ? arr.slice(0, 6) : undefined)),
  evidence: z
    .array(z.string().trim().min(1))
    .optional()
    .default([])
    .transform((arr) => arr.slice(0, 12)),
  supersedes: z
    .array(
      z
        .string()
        .trim()
        .min(1)
        .transform((s) => s.slice(0, 48)),
    )
    .optional()
    .transform((arr) => (arr ? arr.slice(0, 6) : undefined)),
});

function formatTimeGap(prevIso: string | undefined, currIso: string): string | undefined {
  if (!prevIso) return undefined;
  const prevMs = Date.parse(prevIso);
  const currMs = Date.parse(currIso);
  if (!Number.isFinite(prevMs) || !Number.isFinite(currMs)) return undefined;
  const diffMin = Math.round((currMs - prevMs) / 60_000);
  if (diffMin < 30) return undefined;
  if (diffMin < 60) return `${diffMin}分钟`;
  const hours = Math.round(diffMin / 60);
  if (hours < 24) return `${hours}小时`;
  const days = Math.round(hours / 24);
  return `${days}天`;
}

/**
 * Pure structural (zero word-list) pre-filter before calling the background LLM memory organizer.
 * Skips batches containing only whitespace, punctuation, emoji/symbols, or empty media placeholders
 * so non-textual reactions never waste model input tokens.
 */
export function isLowSignalMemoryBatch(batch: readonly ArchivedMessage[]): boolean {
  if (!batch.length) return true;
  for (const item of batch) {
    if (item.self) continue;
    const raw = messageText(item.message).trim();
    if (!raw) continue;
    const stripped = raw
      .replace(/\[(?:图片|表情|语音|视频|文件)\]/g, "")
      .replace(/[\p{P}\p{S}\s]+/gu, "");
    if (stripped.length > 0) return false;
  }
  return true;
}

export function estimateMemoryMessageTokens(message: ArchivedMessage): number {
  return estimateTextTokens(messageText(message.message).slice(0, MEMORY_MESSAGE_CHARACTERS));
}

export async function organizeMemory(
  store: PlatformStore,
  runner: AgentRunner,
  agent: AgentDefinition,
  current: ArchivedMessage,
  signal: AbortSignal,
  batch: readonly ArchivedMessage[] = [current],
) {
  const compactedThrough = store.memory.compactedThrough(current.conversationKey);
  const freshIds = new Set(batch.map(({ id }) => id));
  const recent = store.archive.historyThrough(
    current.id,
    current.conversationKey,
    compactedThrough,
    MEMORY_ORGANIZER_CONTEXT_TOKENS +
      batch.reduce((total, item) => total + estimateMemoryMessageTokens(item), 0),
  );
  const recentAll = [
    ...store.archive.messagesByRawIds([...recent, ...batch].map(({ id }) => id)).values(),
  ].filter((item) => messageText(item.message).trim());

  const currentSpeaker = store.users.resolveMessageUserId(current);
  const currentSpeakerName =
    store.users.displayNameFor(currentSpeaker) ||
    current.message.sender.nickname?.trim() ||
    currentSpeaker;
  const currentMs = Date.parse(current.message.sentAt);
  const assistantIds = new Set(recentAll.filter((message) => message.self).map((item) => item.id));

  // Collect observed nicknames so `normalizeMemorySlot` strips redundant "<name>:" prefixes.
  const knownNames = new Set<string>();
  const sanitized = sanitizeAndMergeBursts(recentAll, {
    compact: false,
    burstWindowMs: 25_000,
    burstMaxMessages: 4,
    userMaxChars: MEMORY_MESSAGE_CHARACTERS,
    assistantMaxChars: 240,
    resolveSpeakerId: (item) => store.users.resolveMessageUserId(item),
    resolveSpeakerName: (item) => {
      const id = store.users.resolveMessageUserId(item);
      const name = store.users.displayNameFor(id) || item.message.sender.nickname?.trim() || id;
      knownNames.add(name);
      return name;
    },
  });
  const knownNameList = [...knownNames];

  const formatted = sanitized.map((line, idx) => {
    const gap = formatTimeGap(sanitized[idx - 1]?.endAt, line.startAt);
    if (line.self) {
      return {
        sentAt: formatLocalTime(line.startAt),
        ...(gap ? { gapFromPrevious: gap } : {}),
        role: "assistant",
        contextOnly: true,
        text: line.text,
      };
    }
    return {
      id: line.ids.at(-1)!,
      ...(line.ids.length > 1 ? { mergedIds: line.ids } : {}),
      sentAt: formatLocalTime(line.startAt),
      ...(gap ? { gapFromPrevious: gap } : {}),
      role: "user",
      speaker: line.speakerId,
      speakerName: line.speakerName,
      text: line.text,
    };
  });

  const selectedLineIndices = new Set<number>();
  let contextBudget = MEMORY_ORGANIZER_CONTEXT_TOKENS;
  for (let idx = sanitized.length - 1; idx >= 0; idx--) {
    const line = sanitized[idx]!;
    if (line.ids.some((id) => freshIds.has(id))) {
      selectedLineIndices.add(idx);
      continue;
    }
    const cost = estimateTextTokens(JSON.stringify(formatted[idx]!));
    if (cost > contextBudget) continue;
    selectedLineIndices.add(idx);
    contextBudget -= cost;
  }
  const formattedMessages = formatted.filter((_, idx) => selectedLineIndices.has(idx));
  const selectedIds = new Set(
    sanitized.filter((_, idx) => selectedLineIndices.has(idx)).flatMap((line) => line.ids),
  );
  const userRecent = recentAll.filter((item) => !item.self && selectedIds.has(item.id));
  const externalToArchiveId = new Map(userRecent.map((item) => [item.message.messageId, item.id]));
  const evidence = new Map(
    userRecent.map((item) => [item.id, store.users.resolveMessageUserId(item)]),
  );

  const speakers = new Map(batch.map((item) => [store.users.resolveMessageUserId(item), item]));
  const existingEntries = [];
  const existingSlots = new Set<string>();
  let groupBudget = 320;
  for (const [speaker, message] of speakers) {
    let speakerBudget = Math.floor(1_000 / speakers.size);
    const speakerText = formattedMessages
      .filter((entry) => "speaker" in entry && entry.speaker === speaker)
      .map(({ text }) => text.toLowerCase())
      .join("\n");
    const speakerWords = speakerText
      .split(/[\s，。！？、,.!?;:；：()（）"']+/g)
      .filter((w) => w.length >= 2);
    const related = (entry: { slot: string; tags: readonly string[]; content: string }) => {
      if (
        [entry.slot, ...entry.tags].some(
          (term) => term.length >= 2 && speakerText.includes(term.toLowerCase()),
        )
      ) {
        return true;
      }
      const lowerContent = entry.content.toLowerCase();
      return speakerWords.some((word) => lowerContent.includes(word));
    };
    const entries = store.memory
      .existingForOrganizer(message)
      .sort((a, b) => Number(related(b)) - Number(related(a)));
    for (const entry of entries) {
      existingSlots.add(entry.slot);
      const group = entry.subject === "group";
      if (group && speaker !== currentSpeaker) continue;
      const validMs = Date.parse(entry.validFrom);
      const formattedEntry = {
        scope: group ? "group" : "speaker",
        ...(group ? {} : { speaker }),
        kind: entry.kind,
        slot: entry.slot,
        horizon: entry.horizon,
        activation: entry.activation,
        tags: entry.tags,
        content: entry.content,
        recordedAt: formatLocalTime(entry.validFrom),
        ageLabel: formatAgeLabel(
          Number.isFinite(currentMs - validMs) ? Math.max(0, (currentMs - validMs) / 60_000) : 0,
        ),
      };
      const cost = estimateTextTokens(JSON.stringify(formattedEntry));
      if (group) {
        if (cost > groupBudget) continue;
        groupBudget -= cost;
      } else {
        if (cost > speakerBudget) continue;
        speakerBudget -= cost;
      }
      existingEntries.push(formattedEntry);
    }
  }

  const input = JSON.stringify({
    trigger: current.id,
    triggers: batch.map(({ id }) => id),
    triggerSpeaker: currentSpeaker,
    triggerSpeakerName: currentSpeakerName,
    currentTime: formatLocalTime(current.message.sentAt),
    currentDate: formatLocalTime(current.message.sentAt).slice(0, 10),
    existingSlots: [...existingSlots].slice(0, 60),
    messages: formattedMessages,
    existing: existingEntries,
  });
  const output = await runner.run(
    agent,
    {
      input,
      context: "",
      signal,
      usageMeta: {
        conversationKey: current.conversationKey,
        connectorId: current.connectorId,
        platform: current.message.conversation.platform,
        source: "memory.organize",
      },
    },
    () => {},
  );
  signal.throwIfAborted();

  const parsed = parseJsonl(output.output, organizerItemSchema, {
    maxItems: 12,
    allowSkipAction: true,
  });
  const items = parsed.items;
  const accepted = new Map<string, number>();
  const recordAccepted = (id: string) => accepted.set(id, (accepted.get(id) ?? 0) + 1);
  const batchOrder = new Map(batch.map((message, index) => [message.id, index]));
  const updates = new Map<
    string,
    {
      item: (typeof items)[number];
      slot: string;
      content: string;
      anchor: ArchivedMessage;
      rawIds: string[];
      order: number;
    }
  >();

  for (const item of items) {
    // Summaries belong exclusively to compact flows.
    if (item.kind === "summary") continue;
    // Reconcile explicit scope with kind so personal facts never silently fall into `group`.
    const declaredUserScope = item.scope === "user" || item.scope === "member";
    const declaredGroupScope = item.scope === "group";
    if (declaredGroupScope && (item.kind === "profile" || item.kind === "preference")) continue;
    const effectiveKind = declaredUserScope && item.kind === "background" ? "profile" : item.kind;
    if (declaredUserScope && (effectiveKind === "consensus" || effectiveKind === "decision")) {
      continue;
    }
    const cleanSlot = normalizeMemorySlot(item.slot, knownNameList);
    if (!cleanSlot) continue;

    let cleanContent = item.content;
    if (item.action === "upsert") {
      const checked = validateAtomicMemoryContent(item.content);
      if (!checked.ok) continue;
      cleanContent = checked.value;
    }

    const mappedIds = [
      ...new Set(
        item.evidence
          .map((id) => (evidence.has(id) ? id : (externalToArchiveId.get(id) ?? id)))
          .filter((id) => !assistantIds.has(id)),
      ),
    ];
    if (mappedIds.some((id) => !evidence.has(id))) continue;
    const multiParty = effectiveKind === "consensus" || effectiveKind === "decision";
    const anchor =
      batch.findLast(({ id }) => mappedIds.includes(id)) ??
      (batch.length === 1 && !multiParty ? current : undefined);
    if (!anchor) continue;
    const speaker = evidence.get(anchor.id);
    const rawIds = mappedIds.includes(anchor.id) ? mappedIds : [...mappedIds, anchor.id];
    if (multiParty) {
      if (new Set(rawIds.map((id) => evidence.get(id))).size < 2) continue;
    } else if (effectiveKind !== "background") {
      if (!speaker || rawIds.some((id) => evidence.get(id) !== speaker)) continue;
    }
    const subject =
      effectiveKind === "profile" || effectiveKind === "preference" ? speaker : "group";
    const normalizedItem = effectiveKind === item.kind ? item : { ...item, kind: effectiveKind };
    const key = JSON.stringify([subject, effectiveKind, cleanSlot.toLowerCase()]);
    const order = batchOrder.get(anchor.id)!;
    if (order > (updates.get(key)?.order ?? -1)) {
      updates.set(key, {
        item: normalizedItem,
        slot: cleanSlot,
        content: cleanContent,
        anchor,
        rawIds,
        order,
      });
    }
  }

  for (const { item, slot, content, anchor, rawIds } of [...updates.values()].sort(
    (a, b) => a.order - b.order,
  )) {
    if (item.action === "retire") {
      if (store.memory.retire(anchor, item.kind, slot, content || undefined)) {
        recordAccepted(anchor.id);
      }
      continue;
    }
    // Prevent ephemeral short-lived group chatter (`background/short`) from polluting
    // every turn's global L1 prompt; keep it contextual unless explicitly medium/long.
    const effectiveHorizon = item.horizon;
    const effectiveActivation =
      item.kind === "background" && (!effectiveHorizon || effectiveHorizon === "short")
        ? "contextual"
        : item.activation;
    const saved = store.memory.capture(anchor, item.kind, slot, content, rawIds, {
      ...(effectiveHorizon ? { horizon: effectiveHorizon } : {}),
      ...(effectiveActivation ? { activation: effectiveActivation } : {}),
      ...(item.tags ? { tags: item.tags } : {}),
    });
    if (saved) recordAccepted(anchor.id);
    if (item.supersedes?.length) {
      const retireKinds =
        item.kind === "profile" || item.kind === "preference"
          ? ([item.kind, item.kind === "profile" ? "preference" : "profile"] as const)
          : ([item.kind] as const);
      for (const oldSlot of item.supersedes) {
        const cleanOld = normalizeMemorySlot(oldSlot, knownNameList);
        if (!cleanOld) continue;
        for (const rKind of retireKinds) {
          if (rKind === item.kind && cleanOld.toLowerCase() === slot.toLowerCase()) continue;
          if (store.memory.retire(anchor, rKind, cleanOld, `更新/合并至 ${slot}`) && !saved) {
            recordAccepted(anchor.id);
          }
        }
      }
    }
  }

  return {
    accepted,
    model: { id: output.modelId, simulated: output.simulated },
    estimatedInputTokens: estimateTextTokens(agent.instruction) + estimateTextTokens(input),
    estimatedOutputTokens: estimateTextTokens(output.output),
  };
}
