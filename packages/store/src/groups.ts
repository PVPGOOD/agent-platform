import {
  conversationKey as makeConversationKey,
  now,
  type ConversationRef,
} from "@agent-platform/protocol";
import type { StoreDatabase } from "./database.js";
import type { SettingsRepository } from "./settings.js";

export interface PlatformGroupMember {
  accountId: string;
  platformUserId: string | null;
  displayName: string;
  accountNickname: string;
  externalUserId: string;
  platform: string;
  role: string;
  groupRole: string | null;
  lastSeenAt: string;
}

export interface PlatformGroupRecord {
  conversationKey: string;
  connectorId: string;
  platform: string;
  externalGroupId: string;
  kind: "group" | "private";
  name: string;
  nameLocked: boolean;
  notes: string;
  updateNotices: boolean;
  revision: number;
  lastActiveAt: string;
  memberCount: number;
  activeMemoryCount: number;
  members: PlatformGroupMember[];
}

export class GroupsRepository {
  constructor(
    private readonly db: StoreDatabase,
    private readonly settings: SettingsRepository,
  ) {
    this.backfillFromMessages();
  }

  private backfillFromMessages(): void {
    this.db.transaction(() => {
      const convRows = this.db.sql
        .prepare(
          `SELECT m.conversation_key AS conversationKey,
                  m.connector_id AS connectorId,
                  json_extract(m.data,'$.message.conversation.platform') AS platform,
                  json_extract(m.data,'$.message.conversation.conversationId') AS externalGroupId,
                  json_extract(m.data,'$.message.conversation.kind') AS kind,
                  coalesce(nullif(json_extract(m.data,'$.message.conversation.name'),''),
                           json_extract(m.data,'$.message.conversation.conversationId')) AS name,
                  max(json_extract(m.data,'$.message.sentAt')) AS lastActiveAt
           FROM messages m
           LEFT JOIN platform_groups g ON g.conversation_key = m.conversation_key
           WHERE g.conversation_key IS NULL
           GROUP BY m.conversation_key`,
        )
        .all() as {
        conversationKey: string;
        connectorId: string;
        platform: string;
        externalGroupId: string;
        kind: "group" | "private";
        name: string;
        lastActiveAt: string | null;
      }[];

      if (convRows.length) {
        const insertGroup = this.db.sql.prepare(
          `INSERT OR IGNORE INTO platform_groups
           (conversation_key, connector_id, platform, external_group_id, kind, name, name_locked, notes, revision, last_active_at)
           VALUES (?,?,?,?,?,?,0,'',1,?)`,
        );
        const at = now();
        for (const row of convRows) {
          if (!row.platform || !row.externalGroupId) continue;
          insertGroup.run(
            row.conversationKey,
            row.connectorId,
            row.platform,
            row.externalGroupId,
            row.kind === "private" ? "private" : "group",
            row.name || row.externalGroupId,
            row.lastActiveAt ?? at,
          );
        }
      }

      // Backfill group_members from human messages.
      this.db.sql.exec(
        `INSERT OR IGNORE INTO group_members (conversation_key, account_id, group_role, last_seen_at)
         SELECT m.conversation_key,
                json_array(json_extract(m.data,'$.message.sender.platform'),
                           json_extract(m.data,'$.message.sender.userId')),
                json_extract(m.data,'$.message.sender.platformRole'),
                max(json_extract(m.data,'$.message.sentAt'))
         FROM messages m
         JOIN platform_groups g ON g.conversation_key = m.conversation_key
         WHERE json_extract(m.data,'$.self') = 0
         GROUP BY m.conversation_key,
                  json_array(json_extract(m.data,'$.message.sender.platform'),
                             json_extract(m.data,'$.message.sender.userId'))`,
      );

      // One-time migration of legacy `update_notice_groups` settings blob into platform_groups.update_notices.
      const legacyNotices =
        this.settings.get<{ connectorId: string; platform: string; conversationId: string }[]>(
          "update_notice_groups",
        );
      if (legacyNotices !== undefined) {
        const at = now();
        const insertNoticeGroup = this.db.sql.prepare(
          `INSERT INTO platform_groups
           (conversation_key, connector_id, platform, external_group_id, kind, name, name_locked, notes, update_notices, revision, last_active_at)
           VALUES (?,?,?,?,'group',?,0,'',1,1,?)
           ON CONFLICT(conversation_key) DO UPDATE SET update_notices=1`,
        );
        for (const item of legacyNotices) {
          const key = makeConversationKey(item.connectorId, {
            platform: item.platform,
            conversationId: item.conversationId,
            kind: "group",
          });
          insertNoticeGroup.run(
            key,
            item.connectorId,
            item.platform,
            item.conversationId,
            item.conversationId,
            at,
          );
        }
        this.settings.set("update.notice_groups.configured", true);
        this.settings.delete("update_notice_groups");
      }
    });
  }

  /**
   * Seeds default update-notice groups (from environment/config) into `platform_groups` on first boot.
   */
  seedUpdateNoticeDefaults(
    defaults: readonly { connectorId: string; platform: string; conversationId: string }[],
  ): void {
    if (!defaults.length) return;
    if (this.settings.get<boolean>("update.notice_groups.configured")) return;
    this.db.transaction(() => {
      const hasAny = this.db.sql
        .prepare("SELECT 1 FROM platform_groups WHERE update_notices=1 LIMIT 1")
        .get();
      if (hasAny) return;
      const at = now();
      const upsert = this.db.sql.prepare(
        `INSERT INTO platform_groups
         (conversation_key, connector_id, platform, external_group_id, kind, name, name_locked, notes, update_notices, revision, last_active_at)
         VALUES (?,?,?,?,'group',?,0,'',1,1,?)
         ON CONFLICT(conversation_key) DO UPDATE SET update_notices=1`,
      );
      for (const item of defaults) {
        const key = makeConversationKey(item.connectorId, {
          platform: item.platform,
          conversationId: item.conversationId,
          kind: "group",
        });
        upsert.run(
          key,
          item.connectorId,
          item.platform,
          item.conversationId,
          item.conversationId,
          at,
        );
      }
      this.settings.set("update.notice_groups.configured", true);
    });
  }

  updateNoticeTargets(): PlatformGroupRecord[] {
    return this.list("group").filter((g) => g.updateNotices);
  }

  setUpdateNotice(
    conversationKey: string,
    enabled: boolean,
    actorId?: string,
  ):
    | { ok: true; changed: boolean; group: PlatformGroupRecord; totalSubscribedGroups: number }
    | "missing"
    | "private" {
    const status = this.db.transaction<"missing" | "private" | { changed: boolean }>(() => {
      const row = this.db.sql
        .prepare(
          `SELECT kind, update_notices AS updateNotices FROM platform_groups WHERE conversation_key=?`,
        )
        .get(conversationKey) as { kind: string; updateNotices: number } | undefined;
      if (!row) return "missing";
      if (row.kind !== "group") return "private";
      const current = Boolean(row.updateNotices);
      if (current === enabled) return { changed: false };
      this.db.sql
        .prepare(
          `UPDATE platform_groups SET update_notices=?, revision=revision+1 WHERE conversation_key=?`,
        )
        .run(enabled ? 1 : 0, conversationKey);
      this.settings.set("update.notice_groups.configured", true);
      const countRow = this.db.sql
        .prepare(
          "SELECT COUNT(*) AS cnt FROM platform_groups WHERE kind='group' AND update_notices=1",
        )
        .get() as { cnt?: number };
      this.settings.audit("update.notice_groups.updated", {
        count: Number(countRow?.cnt ?? 0),
        conversationKey,
        action: enabled ? "subscribe" : "unsubscribe",
        ...(actorId ? { actorId } : {}),
      });
      return { changed: true };
    });
    if (status === "missing" || status === "private") return status;
    const group = this.get(conversationKey)!;
    return {
      ok: true,
      changed: status.changed,
      group,
      totalSubscribedGroups: this.updateNoticeTargets().length,
    };
  }

  setUpdateNoticeGroups(conversationKeys: readonly string[]): PlatformGroupRecord[] {
    const unique = [...new Set(conversationKeys.map((k) => k.trim()).filter(Boolean))];
    this.db.transaction(() => {
      this.db.sql
        .prepare("UPDATE platform_groups SET update_notices=0 WHERE update_notices=1")
        .run();
      if (unique.length) {
        const stmt = this.db.sql.prepare(
          `UPDATE platform_groups SET update_notices=1, revision=revision+1
           WHERE conversation_key=? AND kind='group'`,
        );
        for (const key of unique) stmt.run(key);
      }
      this.settings.set("update.notice_groups.configured", true);
      const countRow = this.db.sql
        .prepare(
          "SELECT COUNT(*) AS cnt FROM platform_groups WHERE kind='group' AND update_notices=1",
        )
        .get() as { cnt?: number };
      this.settings.audit("update.notice_groups.updated", {
        count: Number(countRow?.cnt ?? 0),
      });
    });
    return this.updateNoticeTargets();
  }

  nameFor(conversationKey: string): string | null {
    const row = this.db.sql
      .prepare("SELECT name FROM platform_groups WHERE conversation_key=?")
      .get(conversationKey) as { name?: string } | undefined;
    return row?.name ?? null;
  }

  observeMessage(
    conversationKey: string,
    connectorId: string,
    conversation: ConversationRef,
    accountId: string | null,
    groupRole: string | undefined,
    sentAt: string,
  ): void {
    const incomingName = conversation.name?.trim() || conversation.conversationId;
    this.db.sql
      .prepare(
        `INSERT INTO platform_groups
         (conversation_key, connector_id, platform, external_group_id, kind, name, name_locked, notes, revision, last_active_at)
         VALUES (?,?,?,?,?,?,0,'',1,?)
         ON CONFLICT(conversation_key) DO UPDATE SET
           name = CASE
             WHEN platform_groups.name_locked = 1 THEN platform_groups.name
             WHEN excluded.name != excluded.external_group_id THEN excluded.name
             ELSE platform_groups.name
           END,
           last_active_at = CASE
             WHEN excluded.last_active_at > platform_groups.last_active_at THEN excluded.last_active_at
             ELSE platform_groups.last_active_at
           END`,
      )
      .run(
        conversationKey,
        connectorId,
        conversation.platform,
        conversation.conversationId,
        conversation.kind,
        incomingName,
        sentAt,
      );
    if (accountId) {
      this.db.sql
        .prepare(
          `INSERT INTO group_members (conversation_key, account_id, group_role, last_seen_at)
           VALUES (?,?,?,?)
           ON CONFLICT(conversation_key, account_id) DO UPDATE SET
             group_role = coalesce(excluded.group_role, group_members.group_role),
             last_seen_at = CASE
               WHEN excluded.last_seen_at > group_members.last_seen_at THEN excluded.last_seen_at
               ELSE group_members.last_seen_at
             END`,
        )
        .run(conversationKey, accountId, groupRole ?? null, sentAt);
    }
  }

  list(kind?: "group" | "private"): PlatformGroupRecord[] {
    this.backfillFromMessages();
    const rows = (
      kind
        ? this.db.sql
            .prepare(
              `SELECT conversation_key AS conversationKey, connector_id AS connectorId, platform,
                      external_group_id AS externalGroupId, kind, name, name_locked AS nameLocked,
                      notes, update_notices AS updateNotices, revision, last_active_at AS lastActiveAt
               FROM platform_groups WHERE kind=? ORDER BY last_active_at DESC LIMIT 200`,
            )
            .all(kind)
        : this.db.sql
            .prepare(
              `SELECT conversation_key AS conversationKey, connector_id AS connectorId, platform,
                      external_group_id AS externalGroupId, kind, name, name_locked AS nameLocked,
                      notes, update_notices AS updateNotices, revision, last_active_at AS lastActiveAt
               FROM platform_groups ORDER BY last_active_at DESC LIMIT 200`,
            )
            .all()
    ) as {
      conversationKey: string;
      connectorId: string;
      platform: string;
      externalGroupId: string;
      kind: "group" | "private";
      name: string;
      nameLocked: number;
      notes: string;
      updateNotices: number;
      revision: number;
      lastActiveAt: string;
    }[];

    if (!rows.length) return [];

    const memberRows = this.db.sql
      .prepare(
        `SELECT gm.conversation_key AS conversationKey, gm.account_id AS accountId,
                ua.platform_user_id AS platformUserId,
                coalesce(pu.display_name, ua.nickname, gm.account_id) AS displayName,
                coalesce(ua.nickname, gm.account_id) AS accountNickname,
                coalesce(ua.external_user_id, '') AS externalUserId,
                coalesce(ua.platform, '') AS platform,
                coalesce(pu.role, 'member') AS role,
                gm.group_role AS groupRole,
                gm.last_seen_at AS lastSeenAt
         FROM group_members gm
         LEFT JOIN user_accounts ua ON ua.account_id = gm.account_id
         LEFT JOIN platform_users pu ON pu.id = ua.platform_user_id
         ORDER BY gm.last_seen_at DESC`,
      )
      .all() as unknown as (PlatformGroupMember & { conversationKey: string })[];
    const membersByGroup = new Map<string, PlatformGroupMember[]>();
    for (const { conversationKey, ...member } of memberRows) {
      const list = membersByGroup.get(conversationKey) ?? [];
      list.push(member);
      membersByGroup.set(conversationKey, list);
    }

    const memCounts = this.db.sql
      .prepare(
        `SELECT m.conversation_key AS conversationKey, COUNT(*) AS cnt
         FROM memory_items m
         JOIN memory_versions v ON v.item_id = m.id AND v.valid_to IS NULL
         GROUP BY m.conversation_key`,
      )
      .all() as { conversationKey: string; cnt: number }[];
    const memMap = new Map(memCounts.map((r) => [r.conversationKey, Number(r.cnt)]));

    return rows.map((row) => {
      const members = membersByGroup.get(row.conversationKey) ?? [];
      return {
        ...row,
        nameLocked: Boolean(row.nameLocked),
        updateNotices: Boolean(row.updateNotices),
        memberCount: members.length,
        activeMemoryCount: memMap.get(row.conversationKey) ?? 0,
        members,
      };
    });
  }

  get(conversationKey: string): PlatformGroupRecord | undefined {
    return this.list().find((g) => g.conversationKey === conversationKey);
  }

  update(
    conversationKey: string,
    revision: number,
    patch: {
      name?: string | undefined;
      notes?: string | undefined;
      updateNotices?: boolean | undefined;
    },
  ): PlatformGroupRecord | "missing" | "conflict" {
    const status = this.db.transaction<"ok" | "missing" | "conflict">(() => {
      const current = this.db.sql
        .prepare(
          `SELECT kind, name, name_locked AS nameLocked, notes, update_notices AS updateNotices, revision FROM platform_groups WHERE conversation_key=?`,
        )
        .get(conversationKey) as
        | {
            kind: string;
            name: string;
            nameLocked: number;
            notes: string;
            updateNotices: number;
            revision: number;
          }
        | undefined;
      if (!current) return "missing";
      if (current.revision !== revision) return "conflict";
      const nextName = patch.name !== undefined ? patch.name.trim() || current.name : current.name;
      const nextLocked = patch.name !== undefined ? 1 : current.nameLocked;
      const nextNotes = patch.notes !== undefined ? patch.notes.trim() : current.notes;
      const nextNotices =
        patch.updateNotices !== undefined && current.kind === "group"
          ? patch.updateNotices
            ? 1
            : 0
          : current.updateNotices;
      this.db.sql
        .prepare(
          `UPDATE platform_groups SET name=?, name_locked=?, notes=?, update_notices=?, revision=revision+1 WHERE conversation_key=?`,
        )
        .run(nextName, nextLocked, nextNotes, nextNotices, conversationKey);
      if (patch.updateNotices !== undefined && current.kind === "group") {
        this.settings.set("update.notice_groups.configured", true);
      }
      this.settings.audit("group.updated", {
        conversationKey,
        name: nextName,
        updateNotices: Boolean(nextNotices),
      });
      return "ok";
    });
    if (status !== "ok") return status;
    return this.get(conversationKey)!;
  }
}
