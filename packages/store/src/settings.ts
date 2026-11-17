import { identityKey, now, type Message, type Role } from "@agent-platform/protocol";
import type { StoreDatabase } from "./database.js";

export class SettingsRepository {
  constructor(private readonly db: StoreDatabase) {}
  role(message: Message): Role {
    const row = this.db.sql
      .prepare("SELECT role FROM identities WHERE id=?")
      .get(identityKey(message.sender));
    return row ? (row.role as Role) : "member";
  }
  setRole(platform: string, userId: string, role: Role): void {
    this.db.sql
      .prepare(
        "INSERT INTO identities VALUES (?,?) ON CONFLICT(id) DO UPDATE SET role=excluded.role",
      )
      .run(identityKey({ platform, userId }), role);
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
