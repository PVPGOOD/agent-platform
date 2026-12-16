import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { initialSchema } from "./migrations/001-initial.js";
import { executionSchema } from "./migrations/002-execution-nodes.js";
import { identitySchema } from "./migrations/003-observed-identities.js";
import { memorySchema } from "./migrations/004-memory.js";
import { researchSchema } from "./migrations/005-research.js";

export class StoreDatabase {
  readonly sql: DatabaseSync;
  constructor(path: string) {
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
    this.sql = new DatabaseSync(path);
    this.sql.exec("PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;");
    this.transaction(() => this.sql.exec(initialSchema));
    this.transaction(() => this.sql.exec(executionSchema));
    this.transaction(() => this.sql.exec(identitySchema));
    this.transaction(() => {
      const cols = this.sql.prepare("PRAGMA table_info(observed_identities)").all() as {
        name: string;
      }[];
      if (!cols.some((c) => c.name === "nickname_locked")) {
        this.sql.exec(
          "ALTER TABLE observed_identities ADD COLUMN nickname_locked INTEGER NOT NULL DEFAULT 0",
        );
      }
      if (!cols.some((c) => c.name === "linked_to")) {
        this.sql.exec(
          "ALTER TABLE observed_identities ADD COLUMN linked_to TEXT REFERENCES observed_identities(id) ON DELETE SET NULL",
        );
      }
    });
    this.transaction(() => this.sql.exec(memorySchema));
    this.transaction(() => this.sql.exec(researchSchema));
  }
  transaction<T>(operation: () => T): T {
    this.sql.exec("BEGIN IMMEDIATE");
    try {
      const result = operation();
      this.sql.exec("COMMIT");
      return result;
    } catch (error) {
      this.sql.exec("ROLLBACK");
      throw error;
    }
  }
  close(): void {
    try {
      this.sql.exec("PRAGMA wal_checkpoint(TRUNCATE);");
    } catch {
      // Best-effort checkpoint on shutdown.
    }
    this.sql.close();
  }
}
