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
  updateIdentityRole(
    id: string,
    revision: number,
    role: Role,
  ): ObservedIdentity | "missing" | "conflict" {
    return this.db.transaction(() => {
      const current = this.db.sql.prepare(`${identityQuery} WHERE o.id=?`).get(id) as
        ObservedIdentity | undefined;
      if (!current) return "missing";
      if (current.revision !== revision) return "conflict";
      this.setRole(current.platform, current.userId, role);
      this.db.sql.prepare("UPDATE observed_identities SET revision=revision+1 WHERE id=?").run(id);
      this.audit("identity.role.updated", { id, previousRole: current.role, role });
      return { ...current, role, revision: revision + 1 };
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
