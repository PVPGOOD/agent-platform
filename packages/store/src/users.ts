import { identityKey, now, type Role } from "@agent-platform/protocol";
import type { StoreDatabase } from "./database.js";
import type { ConsolidationSnapshot } from "./memory.js";
import type { ArchivedMessage } from "./records.js";
import type { SettingsRepository } from "./settings.js";

export interface PlatformUserAccount {
  accountId: string;
  platformUserId: string;
  platform: string;
  externalUserId: string;
  nickname: string;
  lastSeenAt: string;
  groups: { conversationKey: string; name: string; externalGroupId: string }[];
}

export interface PlatformUserRecord {
  id: string;
  displayName: string;
  role: Role;
  notes: string;
  revision: number;
  createdAt: string;
  updatedAt: string;
  accounts: PlatformUserAccount[];
  activeMemoryCount: number;
  retiredMemoryCount: number;
}

export interface BindAccountResult {
  mergeId: string | null;
  user: PlatformUserRecord;
  previousUserId: string | null;
  migratedMemoryCount: number;
  needsConsolidation: boolean;
}

export interface UserMergeRecord {
  id: string;
  targetUserId: string;
  targetName: string;
  sourceUserId: string;
  sourceName: string;
  movedAccountId: string;
  movedAccountLabel: string;
  migratedMemoryCount: number;
  consolidated: boolean;
  createdAt: string;
}

export interface UndoMergeResult {
  mergeId: string;
  restoredUser: PlatformUserRecord;
  targetUser: PlatformUserRecord | null;
  restoredMemoryCount: number;
}

function makeUserId(): string {
  return `user:${crypto.randomUUID()}`;
}

export class UsersRepository {
  constructor(
    private readonly db: StoreDatabase,
    private readonly settings: SettingsRepository,
  ) {
    this.backfillFromLegacy();
  }

  /**
   * Idempotently backfills legacy observed_identities / identities and legacy memory_items.subject
   * rows into canonical platform_users + user_accounts on startup so downstream code only ever
   * consumes canonical platform user IDs (`user:<uuid>`).
   */
  private backfillFromLegacy(): void {
    this.db.transaction(() => {
      const legacyRows = this.db.sql
        .prepare(
          `SELECT o.id, o.platform, o.user_id AS userId, o.nickname, o.linked_to AS linkedTo,
                  coalesce(i.role, 'member') AS role
           FROM observed_identities o
           LEFT JOIN identities i ON i.id = coalesce(o.linked_to, o.id)
           LEFT JOIN user_accounts ua ON ua.account_id = o.id
           WHERE ua.account_id IS NULL
           ORDER BY (o.linked_to IS NOT NULL) ASC, o.id ASC`,
        )
        .all() as {
        id: string;
        platform: string;
        userId: string;
        nickname: string;
        linkedTo: string | null;
        role: Role;
      }[];

      const at = now();
      const insertUser = this.db.sql.prepare(
        `INSERT INTO platform_users (id, display_name, role, notes, revision, created_at, updated_at)
         VALUES (?,?,?,'',1,?,?)`,
      );
      const insertAccount = this.db.sql.prepare(
        `INSERT OR IGNORE INTO user_accounts (account_id, platform_user_id, platform, external_user_id, nickname, last_seen_at)
         VALUES (?,?,?,?,?,?)`,
      );
      const findAccountUser = this.db.sql.prepare(
        `SELECT platform_user_id AS id FROM user_accounts WHERE account_id=?`,
      );

      for (const row of legacyRows) {
        let targetUserId: string | null = null;
        if (row.linkedTo) {
          const linked = findAccountUser.get(row.linkedTo) as { id?: string } | undefined;
          if (linked?.id) targetUserId = linked.id;
        }
        if (!targetUserId) {
          targetUserId = makeUserId();
          insertUser.run(targetUserId, row.nickname || row.userId, row.role, at, at);
        }
        insertAccount.run(
          row.id,
          targetUserId,
          row.platform,
          row.userId,
          row.nickname || row.userId,
          at,
        );
      }

      // Migrate any legacy memory_items whose subject is still a raw connector account_id.
      const legacyMemories = this.db.sql
        .prepare(
          `SELECT m.id, m.conversation_key AS conversationKey, m.kind, m.slot,
                  ua.platform_user_id AS targetUserId
           FROM memory_items m
           JOIN user_accounts ua ON ua.account_id = m.subject
           WHERE m.subject != 'group' AND m.subject NOT LIKE 'user:%'`,
        )
        .all() as {
        id: string;
        conversationKey: string;
        kind: string;
        slot: string;
        targetUserId: string;
      }[];

      if (legacyMemories.length) {
        const checkCollision = this.db.sql.prepare(
          `SELECT id FROM memory_items WHERE conversation_key=? AND subject=? AND kind=? AND slot=?`,
        );
        const moveItem = this.db.sql.prepare(
          `UPDATE memory_items SET subject=?, slot=? WHERE id=?`,
        );
        for (const item of legacyMemories) {
          let nextSlot = item.slot;
          let suffix = 1;
          while (checkCollision.get(item.conversationKey, item.targetUserId, item.kind, nextSlot)) {
            const tag = suffix === 1 ? " (合并)" : ` (合并${suffix})`;
            nextSlot = `${item.slot.slice(0, Math.max(1, 48 - tag.length))}${tag}`;
            suffix++;
          }
          moveItem.run(item.targetUserId, nextSlot, item.id);
        }
      }
    });
  }

  /**
   * Connector boundary entry point: maps a connector account `(platform, externalUserId)` to its
   * canonical platform user ID (`user:<uuid>`), creating a new Platform User if unseen.
   */
  ensureAccount(
    platform: string,
    externalUserId: string,
    nickname?: string,
    seenAt = now(),
  ): string {
    const accountId = identityKey({ platform, userId: externalUserId });
    const existing = this.db.sql
      .prepare("SELECT platform_user_id AS id FROM user_accounts WHERE account_id=?")
      .get(accountId) as { id?: string } | undefined;
    const resolvedNick = nickname?.trim() || externalUserId;
    if (existing?.id) {
      this.db.sql
        .prepare("UPDATE user_accounts SET nickname=?, last_seen_at=? WHERE account_id=?")
        .run(resolvedNick, seenAt, accountId);
      if (resolvedNick !== externalUserId) {
        this.db.sql
          .prepare(
            `UPDATE platform_users SET display_name=?, updated_at=?
             WHERE id=? AND display_name=?`,
          )
          .run(resolvedNick, seenAt, existing.id, externalUserId);
      }
      return existing.id;
    }
    const userId = makeUserId();
    this.db.sql
      .prepare(
        `INSERT INTO platform_users (id, display_name, role, notes, revision, created_at, updated_at)
         VALUES (?,?,'member','',1,?,?)`,
      )
      .run(userId, resolvedNick, seenAt, seenAt);
    this.db.sql
      .prepare(
        `INSERT OR IGNORE INTO user_accounts (account_id, platform_user_id, platform, external_user_id, nickname, last_seen_at)
         VALUES (?,?,?,?,?,?)`,
      )
      .run(accountId, userId, platform, externalUserId, resolvedNick, seenAt);
    return userId;
  }

  /**
   * Returns the canonical platform user ID (`user:<uuid>`) for an archived message.
   * Prefers `archived.userId` stamped at ingest; falls back to mapping `sender` for legacy rows.
   */
  resolveMessageUserId(archived: ArchivedMessage): string {
    if (archived.userId) {
      const exists = this.db.sql
        .prepare("SELECT id FROM platform_users WHERE id=?")
        .get(archived.userId) as { id?: string } | undefined;
      if (exists?.id) return exists.id;
    }
    const sender = archived.message.sender;
    const mapped = this.resolveAccountUserId(sender.platform, sender.userId);
    if (mapped) return mapped;
    return this.db.transaction(() =>
      this.ensureAccount(
        sender.platform,
        sender.userId,
        sender.nickname ?? sender.userId,
        archived.message.sentAt,
      ),
    );
  }

  resolveAccountUserId(platform: string, externalUserId: string): string | null {
    const accountId = identityKey({ platform, userId: externalUserId });
    const row = this.db.sql
      .prepare("SELECT platform_user_id AS id FROM user_accounts WHERE account_id=?")
      .get(accountId) as { id?: string } | undefined;
    return row?.id ?? null;
  }

  /**
   * Resolves either a canonical `platform_users.id` (`user:...`) or a connector `account_id`
   * into the canonical platform user ID.
   */
  resolveUserId(userOrAccountId: string): string | null {
    if (userOrAccountId.startsWith("user:")) {
      const exists = this.db.sql
        .prepare("SELECT id FROM platform_users WHERE id=?")
        .get(userOrAccountId) as { id?: string } | undefined;
      return exists?.id ?? null;
    }
    const row = this.db.sql
      .prepare("SELECT platform_user_id AS id FROM user_accounts WHERE account_id=?")
      .get(userOrAccountId) as { id?: string } | undefined;
    return row?.id ?? null;
  }

  /**
   * Resolves a user spoken of in a conversation (by canonical platform user ID or by a member's
   * connector external user ID in that conversation) to their canonical Platform User record.
   */
  resolveInConversation(
    conversationKey: string,
    userOrExternalId: string,
  ): PlatformUserRecord | undefined {
    const trimmed = userOrExternalId.trim();
    if (!trimmed) return undefined;
    const row = this.db.sql
      .prepare(
        `SELECT DISTINCT ua.platform_user_id AS id
         FROM group_members gm
         JOIN user_accounts ua ON ua.account_id = gm.account_id
         WHERE gm.conversation_key = ?
           AND (ua.platform_user_id = ? OR ua.external_user_id = ? OR ua.account_id = ?)
         LIMIT 1`,
      )
      .get(conversationKey, trimmed, trimmed, trimmed) as { id?: string } | undefined;
    if (row?.id) return this.get(row.id);
    // Fallback for legacy archived messages before group_members was populated.
    const msgRow = this.db.sql
      .prepare(
        `SELECT json_extract(data,'$.message.sender.platform') AS platform,
                json_extract(data,'$.message.sender.userId') AS externalUserId
         FROM messages
         WHERE conversation_key = ? AND json_extract(data,'$.self') = 0
           AND (json_extract(data,'$.userId') = ? OR json_extract(data,'$.message.sender.userId') = ?)
         LIMIT 1`,
      )
      .get(conversationKey, trimmed, trimmed) as
      { platform?: string; externalUserId?: string } | undefined;
    if (!msgRow?.platform || !msgRow.externalUserId) return undefined;
    const resolved = this.resolveAccountUserId(msgRow.platform, msgRow.externalUserId);
    return resolved ? this.get(resolved) : undefined;
  }

  hasMemberInConversation(conversationKey: string, userId: string): boolean {
    const row = this.db.sql
      .prepare(
        `SELECT 1 FROM group_members gm
         JOIN user_accounts ua ON ua.account_id = gm.account_id
         WHERE gm.conversation_key = ? AND ua.platform_user_id = ?
         LIMIT 1`,
      )
      .get(conversationKey, userId);
    if (row) return true;
    const accounts = this.db.sql
      .prepare(
        "SELECT platform, external_user_id AS externalUserId FROM user_accounts WHERE platform_user_id=?",
      )
      .all(userId) as { platform: string; externalUserId: string }[];
    for (const acc of accounts) {
      const hit = this.db.sql
        .prepare(
          `SELECT 1 FROM messages
           WHERE conversation_key = ? AND json_extract(data,'$.self') = 0
             AND json_extract(data,'$.message.sender.platform') = ?
             AND json_extract(data,'$.message.sender.userId') = ?
           LIMIT 1`,
        )
        .get(conversationKey, acc.platform, acc.externalUserId);
      if (hit) return true;
    }
    return false;
  }

  displayNameFor(userOrAccountId: string): string | null {
    const userId = this.resolveUserId(userOrAccountId);
    if (!userId) return null;
    const row = this.db.sql
      .prepare("SELECT display_name AS name FROM platform_users WHERE id=?")
      .get(userId) as { name?: string } | undefined;
    return row?.name ?? null;
  }

  roleFor(userId: string): Role {
    const resolved = this.resolveUserId(userId);
    if (!resolved) return "member";
    const row = this.db.sql.prepare("SELECT role FROM platform_users WHERE id=?").get(resolved) as
      { role?: Role } | undefined;
    return row?.role ?? "member";
  }

  /**
   * Ensures a connector account exists and sets its mapped Platform User's role.
   */
  setAccountRole(
    platform: string,
    externalUserId: string,
    role: Role,
    nickname?: string,
  ): PlatformUserRecord {
    return this.db.transaction(() => {
      const userId = this.ensureAccount(platform, externalUserId, nickname);
      const at = now();
      this.db.sql
        .prepare(`UPDATE platform_users SET role=?, revision=revision+1, updated_at=? WHERE id=?`)
        .run(role, at, userId);
      this.settings.audit("user.role_set", { userId, platform, externalUserId, role });
      return this.get(userId)!;
    });
  }

  changeAdmin(
    actorUserId: string,
    targetUserId: string,
    revision: number,
    action: "grant" | "revoke",
  ): "denied" | "conflict" | "applied" {
    const role: Role = action === "grant" ? "admin" : "member";
    const previousRole: Role = action === "grant" ? "member" : "admin";
    return this.db.transaction(() => {
      if (this.roleFor(actorUserId) !== "owner") return "denied";
      const target = this.get(targetUserId);
      if (!target || target.revision !== revision || target.role !== previousRole) {
        return "conflict";
      }
      const at = now();
      this.db.sql
        .prepare(`UPDATE platform_users SET role=?, revision=revision+1, updated_at=? WHERE id=?`)
        .run(role, at, targetUserId);
      if (this.roleFor(targetUserId) !== role) {
        throw new Error("Administrator role verification failed");
      }
      this.settings.audit("user.admin_changed", {
        actorUserId,
        targetUserId,
        previousRole,
        role,
      });
      return "applied";
    });
  }

  get(userId: string): PlatformUserRecord | undefined {
    const row = this.db.sql
      .prepare(
        `SELECT id, display_name AS displayName, role, notes, revision, created_at AS createdAt, updated_at AS updatedAt
         FROM platform_users WHERE id=?`,
      )
      .get(userId) as
      | {
          id: string;
          displayName: string;
          role: Role;
          notes: string;
          revision: number;
          createdAt: string;
          updatedAt: string;
        }
      | undefined;
    if (!row) return undefined;
    return this.hydrateUsers([row])[0];
  }

  list(): PlatformUserRecord[] {
    const rows = this.db.sql
      .prepare(
        `SELECT id, display_name AS displayName, role, notes, revision, created_at AS createdAt, updated_at AS updatedAt
         FROM platform_users ORDER BY updated_at DESC, display_name ASC LIMIT 300`,
      )
      .all() as {
      id: string;
      displayName: string;
      role: Role;
      notes: string;
      revision: number;
      createdAt: string;
      updatedAt: string;
    }[];
    return this.hydrateUsers(rows);
  }

  private hydrateUsers(
    rows: {
      id: string;
      displayName: string;
      role: Role;
      notes: string;
      revision: number;
      createdAt: string;
      updatedAt: string;
    }[],
  ): PlatformUserRecord[] {
    if (!rows.length) return [];
    const accountsByUser = new Map<string, PlatformUserAccount[]>();
    const accountRows = this.db.sql
      .prepare(
        `SELECT account_id AS accountId, platform_user_id AS platformUserId, platform,
                external_user_id AS externalUserId, nickname, last_seen_at AS lastSeenAt
         FROM user_accounts ORDER BY last_seen_at DESC`,
      )
      .all() as Omit<PlatformUserAccount, "groups">[];

    const groupsByAccount = new Map<
      string,
      { conversationKey: string; name: string; externalGroupId: string }[]
    >();
    const memberRows = this.db.sql
      .prepare(
        `SELECT gm.account_id AS accountId, g.conversation_key AS conversationKey,
                g.name, g.external_group_id AS externalGroupId
         FROM group_members gm
         JOIN platform_groups g ON g.conversation_key = gm.conversation_key
         WHERE g.kind = 'group'
         ORDER BY gm.last_seen_at DESC`,
      )
      .all() as {
      accountId: string;
      conversationKey: string;
      name: string;
      externalGroupId: string;
    }[];
    for (const m of memberRows) {
      const list = groupsByAccount.get(m.accountId) ?? [];
      list.push({
        conversationKey: m.conversationKey,
        name: m.name,
        externalGroupId: m.externalGroupId,
      });
      groupsByAccount.set(m.accountId, list);
    }

    for (const acc of accountRows) {
      const list = accountsByUser.get(acc.platformUserId) ?? [];
      list.push({ ...acc, groups: groupsByAccount.get(acc.accountId) ?? [] });
      accountsByUser.set(acc.platformUserId, list);
    }

    const latestPerItem = `v.revision = (SELECT MAX(lv.revision) FROM memory_versions lv WHERE lv.item_id = m.id)`;
    const memCounts = this.db.sql
      .prepare(
        `SELECT m.subject AS userId,
                SUM(CASE WHEN v.valid_to IS NULL THEN 1 ELSE 0 END) AS activeCount,
                SUM(CASE WHEN v.valid_to IS NOT NULL THEN 1 ELSE 0 END) AS retiredCount
         FROM memory_items m
         JOIN memory_versions v ON v.item_id = m.id AND ${latestPerItem}
         WHERE m.subject != 'group'
         GROUP BY m.subject`,
      )
      .all() as { userId: string; activeCount: number; retiredCount: number }[];
    const countMap = new Map(memCounts.map((c) => [c.userId, c]));

    return rows.map((row) => {
      const counts = countMap.get(row.id);
      return {
        ...row,
        accounts: accountsByUser.get(row.id) ?? [],
        activeMemoryCount: Number(counts?.activeCount ?? 0),
        retiredMemoryCount: Number(counts?.retiredCount ?? 0),
      };
    });
  }

  private hasDuplicateName(name: string, excludeUserId?: string): boolean {
    const trimmed = name.trim();
    if (!trimmed) return false;
    const row = excludeUserId
      ? this.db.sql
          .prepare(
            "SELECT 1 FROM platform_users WHERE lower(trim(display_name)) = lower(?) AND id != ? LIMIT 1",
          )
          .get(trimmed, excludeUserId)
      : this.db.sql
          .prepare(
            "SELECT 1 FROM platform_users WHERE lower(trim(display_name)) = lower(?) LIMIT 1",
          )
          .get(trimmed);
    return Boolean(row);
  }

  create(input: {
    displayName: string;
    role?: Role;
    notes?: string;
  }): PlatformUserRecord | "duplicate_name" {
    return this.db.transaction(() => {
      const name = input.displayName.trim();
      if (this.hasDuplicateName(name)) return "duplicate_name";
      const id = makeUserId();
      const at = now();
      const role = input.role ?? "member";
      const notes = input.notes?.trim() ?? "";
      this.db.sql
        .prepare(
          `INSERT INTO platform_users (id, display_name, role, notes, revision, created_at, updated_at)
           VALUES (?,?,?,?,1,?,?)`,
        )
        .run(id, name, role, notes, at, at);
      this.settings.audit("user.created", { id, displayName: name, role });
      return this.get(id)!;
    });
  }

  update(
    userId: string,
    revision: number,
    patch: {
      displayName?: string | undefined;
      role?: Role | undefined;
      notes?: string | undefined;
    },
  ): PlatformUserRecord | "missing" | "conflict" | "duplicate_name" {
    return this.db.transaction(() => {
      const current = this.get(userId);
      if (!current) return "missing";
      if (current.revision !== revision) return "conflict";
      const displayName =
        patch.displayName !== undefined ? patch.displayName.trim() : current.displayName;
      if (
        patch.displayName !== undefined &&
        displayName.toLowerCase() !== current.displayName.trim().toLowerCase() &&
        this.hasDuplicateName(displayName, userId)
      ) {
        return "duplicate_name";
      }
      const role = patch.role ?? current.role;
      const notes = patch.notes !== undefined ? patch.notes.trim() : current.notes;
      const at = now();
      this.db.sql
        .prepare(
          `UPDATE platform_users SET display_name=?, role=?, notes=?, revision=revision+1, updated_at=? WHERE id=?`,
        )
        .run(displayName, role, notes, at, userId);
      this.settings.audit("user.updated", { id: userId, displayName, role });
      return this.get(userId)!;
    });
  }

  /**
   * Binds or merges a connector account onto `targetUserId`, storing a full rollback snapshot in
   * `user_merge_history` so the merge (including any moved/consolidated memories) can be undone.
   */
  bindAccount(
    targetUserId: string,
    accountId: string,
  ): BindAccountResult | "missing_user" | "missing_account" {
    return this.db.transaction(() => {
      const target = this.get(targetUserId);
      if (!target) return "missing_user";
      const account = this.db.sql
        .prepare(
          `SELECT account_id AS accountId, platform_user_id AS platformUserId, platform,
                  external_user_id AS externalUserId, nickname
           FROM user_accounts WHERE account_id=?`,
        )
        .get(accountId) as
        | {
            accountId: string;
            platformUserId: string;
            platform: string;
            externalUserId: string;
            nickname: string;
          }
        | undefined;
      if (!account) return "missing_account";
      if (account.platformUserId === targetUserId) {
        return {
          mergeId: null,
          user: target,
          previousUserId: targetUserId,
          migratedMemoryCount: 0,
          needsConsolidation: false,
        };
      }
      const previousUserId = account.platformUserId;
      const sourceSnapshotRow = this.db.sql
        .prepare(
          `SELECT id, display_name AS displayName, role, notes, created_at AS createdAt, updated_at AS updatedAt
           FROM platform_users WHERE id=?`,
        )
        .get(previousUserId) as
        | {
            id: string;
            displayName: string;
            role: Role;
            notes: string;
            createdAt: string;
            updatedAt: string;
          }
        | undefined;
      const targetHadMemories = target.activeMemoryCount > 0;

      this.db.sql
        .prepare("UPDATE user_accounts SET platform_user_id=? WHERE account_id=?")
        .run(targetUserId, accountId);

      const remainingOnOld = Number(
        (
          this.db.sql
            .prepare("SELECT COUNT(*) AS cnt FROM user_accounts WHERE platform_user_id=?")
            .get(previousUserId) as { cnt?: number }
        )?.cnt ?? 0,
      );

      const movedMemories: { itemId: string; originalSubject: string; originalSlot: string }[] = [];
      let migratedMemoryCount = 0;
      if (remainingOnOld === 0 && previousUserId !== targetUserId) {
        const itemsToMove = this.db.sql
          .prepare(
            `SELECT id, conversation_key AS conversationKey, kind, slot
             FROM memory_items WHERE subject=?`,
          )
          .all(previousUserId) as {
          id: string;
          conversationKey: string;
          kind: string;
          slot: string;
        }[];

        const checkCollision = this.db.sql.prepare(
          `SELECT id FROM memory_items WHERE conversation_key=? AND subject=? AND kind=? AND slot=?`,
        );
        const moveItem = this.db.sql.prepare(
          `UPDATE memory_items SET subject=?, slot=? WHERE id=?`,
        );

        for (const item of itemsToMove) {
          let nextSlot = item.slot;
          let suffix = 1;
          while (checkCollision.get(item.conversationKey, targetUserId, item.kind, nextSlot)) {
            const tag = suffix === 1 ? " (合并)" : ` (合并${suffix})`;
            nextSlot = `${item.slot.slice(0, Math.max(1, 48 - tag.length))}${tag}`;
            suffix++;
          }
          moveItem.run(targetUserId, nextSlot, item.id);
          movedMemories.push({
            itemId: item.id,
            originalSubject: previousUserId,
            originalSlot: item.slot,
          });
          migratedMemoryCount++;
        }

        this.db.sql.prepare("DELETE FROM platform_users WHERE id=?").run(previousUserId);
      }

      const at = now();
      const mergeId = crypto.randomUUID();
      const sourceSnapshot = sourceSnapshotRow ?? {
        id: previousUserId,
        displayName: account.nickname || account.externalUserId,
        role: "member" as Role,
        notes: "",
        createdAt: at,
        updatedAt: at,
      };
      this.db.sql
        .prepare(
          `INSERT INTO user_merge_history
           (id, target_user_id, target_name, source_user_id, source_user_snapshot, moved_account_id, moved_account_label, moved_memories, consolidation_snapshot, created_at, undone_at)
           VALUES (?,?,?,?,?,?,?,?,NULL,?,NULL)`,
        )
        .run(
          mergeId,
          targetUserId,
          target.displayName,
          previousUserId,
          JSON.stringify(sourceSnapshot),
          accountId,
          `${account.platform}:${account.nickname || account.externalUserId}`,
          JSON.stringify(movedMemories),
          at,
        );

      this.db.sql
        .prepare("UPDATE platform_users SET revision=revision+1, updated_at=? WHERE id=?")
        .run(at, targetUserId);
      this.settings.audit("user.account_bound", {
        mergeId,
        targetUserId,
        previousUserId,
        accountId,
        migratedMemoryCount,
      });

      const updated = this.get(targetUserId)!;
      return {
        mergeId,
        user: updated,
        previousUserId,
        migratedMemoryCount,
        needsConsolidation: migratedMemoryCount > 0 && targetHadMemories,
      };
    });
  }

  recordConsolidationSnapshot(mergeId: string, snapshot: ConsolidationSnapshot): void {
    this.db.sql
      .prepare(
        "UPDATE user_merge_history SET consolidation_snapshot=? WHERE id=? AND undone_at IS NULL",
      )
      .run(JSON.stringify(snapshot), mergeId);
  }

  recentMerges(limit = 10): UserMergeRecord[] {
    const rows = this.db.sql
      .prepare(
        `SELECT id, target_user_id AS targetUserId, target_name AS targetName,
                source_user_id AS sourceUserId, source_user_snapshot AS sourceUserSnapshot,
                moved_account_id AS movedAccountId, moved_account_label AS movedAccountLabel,
                moved_memories AS movedMemories, consolidation_snapshot AS consolidationSnapshot,
                created_at AS createdAt
         FROM user_merge_history
         WHERE undone_at IS NULL
         ORDER BY created_at DESC LIMIT ?`,
      )
      .all(limit) as {
      id: string;
      targetUserId: string;
      targetName: string;
      sourceUserId: string;
      sourceUserSnapshot: string;
      movedAccountId: string;
      movedAccountLabel: string;
      movedMemories: string;
      consolidationSnapshot: string | null;
      createdAt: string;
    }[];
    return rows.map((row) => {
      let sourceName = row.sourceUserId;
      let migratedMemoryCount = 0;
      try {
        const snap = JSON.parse(row.sourceUserSnapshot) as { displayName?: string };
        if (snap.displayName) sourceName = snap.displayName;
      } catch {
        // ignore
      }
      try {
        const moved = JSON.parse(row.movedMemories) as unknown[];
        if (Array.isArray(moved)) migratedMemoryCount = moved.length;
      } catch {
        // ignore
      }
      return {
        id: row.id,
        targetUserId: row.targetUserId,
        targetName: row.targetName,
        sourceUserId: row.sourceUserId,
        sourceName,
        movedAccountId: row.movedAccountId,
        movedAccountLabel: row.movedAccountLabel,
        migratedMemoryCount,
        consolidated: Boolean(row.consolidationSnapshot),
        createdAt: row.createdAt,
      };
    });
  }

  undoMerge(mergeId: string): UndoMergeResult | "missing" | "already_undone" {
    return this.db.transaction(() => {
      const row = this.db.sql
        .prepare(
          `SELECT id, target_user_id AS targetUserId, source_user_id AS sourceUserId,
                  source_user_snapshot AS sourceUserSnapshot, moved_account_id AS movedAccountId,
                  moved_memories AS movedMemories, consolidation_snapshot AS consolidationSnapshot,
                  undone_at AS undoneAt
           FROM user_merge_history WHERE id=?`,
        )
        .get(mergeId) as
        | {
            id: string;
            targetUserId: string;
            sourceUserId: string;
            sourceUserSnapshot: string;
            movedAccountId: string;
            movedMemories: string;
            consolidationSnapshot: string | null;
            undoneAt: string | null;
          }
        | undefined;
      if (!row) return "missing";
      if (row.undoneAt) return "already_undone";

      // 1. Reverse any consolidation mutations applied right after the merge.
      if (row.consolidationSnapshot) {
        const snap = JSON.parse(row.consolidationSnapshot) as ConsolidationSnapshot;
        const delItem = this.db.sql.prepare("DELETE FROM memory_items WHERE id=?");
        for (const itemId of snap.createdItemIds ?? []) {
          delItem.run(itemId);
        }
        const delVer = this.db.sql.prepare(
          "DELETE FROM memory_versions WHERE item_id=? AND revision=?",
        );
        for (const v of snap.addedVersions ?? []) {
          delVer.run(v.itemId, v.revision);
        }
        const reopenVer = this.db.sql.prepare(
          "UPDATE memory_versions SET valid_to=NULL WHERE item_id=? AND revision=?",
        );
        for (const v of snap.closedVersions ?? []) {
          reopenVer.run(v.itemId, v.revision);
        }
      }

      // 2. Recreate source platform_user if it was removed during merge.
      const sourceSnap = JSON.parse(row.sourceUserSnapshot) as {
        id: string;
        displayName: string;
        role: Role;
        notes: string;
        createdAt: string;
        updatedAt: string;
      };
      const at = now();
      this.db.sql
        .prepare(
          `INSERT OR IGNORE INTO platform_users
           (id, display_name, role, notes, revision, created_at, updated_at)
           VALUES (?,?,?,?,1,?,?)`,
        )
        .run(
          row.sourceUserId,
          sourceSnap.displayName,
          sourceSnap.role ?? "member",
          sourceSnap.notes ?? "",
          sourceSnap.createdAt ?? at,
          at,
        );

      // 3. Move account back to source user.
      this.db.sql
        .prepare("UPDATE user_accounts SET platform_user_id=? WHERE account_id=?")
        .run(row.sourceUserId, row.movedAccountId);

      // 4. Move memories back to original subject & slot.
      const movedMemories = JSON.parse(row.movedMemories) as {
        itemId: string;
        originalSubject: string;
        originalSlot: string;
      }[];
      const restoreMem = this.db.sql.prepare(
        "UPDATE memory_items SET subject=?, slot=? WHERE id=?",
      );
      let restoredMemoryCount = 0;
      for (const m of movedMemories) {
        const res = restoreMem.run(m.originalSubject, m.originalSlot, m.itemId);
        if (Number(res.changes) > 0) restoredMemoryCount++;
      }

      this.db.sql
        .prepare("UPDATE platform_users SET revision=revision+1, updated_at=? WHERE id=?")
        .run(at, row.targetUserId);
      this.db.sql.prepare("UPDATE user_merge_history SET undone_at=? WHERE id=?").run(at, mergeId);
      this.settings.audit("user.merge_undone", {
        mergeId,
        targetUserId: row.targetUserId,
        sourceUserId: row.sourceUserId,
        movedAccountId: row.movedAccountId,
        restoredMemoryCount,
      });

      return {
        mergeId,
        restoredUser: this.get(row.sourceUserId)!,
        targetUser: this.get(row.targetUserId) ?? null,
        restoredMemoryCount,
      };
    });
  }

  unbindAccount(accountId: string): PlatformUserRecord | "missing" | "last_account" {
    return this.db.transaction(() => {
      const account = this.db.sql
        .prepare(
          `SELECT account_id AS accountId, platform_user_id AS platformUserId, platform,
                  external_user_id AS externalUserId, nickname
           FROM user_accounts WHERE account_id=?`,
        )
        .get(accountId) as
        | {
            accountId: string;
            platformUserId: string;
            platform: string;
            externalUserId: string;
            nickname: string;
          }
        | undefined;
      if (!account) return "missing";
      const count = Number(
        (
          this.db.sql
            .prepare("SELECT COUNT(*) AS cnt FROM user_accounts WHERE platform_user_id=?")
            .get(account.platformUserId) as { cnt?: number }
        )?.cnt ?? 0,
      );
      if (count <= 1) return "last_account";
      const at = now();
      const newUserId = makeUserId();
      this.db.sql
        .prepare(
          `INSERT INTO platform_users (id, display_name, role, notes, revision, created_at, updated_at)
           VALUES (?,?,'member','',1,?,?)`,
        )
        .run(newUserId, account.nickname || account.externalUserId, at, at);
      this.db.sql
        .prepare("UPDATE user_accounts SET platform_user_id=? WHERE account_id=?")
        .run(newUserId, accountId);
      this.db.sql
        .prepare("UPDATE platform_users SET revision=revision+1, updated_at=? WHERE id=?")
        .run(at, account.platformUserId);
      this.settings.audit("user.account_unbound", {
        previousUserId: account.platformUserId,
        newUserId,
        accountId,
      });
      return this.get(newUserId)!;
    });
  }

  remove(userId: string): boolean {
    return this.db.transaction(() => {
      const existing = this.get(userId);
      if (!existing) return false;
      const res = this.db.sql.prepare("DELETE FROM platform_users WHERE id=?").run(userId);
      if (res.changes > 0) this.settings.audit("user.deleted", { id: userId });
      return res.changes > 0;
    });
  }
}
