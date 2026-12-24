import type { StoreDatabase } from "./database.js";

export interface AuthOwnerSummary {
  id: string;
  name: string;
  email: string;
  image: string | null;
  createdAt: number;
}

export class AuthRepository {
  constructor(private readonly db: StoreDatabase) {}

  rawDatabase() {
    return this.db.sql;
  }

  userCount(): number {
    const row = this.db.sql.prepare('SELECT COUNT(*) AS count FROM "user"').get() as
      | { count: number }
      | undefined;
    return Number(row?.count ?? 0);
  }

  owner(): AuthOwnerSummary | undefined {
    const row = this.db.sql
      .prepare('SELECT id, name, email, image, createdAt FROM "user" ORDER BY createdAt ASC LIMIT 1')
      .get() as
      | { id: string; name: string; email: string; image: string | null; createdAt: number }
      | undefined;
    return row ?? undefined;
  }

  hasOwner(): boolean {
    return this.userCount() > 0;
  }
}
