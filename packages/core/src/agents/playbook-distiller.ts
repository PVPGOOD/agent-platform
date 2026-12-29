import { z } from "zod";
import { messageText } from "@agent-platform/protocol";
import {
  PLAYBOOK_DISTILL_INSTRUCTION,
  normalizeStringList,
  validateAtomicMemoryContent,
  type AgentDefinition,
} from "@agent-platform/domains";
import type { ArchivedMessage, ExecutionNode, PlatformStore } from "@agent-platform/store";
import { parseJsonl } from "./jsonl.js";
import type { AgentRunner } from "./runner.js";

const playbookDeltaSchema = z.object({
  action: z.enum(["upsert", "retire"]).optional().default("upsert"),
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
    .transform((s) => s.slice(0, 220)),
  tags: z
    .array(
      z
        .string()
        .trim()
        .min(1)
        .transform((s) => s.slice(0, 24)),
    )
    .optional(),
  supersedes: z
    .array(
      z
        .string()
        .trim()
        .min(1)
        .transform((s) => s.slice(0, 48)),
    )
    .optional(),
});

export interface PlaybookDistillResult {
  distilled: boolean;
  upserted: number;
  retired: number;
  skipped: boolean;
  reason?: string;
}

function summarizeTrajectory(nodes: readonly ExecutionNode[]) {
  return nodes
    .filter((node) => node.kind === "tool" || node.kind === "dispatch")
    .slice(0, 24)
    .map((node) => ({
      kind: node.kind,
      name: node.name,
      state: node.state,
      ...(node.error
        ? {
            error: node.error
              .replace(/(?:Bearer|token|key|secret|password)\s*[:=]?\s*\S+/gi, "[REDACTED]")
              .slice(0, 120),
          }
        : {}),
    }));
}

/**
 * ACE-style (Reflector + Curator strict JSONL delta) + AWM/ExpeL procedural distiller.
 * Reuses `memory_items` + `memory_fts` + `graphology` directly — zero extra tables.
 */
export async function distillPlaybook(
  store: PlatformStore,
  runner: AgentRunner,
  agent: AgentDefinition,
  archived: ArchivedMessage,
  nodes: readonly ExecutionNode[],
  signal: AbortSignal,
  options?: { userFeedback?: string | undefined; force?: boolean | undefined },
): Promise<PlaybookDistillResult> {
  const trajectory = summarizeTrajectory(nodes);
  const hadFailure = trajectory.some((step) => step.state === "failed");
  // Skip trivial single-step runs unless explicitly forced or paired with recovery/feedback.
  if (!options?.force && trajectory.length < 2 && !hadFailure && !options?.userFeedback) {
    return { distilled: false, upserted: 0, retired: 0, skipped: true, reason: "trivial_run" };
  }

  const existingPlaybooks = store.memory
    .list(archived.conversationKey, false)
    .filter(
      (item) =>
        item.subject === "group" &&
        item.kind === "background" &&
        (item.slot.startsWith("经验：") || item.tags.includes("经验")),
    )
    .slice(0, 20)
    .map((item) => ({
      slot: item.slot,
      content: item.content,
      tags: item.tags,
    }));

  const input = JSON.stringify({
    question: messageText(archived.message).replace(/\s+/g, " ").trim().slice(0, 240),
    ...(options?.userFeedback ? { userFeedback: options.userFeedback.slice(0, 160) } : {}),
    trajectory,
    existingPlaybooks,
  });

  const output = await runner.run(
    {
      ...agent,
      allowedTools: [],
      instruction: PLAYBOOK_DISTILL_INSTRUCTION,
      budget: {
        ...agent.budget,
        wallMs: Math.max(agent.budget.wallMs, 45_000),
        maxOutputTokens: Math.min(agent.budget.maxOutputTokens ?? 1_024, 1_024),
        maxOutputCharacters: Math.min(agent.budget.maxOutputCharacters ?? 3_000, 3_000),
      },
    },
    {
      input,
      context: "",
      signal,
      usageMeta: {
        conversationKey: archived.conversationKey,
        connectorId: archived.connectorId,
        platform: archived.message.conversation.platform,
        source: "memory.distill_playbook",
      },
    },
    () => {},
  );
  signal.throwIfAborted();

  const parsed = parseJsonl(output.output, playbookDeltaSchema, {
    maxItems: 4,
    allowSkipAction: true,
  });
  if (!parsed.items.length) {
    return { distilled: false, upserted: 0, retired: 0, skipped: true };
  }

  let upserted = 0;
  let retired = 0;
  for (const item of parsed.items) {
    const slot = item.slot.startsWith("经验：") ? item.slot : `经验：${item.slot}`.slice(0, 48);
    if (item.action === "retire") {
      if (store.memory.retire(archived, "background", slot, item.content || "经验已过时")) {
        retired++;
      }
      if (slot !== item.slot) {
        if (store.memory.retire(archived, "background", item.slot, item.content || "经验已过时")) {
          retired++;
        }
      }
      continue;
    }
    const checked = validateAtomicMemoryContent(item.content);
    if (!checked.ok) continue;
    const tags = normalizeStringList(["经验", ...(item.tags ?? [])], 6, 24);
    const saved = store.memory.capture(archived, "background", slot, checked.value, [archived.id], {
      horizon: "medium",
      activation: "contextual",
      scopeMode: "conversation",
      tags,
    });
    if (saved) upserted++;
    for (const oldSlot of item.supersedes ?? []) {
      if (oldSlot.toLowerCase() === slot.toLowerCase()) continue;
      if (store.memory.retire(archived, "background", oldSlot, `合并至 ${slot}`)) {
        retired++;
      }
    }
  }

  if (upserted > 0 || retired > 0) {
    store.settings.audit("memory.playbook_distilled", {
      conversationKey: archived.conversationKey,
      messageId: archived.id,
      upserted,
      retired,
    });
  }

  return {
    distilled: upserted > 0 || retired > 0,
    upserted,
    retired,
    skipped: false,
  };
}
