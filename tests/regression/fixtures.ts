import { DatabaseSync } from "node:sqlite";
import { conversationKey, type ConversationRef } from "@agent-platform/protocol";
import { toLocalDayKey, type PlatformStore } from "@agent-platform/store";
import type { Scenario } from "./scenario.js";

export function seedFixtures(
  scenario: Scenario,
  store: PlatformStore,
  databasePath: string,
  connectorId: string,
  conversation: ConversationRef,
) {
  const convKey = conversationKey(connectorId, conversation);
  const conversationId = conversation.conversationId;
  if (scenario.seedRoles?.length) {
    for (const entry of scenario.seedRoles) {
      store.users.setAccountRole(
        conversation.platform,
        entry.userId,
        entry.role,
        entry.nickname ?? entry.userId,
      );
    }
  }
  if (scenario.seedHistory?.length) {
    const seedDb = new DatabaseSync(databasePath);
    try {
      const insert = seedDb.prepare(
        `INSERT INTO messages(id, connector_id, external_id, conversation_key, data, sent_at, day_key, cold_ref)
         VALUES (?,?,?,?,?,?,?,NULL)`,
      );
      for (const turn of scenario.seedHistory) {
        const isSelf = turn.role === "assistant";
        const sentAt = new Date(Date.now() + (turn.offsetMs ?? 0)).toISOString();
        const messageId = crypto.randomUUID();
        const archived = {
          id: crypto.randomUUID(),
          connectorId,
          conversationKey: convKey,
          message: {
            messageId,
            conversation,
            sender: isSelf
              ? { platform: conversation.platform, userId: "bot", nickname: "Agent" }
              : {
                  platform: conversation.platform,
                  userId: turn.userId ?? conversationId,
                  nickname: turn.nickname ?? "Regression",
                  ...(turn.platformRole ? { platformRole: turn.platformRole } : {}),
                },
            segments: [{ type: "text" as const, text: turn.text }],
            sentAt,
          },
          self: isSelf,
          receivedAt: sentAt,
        };
        insert.run(
          archived.id,
          connectorId,
          messageId,
          convKey,
          JSON.stringify(archived),
          sentAt,
          toLocalDayKey(sentAt) || null,
        );
      }
    } finally {
      seedDb.close();
    }
  }
  if (scenario.seedMemories?.length) {
    const seedDb = new DatabaseSync(databasePath);
    try {
      const insertItem = seedDb.prepare(
        "INSERT INTO memory_items (id, conversation_key, subject, kind, slot, horizon, activation, scope_mode, tags, meta_version) VALUES (?,?,?,?,?,?,?,?,?,1)",
      );
      const insertVersion = seedDb.prepare(
        "INSERT INTO memory_versions (item_id, revision, content, status, source, evidence_id, valid_from, valid_to) VALUES (?,?,?,?,?,?,?,NULL)",
      );
      for (const entry of scenario.seedMemories) {
        const itemId = crypto.randomUUID();
        const validFrom = new Date(Date.now() + (entry.offsetMs ?? 0)).toISOString();
        let resolvedSubject = entry.subject;
        if (entry.subject !== "group" && !entry.subject.startsWith("user:")) {
          try {
            const parsed = JSON.parse(entry.subject) as unknown;
            if (
              Array.isArray(parsed) &&
              parsed.length === 2 &&
              typeof parsed[0] === "string" &&
              typeof parsed[1] === "string"
            ) {
              const turnNick = scenario.turns?.find((t) => t.userId === parsed[1])?.nickname;
              resolvedSubject = store.users.ensureAccount(
                conversation.platform,
                parsed[1],
                turnNick,
              );
            }
          } catch {
            // Keep literal subject if not a JSON tuple.
          }
        }
        const source = resolvedSubject === "group" ? "derived" : "self";
        const horizon = entry.horizon ?? "long";
        const activation =
          entry.activation ?? (resolvedSubject === "group" ? "global" : "contextual");
        const scopeMode =
          entry.scopeMode ?? (resolvedSubject === "group" ? "conversation" : "global");
        const tags = JSON.stringify(entry.tags ?? []);
        insertItem.run(
          itemId,
          convKey,
          resolvedSubject,
          entry.kind,
          entry.slot,
          horizon,
          activation,
          scopeMode,
          tags,
        );
        insertVersion.run(
          itemId,
          entry.revision ?? 1,
          entry.content,
          "active",
          source,
          null,
          validFrom,
        );
      }
    } finally {
      seedDb.close();
    }
  }
}
