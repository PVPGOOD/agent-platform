import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { initialSchema } from "./migrations/001-initial.js";
import { executionSchema } from "./migrations/002-execution-nodes.js";
import { identitySchema } from "./migrations/003-observed-identities.js";
import { memorySchema } from "./migrations/004-memory.js";
import { researchSchema } from "./migrations/005-research.js";
import { usersAndGroupsSchema } from "./migrations/006-users-and-groups.js";
import { llmUsageSchema } from "./migrations/007-llm-usage.js";
import { subagentSchema } from "./migrations/009-subagents.js";
import { knowledgeSchema } from "./migrations/008-knowledge.js";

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
    this.transaction(() => {
      const cols = this.sql.prepare("PRAGMA table_info(memory_items)").all() as {
        name: string;
      }[];
      if (!cols.some((c) => c.name === "horizon")) {
        this.sql.exec("ALTER TABLE memory_items ADD COLUMN horizon TEXT NOT NULL DEFAULT 'long'");
      }
      if (!cols.some((c) => c.name === "activation")) {
        this.sql.exec(
          "ALTER TABLE memory_items ADD COLUMN activation TEXT NOT NULL DEFAULT 'global'",
        );
      }
      if (!cols.some((c) => c.name === "scope_mode")) {
        this.sql.exec(
          "ALTER TABLE memory_items ADD COLUMN scope_mode TEXT NOT NULL DEFAULT 'global'",
        );
      }
      if (!cols.some((c) => c.name === "tags")) {
        this.sql.exec("ALTER TABLE memory_items ADD COLUMN tags TEXT NOT NULL DEFAULT '[]'");
      }
      if (!cols.some((c) => c.name === "meta_version")) {
        this.sql.exec(
          "ALTER TABLE memory_items ADD COLUMN meta_version INTEGER NOT NULL DEFAULT 0",
        );
      }
    });
    this.transaction(() => this.sql.exec(researchSchema));
    this.transaction(() => this.sql.exec(usersAndGroupsSchema));
    this.transaction(() => {
      const cols = this.sql.prepare("PRAGMA table_info(platform_groups)").all() as {
        name: string;
      }[];
      if (!cols.some((c) => c.name === "update_notices")) {
        this.sql.exec(
          "ALTER TABLE platform_groups ADD COLUMN update_notices INTEGER NOT NULL DEFAULT 0",
        );
      }
    });
    this.transaction(() => this.sql.exec(llmUsageSchema));
    this.transaction(() => this.sql.exec(knowledgeSchema));
    this.transaction(() => this.sql.exec(subagentSchema));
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
