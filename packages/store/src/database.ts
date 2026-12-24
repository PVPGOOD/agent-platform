import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { initialSchema } from "./migrations/001-initial.js";
import { executionSchema } from "./migrations/002-execution-nodes.js";
import { memorySchema } from "./migrations/004-memory.js";
import { researchSchema } from "./migrations/005-research.js";
import { usersAndGroupsSchema } from "./migrations/006-users-and-groups.js";
import { llmUsageSchema } from "./migrations/007-llm-usage.js";
import { subagentSchema } from "./migrations/009-subagents.js";
import { knowledgeSchema } from "./migrations/008-knowledge.js";
import { authSchema } from "./migrations/010-auth.js";

export class StoreDatabase {
  readonly sql: DatabaseSync;
  constructor(path: string) {
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
    this.sql = new DatabaseSync(path);
    try {
      const versioned = this.sql
        .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='schema_version'")
        .get();
      if (versioned) {
        const version = this.sql
          .prepare("SELECT max(version) AS version FROM schema_version")
          .get()?.version;
        if (Number(version ?? 0) < 7)
          throw new Error("数据库版本过旧，请先使用 v0.13.0 完成升级并核对数据");
      }
      this.sql.exec("PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;");
      this.transaction(() => {
        for (const schema of [
          initialSchema,
          executionSchema,
          memorySchema,
          researchSchema,
          usersAndGroupsSchema,
          llmUsageSchema,
          knowledgeSchema,
          subagentSchema,
          authSchema,
        ])
          this.sql.exec(schema);
      });
    } catch (error) {
      this.sql.close();
      throw error;
    }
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
