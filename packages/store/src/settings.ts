import { identityKey, now, type Message, type Role } from "@agent-platform/protocol";
import type { StoreDatabase } from "./database.js";

type IdentityRow = {
  id: string;
  platform: string;
  userId: string;
  nickname: string;
  revision: number;
  role: Role;
  linkedTo: string | null;
};
type ObservedIdentity = IdentityRow & {
  groups?: { key: string; connectorId: string; id: string; name: string }[];
};
const identityFields = `o.id,o.platform,o.user_id AS userId,o.nickname,o.revision,o.linked_to AS linkedTo,
  coalesce(i.role,'member') AS role`;
const identityFrom = `FROM observed_identities o LEFT JOIN identities i ON i.id=coalesce(o.linked_to,o.id)`;
const identityQuery = `SELECT ${identityFields} ${identityFrom}`;
const identityRoot = "coalesce((SELECT linked_to FROM observed_identities WHERE id=$id),$id)";

export class SettingsRepository {
  constructor(private readonly db: StoreDatabase) {}
  role(message: Message): Role {
    return this.roleFor(identityKey(message.sender));
  }
  roleFor(actorId: string): Role {
    const row = this.db.sql
      .prepare(`SELECT role FROM identities WHERE id=${identityRoot}`)
      .get({ id: actorId });
    return row ? (row.role as Role) : "member";
  }
  identity(id: string): IdentityRow | undefined {
    return this.db.sql.prepare(`${identityQuery} WHERE o.id=?`).get(id) as IdentityRow | undefined;
  }
  changeAdmin(actorId: string, targetId: string, revision: number, action: "grant" | "revoke") {
    const role = action === "grant" ? "admin" : "member";
    const previousRole = action === "grant" ? "member" : "admin";
    return this.db.transaction(() => {
      if (this.roleFor(actorId) !== "owner") return "denied";
      const target = this.identity(targetId);
      if (!target || target.revision !== revision || target.role !== previousRole)
        return "conflict";
      this.setRole(target.platform, target.userId, role);
      if (this.roleFor(targetId) !== role)
        throw new Error("Administrator role verification failed");
      this.audit("identity.admin_changed", { actorId, targetId, previousRole, role });
      return "applied";
    });
  }
  setRole(platform: string, userId: string, role: Role): void {
    const id = identityKey({ platform, userId });
    this.db.sql
      .prepare(
        `INSERT INTO identities VALUES (${identityRoot},$role) ON CONFLICT(id) DO UPDATE SET role=excluded.role`,
      )
      .run({ id, role });
    this.db.sql
      .prepare(
        `UPDATE observed_identities SET revision=revision+1 WHERE id=${identityRoot} OR linked_to=${identityRoot}`,
      )
      .run({ id });
  }
  identities(): ObservedIdentity[] {
    const groups = new Map<string, NonNullable<ObservedIdentity["groups"]>>();
    const groupRows = this.db.sql
      .prepare(
        `WITH group_messages AS (
          SELECT json_array(json_extract(data,'$.message.sender.platform'),
                           json_extract(data,'$.message.sender.userId')) AS identityId,
                 conversation_key AS key, connector_id AS connectorId,
                 json_extract(data,'$.message.conversation.conversationId') AS id,
                 nullif(json_extract(data,'$.message.conversation.name'),'') AS name,
                 rowid AS position
          FROM messages
          WHERE json_extract(data,'$.self')=0 AND json_extract(data,'$.message.conversation.kind')='group'
         ), membership AS (
          SELECT identityId, key, max(position) AS lastSeen
          FROM group_messages GROUP BY identityId, key
         ), group_names AS (
          SELECT key, connectorId, id, coalesce(name,id) AS name,
                 row_number() OVER (PARTITION BY key ORDER BY (name IS NULL OR name=id), position DESC) AS rank
          FROM group_messages
         )
         SELECT m.identityId, g.key, g.connectorId, g.id, g.name
         FROM membership m JOIN group_names g ON g.key=m.key AND g.rank=1
         ORDER BY m.lastSeen DESC`,
      )
      .all() as {
      identityId: string;
      key: string;
      connectorId: string;
      id: string;
      name: string;
    }[];
    for (const { identityId, key, connectorId, id, name } of groupRows) {
      const group = { key, connectorId, id, name };
      const existing = groups.get(identityId);
      if (existing) existing.push(group);
      else groups.set(identityId, [group]);
    }
    const rows = this.db.sql
      .prepare(`${identityQuery} ORDER BY o.platform,o.nickname,o.user_id`)
      .all() as IdentityRow[];
    return rows.map((identity) => ({
      ...identity,
      groups: groups.get(identity.id) ?? [],
    }));
  }
  upsertIdentity(
    platform: string,
    userId: string,
    nickname: string | undefined,
    role: Role,
  ): ObservedIdentity {
    return this.db.transaction(() => {
      const id = identityKey({ platform, userId });
      const resolvedNickname = nickname?.trim() || userId;
      const lock = nickname?.trim() ? 1 : 0;
      this.db.sql
        .prepare(
          `INSERT INTO observed_identities (id,platform,user_id,nickname,nickname_locked,revision)
           VALUES (?,?,?,?,?,1)
           ON CONFLICT(id) DO UPDATE SET
             nickname=CASE WHEN ?=1 THEN excluded.nickname ELSE observed_identities.nickname END,
             nickname_locked=CASE WHEN ?=1 THEN 1 ELSE observed_identities.nickname_locked END`,
        )
        .run(id, platform, userId, resolvedNickname, lock, lock, lock);
      this.setRole(platform, userId, role);
      const saved = this.db.sql.prepare(`${identityQuery} WHERE o.id=?`).get(id) as IdentityRow;
      this.audit("identity.upserted", { id, platform, userId, nickname: saved.nickname, role });
      return saved;
    });
  }
  updateIdentity(
    id: string,
    revision: number,
    patch: {
      role?: Role | undefined;
      nickname?: string | undefined;
      linkedTo?: string | null | undefined;
    },
  ): ObservedIdentity | "missing" | "conflict" | "invalid_link" {
    return this.db.transaction(() => {
      const current = this.identity(id);
      if (!current) return "missing";
      if (current.revision !== revision) return "conflict";
      if (patch.linkedTo !== undefined) {
        if (patch.linkedTo === current.linkedTo) return current;
        if (patch.linkedTo !== null) {
          const target = this.db.sql
            .prepare(`${identityQuery} WHERE o.id=?`)
            .get(patch.linkedTo) as IdentityRow | undefined;
          if (
            !target ||
            target.id === id ||
            target.platform !== current.platform ||
            target.linkedTo ||
            this.db.sql.prepare("SELECT 1 FROM observed_identities WHERE linked_to=?").get(id)
          ) {
            return "invalid_link";
          }
        }
        this.db.sql.prepare("DELETE FROM identities WHERE id=?").run(id);
        this.db.sql
          .prepare("UPDATE observed_identities SET linked_to=?,revision=revision+1 WHERE id=?")
          .run(patch.linkedTo, id);
        this.audit("identity.link_updated", {
          id,
          previous: current.linkedTo,
          linkedTo: patch.linkedTo,
        });
        return this.db.sql.prepare(`${identityQuery} WHERE o.id=?`).get(id) as IdentityRow;
      }
      const nextNickname = patch.nickname !== undefined ? patch.nickname.trim() : current.nickname;
      if (patch.role !== undefined) this.setRole(current.platform, current.userId, patch.role);
      if (patch.nickname !== undefined) {
        this.db.sql
          .prepare(
            "UPDATE observed_identities SET nickname=?,nickname_locked=1,revision=revision+? WHERE id=?",
          )
          .run(nextNickname, patch.role === undefined ? 1 : 0, id);
      }
      const saved = this.db.sql.prepare(`${identityQuery} WHERE o.id=?`).get(id) as IdentityRow;
      this.audit("identity.updated", {
        id,
        previousRole: current.role,
        role: saved.role,
        previousNickname: current.nickname,
        nickname: nextNickname,
      });
      return saved;
    });
  }
  updateIdentityRole(
    id: string,
    revision: number,
    role: Role,
  ): ObservedIdentity | "missing" | "conflict" | "invalid_link" {
    return this.updateIdentity(id, revision, { role });
  }
  deleteIdentity(id: string): boolean {
    return this.db.transaction(() => {
      this.db.sql.prepare("DELETE FROM identities WHERE id=?").run(id);
      this.db.sql
        .prepare("UPDATE observed_identities SET revision=revision+1 WHERE linked_to=?")
        .run(id);
      const res = this.db.sql.prepare("DELETE FROM observed_identities WHERE id=?").run(id);
      if (res.changes > 0) this.audit("identity.deleted", { id });
      return res.changes > 0;
    });
  }
  get<T>(key: string): T | undefined {
    const row = this.db.sql.prepare("SELECT data FROM settings WHERE key=?").get(key);
    return row ? (JSON.parse(String(row.data)) as T) : undefined;
  }
  set(key: string, value: unknown): void {
    this.db.sql
      .prepare(
        "INSERT INTO settings VALUES (?,?) ON CONFLICT(key) DO UPDATE SET data=excluded.data",
      )
      .run(key, JSON.stringify(value));
  }
  delete(key: string): boolean {
    return this.db.sql.prepare("DELETE FROM settings WHERE key=?").run(key).changes > 0;
  }
  keys(prefix?: string): string[] {
    const rows = prefix
      ? this.db.sql
          .prepare("SELECT key FROM settings WHERE key LIKE ? ESCAPE '\\' ORDER BY key")
          .all(`${prefix.replace(/[\\%_]/g, "\\$&")}%`)
      : this.db.sql.prepare("SELECT key FROM settings ORDER BY key").all();
    return rows.map((row) => String(row.key));
  }
  audit(kind: string, data: unknown): void {
    this.db.sql
      .prepare("INSERT INTO audit_events(at,kind,data) VALUES (?,?,?)")
      .run(now(), kind, JSON.stringify(data));
  }
  auditEvents(): unknown[] {
    return this.db.sql
      .prepare("SELECT * FROM audit_events ORDER BY id DESC LIMIT 200")
      .all()
      .map((row) => ({ ...row, data: JSON.parse(String(row.data)) as unknown }));
  }
}
