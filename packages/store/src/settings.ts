import { identityKey, now, type Message, type Role } from "@agent-platform/protocol";
import type { StoreDatabase } from "./database.js";

export class SettingsRepository {
  constructor(private readonly db: StoreDatabase) {}

  role(message: Message): Role {
    const accountId = identityKey(message.sender);
    const viaAccount = this.db.sql
      .prepare(
        `SELECT pu.role FROM user_accounts ua
         JOIN platform_users pu ON pu.id = ua.platform_user_id
         WHERE ua.account_id = ?`,
      )
      .get(accountId) as { role?: Role } | undefined;
    return viaAccount?.role ?? "member";
  }

  roleFor(userId: string): Role {
    const direct = this.db.sql.prepare("SELECT role FROM platform_users WHERE id=?").get(userId) as
      { role?: Role } | undefined;
    if (direct?.role) return direct.role;
    const viaAccount = this.db.sql
      .prepare(
        `SELECT pu.role FROM user_accounts ua
         JOIN platform_users pu ON pu.id = ua.platform_user_id
         WHERE ua.account_id = ?`,
      )
      .get(userId) as { role?: Role } | undefined;
    return viaAccount?.role ?? "member";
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
