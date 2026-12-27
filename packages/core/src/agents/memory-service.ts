import { z } from "zod";
import type { TextEmbedder } from "@agent-platform/models";
import { messageText, now } from "@agent-platform/protocol";
import { CONSOLIDATE_USER_MEMORY_INSTRUCTION, type AgentDefinition } from "@agent-platform/domains";
import type { ArchivedMessage, MemoryEntry, PlatformStore } from "@agent-platform/store";
import type { MemoryRecallInput, MemorySaveInput } from "@agent-platform/tools";
import { extractSubagentMemoryCard, formatLocalTime, type MemoryIndexEntry } from "./context.js";
import {
  EPISODIC_L1_MIN_WEIGHT,
  formatAgeLabel,
  scoreAndSortMemory,
  type HeatTier,
  type ScoredMemoryItem,
} from "./decay.js";
import { parseJsonl } from "./jsonl.js";
import { organizeMemory } from "./memory-organizer.js";
import type { AgentRunner } from "./runner.js";

const consolidationItemSchema = z.object({
  action: z.enum(["upsert", "retire"]).optional().default("upsert"),
  kind: z.enum(["profile", "preference"]),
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
    .transform((s) => s.slice(0, 1200)),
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
    .transform((arr) => (arr ? arr.slice(0, 8) : undefined)),
  supersedes: z
    .array(
      z
        .string()
        .trim()
        .min(1)
        .transform((s) => s.slice(0, 48)),
    )
    .optional()
    .transform((arr) => (arr ? arr.slice(0, 8) : undefined)),
});

export interface ScoredMemoryViewMetrics {
  weight: number;
  heat: HeatTier;
  ageLabel: string;
  recordedAt: string;
}

export interface UserConsolidationResult {
  consolidated: boolean;
  updated: number;
  retired: number;
  usedModel: boolean;
}

/**
 * Single consolidated Memory facade for the platform:
 * owns time-weight scoring, progressive L1/memoryIndex views, task-scoped subagent cards,
 * tool recall/save handlers, background organization, and post-merge user consolidation.
 */
export class MemoryService {
  constructor(
    private readonly store: PlatformStore,
    private readonly embedder?: TextEmbedder,
  ) {}

  async indexEmbedding(itemId: string, text: string, signal: AbortSignal): Promise<boolean> {
    if (!this.embedder || !this.store.memory.vectors.available) return false;
    const vector = await this.embedder(text, signal);
    if (!vector) return false;
    return this.store.memory.vectors.upsert(itemId, vector);
  }

  scoreEntry(entry: MemoryEntry, nowIso = now()): ScoredMemoryViewMetrics {
    if (entry.validTo) {
      const elapsed = Math.max(0, (Date.parse(nowIso) - Date.parse(entry.validFrom)) / 60_000);
      return {
        weight: 0,
        heat: "cold",
        ageLabel: formatAgeLabel(Number.isFinite(elapsed) ? elapsed : 0),
        recordedAt: formatLocalTime(entry.validFrom),
      };
    }
    const [scored] = scoreAndSortMemory([entry], nowIso, []);
    if (!scored) {
      return {
        weight: 1,
        heat: "hot",
        ageLabel: "刚刚",
        recordedAt: formatLocalTime(entry.validFrom),
      };
    }
    return {
      weight: scored.weight,
      heat: scored.heat,
      ageLabel: scored.ageLabel,
      recordedAt: scored.recordedAt,
    };
  }

  enrichViews<T extends MemoryEntry>(
    entries: readonly T[],
    nowIso = now(),
  ): (T & ScoredMemoryViewMetrics)[] {
    return entries.map((entry) => ({
      ...entry,
      ...this.scoreEntry(entry, nowIso),
    }));
  }

  buildPromptView(
    current: ArchivedMessage,
    history: readonly ArchivedMessage[],
    nowIso = now(),
  ): { memory: ScoredMemoryItem[]; memoryIndex: MemoryIndexEntry[] } {
    const recalled = this.store.memory.recall(current);
    const allScored = recalled.length
      ? scoreAndSortMemory(recalled, nowIso, history).filter(
          (item) => !(item.horizon === "short" && item.weight < EPISODIC_L1_MIN_WEIGHT),
        )
      : [];
    const memory = allScored.filter(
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
    return { memory, memoryIndex };
  }

  buildSubagentCard(
    current: ArchivedMessage,
    template: string,
    tasks: readonly string[],
    nowIso = now(),
  ) {
    return extractSubagentMemoryCard(this.store.memory.recall(current), template, tasks, nowIso);
  }

  saveForTool(archived: ArchivedMessage, input: MemorySaveInput) {
    const saved = this.store.memory.capture(
      archived,
      input.kind,
      input.slot,
      input.content,
      [archived.id],
      {
        ...(input.horizon ? { horizon: input.horizon } : {}),
        ...(input.activation ? { activation: input.activation } : {}),
        ...(input.tags ? { tags: input.tags } : {}),
      },
    );
    return {
      saved,
      scope: input.scope,
      kind: input.kind,
      slot: input.slot,
    };
  }

  async recallForTool(
    archived: ArchivedMessage,
    actorId: string,
    input: MemoryRecallInput,
    signal?: AbortSignal,
  ) {
    const limit = input.limit ?? 10;
    const excludePrivateOther = archived.message.conversation.kind !== "private";
    const queryEmbedding =
      this.embedder && this.store.memory.vectors.available && input.query?.trim()
        ? ((await this.embedder(input.query, signal ?? AbortSignal.timeout(8_000))) ?? undefined)
        : undefined;
    const rawMemories = this.store.memory.search(
      archived.conversationKey,
      actorId,
      input.query,
      limit,
      excludePrivateOther,
      {
        slots: input.slots,
        kind: input.kind,
        speaker: input.speaker,
        date: input.date,
        startDate: input.startDate,
        endDate: input.endDate,
        ...(queryEmbedding ? { queryEmbedding } : {}),
      },
    );
    const nowIso = now();
    // Expose only minimal semantic fields to the model — strip internal UUIDs,
    // decay scoring metadata, raw ISO timestamps, and empty archive arrays.
    const memories = rawMemories.map((entry) => {
      const scored = this.scoreEntry(entry, nowIso);
      return {
        scope: entry.subject === "group" ? "group" : "member",
        kind: entry.kind,
        slot: entry.slot,
        content: entry.content,
        recordedAt: scored.recordedAt,
        ageLabel: scored.ageLabel,
        ...(entry.tags.length ? { tags: entry.tags } : {}),
      };
    });
    const formatArchiveItem = (item: ArchivedMessage) => ({
      sender: item.self ? "Agent" : (item.message.sender.nickname ?? item.message.sender.userId),
      sentAt: formatLocalTime(item.message.sentAt),
      text: messageText(item.message).slice(0, 600),
    });
    if (input.includeArchive === false) {
      return { memories };
    }
    const digests = this.store.memory
      .listDigests(archived.conversationKey, limit)
      .filter((digest) => {
        const q = input.query?.trim().toLowerCase();
        if (!q) return true;
        const terms = q.split(/\s+/).filter(Boolean);
        const hay = `${digest.topic} ${digest.summary} ${digest.speakers.join(" ")}`.toLowerCase();
        return terms.some((term) => hay.includes(term));
      })
      .map((digest) => ({
        topic: digest.topic,
        summary: digest.summary,
        startAt: formatLocalTime(digest.startAt),
        endAt: formatLocalTime(digest.endAt),
        messageCount: digest.messageCount,
        speakers: digest.speakers,
        evidenceIds: digest.evidenceIds,
      }));
    const rawArchive = this.store.archive.queryMessages(archived.conversationKey, {
      limit,
      order: "latest",
      query: input.query,
      sender: input.speaker,
      date: input.date,
      startDate: input.startDate,
      endDate: input.endDate,
    });
    const archive = rawArchive.map(formatArchiveItem);

    const linkedMap = new Map<string, ArchivedMessage>();
    for (const digest of digests.slice(0, 3)) {
      if (digest.evidenceIds.length >= 2) {
        for (const msg of this.store.archive.messagesBetween(
          archived.conversationKey,
          digest.evidenceIds[0]!,
          digest.evidenceIds.at(-1)!,
          16,
        )) {
          linkedMap.set(msg.id, msg);
        }
      }
      if (linkedMap.size >= 24) break;
    }
    for (const mem of rawMemories.slice(0, 4)) {
      if (mem.conversationId !== archived.conversationKey) continue;
      const ids = mem.evidenceIds.length ? mem.evidenceIds : mem.evidenceId ? [mem.evidenceId] : [];
      if (mem.kind === "summary" && ids.length >= 2) {
        for (const msg of this.store.archive.messagesBetween(
          archived.conversationKey,
          ids[0]!,
          ids.at(-1)!,
          16,
        )) {
          linkedMap.set(msg.id, msg);
        }
      } else if (ids.length) {
        for (const msg of this.store.archive.messagesByIds(archived.conversationKey, ids)) {
          linkedMap.set(msg.id, msg);
        }
      }
      if (linkedMap.size >= 24) break;
    }
    const archiveIds = new Set(rawArchive.map((item) => item.id));
    const linkedArchive = [...linkedMap.values()]
      .filter((msg) => !archiveIds.has(msg.id))
      .slice(0, 20)
      .map(formatArchiveItem);
    return {
      memories,
      ...(digests.length ? { digests: digests.map(({ evidenceIds: _, ...rest }) => rest) } : {}),
      ...(archive.length ? { archive } : {}),
      ...(linkedArchive.length ? { linkedArchive } : {}),
    };
  }

  organize(
    runner: AgentRunner,
    agent: AgentDefinition,
    current: ArchivedMessage,
    signal: AbortSignal,
    batch?: readonly ArchivedMessage[],
  ) {
    return organizeMemory(this.store, runner, agent, current, signal, batch);
  }

  /**
   * Time-aware LLM consolidation for a Platform User after merging multiple accounts
   * (e.g. qq-official group A + group B OpenIDs). Resolves slot conflicts by recency,
   * retires duplicates/expired short states, and falls back safely if no model is bound.
   */
  async consolidateUser(
    runner: AgentRunner,
    agent: AgentDefinition | null,
    userId: string,
    signal: AbortSignal,
    mergeId?: string | null,
  ): Promise<UserConsolidationResult> {
    const active = this.store.memory
      .listBySubject(userId, false)
      .filter((m) => m.kind === "profile" || m.kind === "preference")
      .sort((a, b) => a.validFrom.localeCompare(b.validFrom));
    if (active.length < 2) {
      return { consolidated: false, updated: 0, retired: 0, usedModel: false };
    }
    if (!agent) {
      // Deterministic fallback when no memory model is bound: keep newer of `(合并)` duplicate pairs.
      const actions: Array<
        Parameters<PlatformStore["memory"]["applyUserConsolidation"]>[1][number]
      > = [];
      const baseBySlot = new Map<string, MemoryEntry>();
      for (const entry of active) {
        const base = entry.slot
          .replace(/\s*\(合并\d*\)$/, "")
          .trim()
          .toLowerCase();
        const prev = baseBySlot.get(`${entry.kind}\0${base}`);
        if (!prev) {
          baseBySlot.set(`${entry.kind}\0${base}`, entry);
        } else {
          // active is sorted oldest -> newest, so `entry` is newer than `prev`.
          actions.push({
            action: "upsert",
            kind: entry.kind as "profile" | "preference",
            slot: prev.slot.replace(/\s*\(合并\d*\)$/, "").trim(),
            content: entry.content,
            horizon: entry.horizon,
            activation: entry.activation,
            tags: [...new Set([...prev.tags, ...entry.tags])],
            supersedes: entry.slot !== prev.slot ? [entry.slot] : undefined,
          });
        }
      }
      if (!actions.length) return { consolidated: false, updated: 0, retired: 0, usedModel: false };
      const res = this.store.memory.applyUserConsolidation(userId, actions);
      if (mergeId) this.store.users.recordConsolidationSnapshot(mergeId, res.snapshot);
      return {
        consolidated: res.updated > 0 || res.retired > 0,
        updated: res.updated,
        retired: res.retired,
        usedModel: false,
      };
    }

    const nowIso = now();
    const output = await runner.run(
      {
        ...agent,
        allowedTools: [],
        instruction: CONSOLIDATE_USER_MEMORY_INSTRUCTION,
      },
      {
        input: JSON.stringify({
          currentTime: formatLocalTime(nowIso),
          currentDate: formatLocalTime(nowIso).slice(0, 10),
          memories: active.map((entry) => {
            const scored = this.scoreEntry(entry, nowIso);
            return {
              kind: entry.kind,
              slot: entry.slot,
              horizon: entry.horizon,
              activation: entry.activation,
              tags: entry.tags,
              content: entry.content,
              recordedAt: scored.recordedAt,
              ageLabel: scored.ageLabel,
              heat: scored.heat,
              weight: scored.weight,
              sourceConversation: entry.conversationName ?? entry.conversationId,
            };
          }),
        }),
        context: "",
        signal,
        usageMeta: {
          platform: "system",
          source: "memory.consolidate",
        },
      },
      () => {},
    );
    signal.throwIfAborted();
    const parsed = parseJsonl(output.output, consolidationItemSchema, {
      maxItems: 24,
      allowSkipAction: true,
    });
    const parsedActions = parsed.items;
    if (!parsedActions.length) {
      return { consolidated: false, updated: 0, retired: 0, usedModel: true };
    }
    const applied = this.store.memory.applyUserConsolidation(userId, parsedActions);
    if (mergeId) this.store.users.recordConsolidationSnapshot(mergeId, applied.snapshot);
    this.store.settings.audit("memory.user_consolidated", {
      userId,
      updated: applied.updated,
      retired: applied.retired,
      usedModel: true,
    });
    return {
      consolidated: applied.updated > 0 || applied.retired > 0,
      updated: applied.updated,
      retired: applied.retired,
      usedModel: true,
    };
  }
}
