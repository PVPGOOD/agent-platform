import { DatabaseSync } from "node:sqlite";
import { scoreAndSortMemory } from "@agent-platform/core";
import type { PlatformStore } from "@agent-platform/store";
import type { Scenario } from "./scenario.js";

interface OrganizerEvent {
  messageId: string;
  batchId?: string;
  batchSize?: number;
  estimatedInputTokens?: number;
  estimatedOutputTokens?: number;
  startedAt?: string;
  durationMs?: number;
  accepted?: number;
  model?: { id: string; simulated: boolean } | null;
  error?: string;
}

export function readOrganizerEvents(databasePath: string, messageIds: ReadonlySet<string>) {
  const db = new DatabaseSync(databasePath, { readOnly: true });
  try {
    return db
      .prepare(
        "SELECT kind, data FROM audit_events WHERE kind IN ('memory.organized', 'memory.organize_failed')",
      )
      .all()
      .flatMap(({ kind, data }) => {
        const event = JSON.parse(String(data)) as OrganizerEvent;
        return messageIds.has(event.messageId) ? [{ ...event, kind: String(kind) }] : [];
      });
  } finally {
    db.close();
  }
}

export function checkMemory(
  scenario: Scenario,
  store: PlatformStore,
  databasePath: string,
  conversationKey: string,
  inputIds: readonly string[],
  requiredOrganizerIds: readonly string[],
) {
  const events = readOrganizerEvents(databasePath, new Set(inputIds));
  const organized = events.filter(({ kind }) => kind === "memory.organized");
  const failed = events.filter(({ kind }) => kind === "memory.organize_failed");
  const failures: string[] = [];
  for (const messageId of requiredOrganizerIds) {
    const outcome = organized.find((event) => event.messageId === messageId);
    if (outcome?.model?.simulated !== false)
      failures.push(`消息 ${messageId} 未记录成功的真实静默记忆模型调用`);
  }
  for (const { messageId, error } of failed)
    failures.push(`消息 ${messageId} 的静默记忆整理失败${error ? `：${error}` : ""}`);

  const messages = store.archive.messages(conversationKey);
  const lastInput = messages.findLast(({ self }) => !self);
  const memories = store.memory.list(conversationKey, true);
  const recalled = lastInput ? store.memory.recall(lastInput) : memories;
  const scoredMemory = scoreAndSortMemory(recalled, new Date().toISOString(), messages);
  const scoredById = new Map(scoredMemory.map((item) => [item.id, item]));
  const counts = {
    organizeCount: new Set(organized.map((event) => event.batchId ?? event.messageId)).size,
    organizeFailedCount: new Set(failed.map((event) => event.batchId ?? event.messageId)).size,
  };
  failures.push(
    ...(scenario.checkMemory?.({
      memories: memories.map((memory) => ({
        ...memory,
        evidenceIds: store.memory.evidence(conversationKey, memory.id, memory.revision),
      })),
      messages: messages
        .filter(({ self }) => !self)
        .map(({ id, message }) => ({
          id,
          ...(message.sender.nickname ? { nickname: message.sender.nickname } : {}),
        })),
      scoredMemory,
      ...counts,
    }) ?? []),
  );
  return {
    failures,
    memories: memories.map((memory) => {
      const score = scoredById.get(memory.id);
      return {
        subject: memory.subject,
        kind: memory.kind,
        slot: memory.slot,
        content: memory.content,
        revision: memory.revision,
        status: memory.validTo ? "retired" : memory.status,
        horizon: memory.horizon,
        activation: memory.activation,
        tags: memory.tags,
        ...(score ? { weight: score.weight, heat: score.heat } : {}),
      };
    }),
    memoryStats: { ...counts, events },
  };
}
