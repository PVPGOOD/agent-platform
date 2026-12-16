import { identityKey, now, type Message, type Role } from "@agent-platform/protocol";
import type { StoreDatabase } from "./database.js";

type ObservedIdentity = {
  id: string;
  platform: string;
  userId: string;
  nickname: string;
  revision: number;
  role: Role;
};
const identityQuery = `SELECT o.id,o.platform,o.user_id AS userId,o.nickname,o.revision,
  coalesce(i.role,'member') AS role FROM observed_identities o LEFT JOIN identities i ON i.id=o.id`;

export class SettingsRepository {
  constructor(private readonly db: StoreDatabase) {}
  role(message: Message): Role {
    return this.roleFor(identityKey(message.sender));
  }
  roleFor(actorId: string): Role {
    const row = this.db.sql.prepare("SELECT role FROM identities WHERE id=?").get(actorId);
    return row ? (row.role as Role) : "member";
  }
  setRole(platform: string, userId: string, role: Role): void {
    this.db.sql
      .prepare(
        "INSERT INTO identities VALUES (?,?) ON CONFLICT(id) DO UPDATE SET role=excluded.role",
      )
      .run(identityKey({ platform, userId }), role);
  }
  identities(): ObservedIdentity[] {
    return this.db.sql
      .prepare(`${identityQuery} ORDER BY o.platform,o.nickname,o.user_id`)
      .all() as ObservedIdentity[];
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
             nickname_locked=CASE WHEN ?=1 THEN 1 ELSE observed_identities.nickname_locked END,
             revision=observed_identities.revision+1`,
        )
        .run(id, platform, userId, resolvedNickname, lock, lock, lock);
      this.setRole(platform, userId, role);
      const saved = this.db.sql
        .prepare(`${identityQuery} WHERE o.id=?`)
        .get(id) as ObservedIdentity;
      this.audit("identity.upserted", { id, platform, userId, nickname: saved.nickname, role });
      return saved;
    });
  }
  updateIdentity(
    id: string,
    revision: number,
    patch: { role?: Role | undefined; nickname?: string | undefined },
  ): ObservedIdentity | "missing" | "conflict" {
    return this.db.transaction(() => {
      const current = this.db.sql.prepare(`${identityQuery} WHERE o.id=?`).get(id) as
        ObservedIdentity | undefined;
      if (!current) return "missing";
      if (current.revision !== revision) return "conflict";
      const nextRole = patch.role ?? current.role;
      const nextNickname = patch.nickname !== undefined ? patch.nickname.trim() : current.nickname;
      if (patch.role !== undefined) this.setRole(current.platform, current.userId, nextRole);
      if (patch.nickname !== undefined) {
        this.db.sql
          .prepare(
            "UPDATE observed_identities SET nickname=?,nickname_locked=1,revision=revision+1 WHERE id=?",
          )
          .run(nextNickname, id);
      } else {
        this.db.sql
          .prepare("UPDATE observed_identities SET revision=revision+1 WHERE id=?")
          .run(id);
      }
      this.audit("identity.updated", {
        id,
        previousRole: current.role,
        role: nextRole,
        previousNickname: current.nickname,
        nickname: nextNickname,
      });
      return { ...current, role: nextRole, nickname: nextNickname, revision: revision + 1 };
    });
  }
  updateIdentityRole(
    id: string,
    revision: number,
    role: Role,
  ): ObservedIdentity | "missing" | "conflict" {
    return this.updateIdentity(id, revision, { role });
  }
  deleteIdentity(id: string): boolean {
    return this.db.transaction(() => {
      this.db.sql.prepare("DELETE FROM identities WHERE id=?").run(id);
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
