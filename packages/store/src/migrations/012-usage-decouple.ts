import type { SchemaMigration } from "../migrate/types.js";

export const migration012UsageDecouple: SchemaMigration = {
  version: 12,
  name: "012_usage_decouple",
  checksumInput:
    "ALTER TABLE llm_usage_events ADD COLUMN agent_execution_id TEXT; has_thinking INTEGER NOT NULL DEFAULT 0; ttft_includes_thinking INTEGER NOT NULL DEFAULT 1;",
  up(ctx) {
    ctx.addColumnIfMissing("llm_usage_events", "agent_execution_id", "TEXT");
    ctx.addColumnIfMissing("llm_usage_events", "has_thinking", "INTEGER NOT NULL DEFAULT 0");
    ctx.addColumnIfMissing(
      "llm_usage_events",
      "ttft_includes_thinking",
      "INTEGER NOT NULL DEFAULT 1",
    );
  },
  verify(sql) {
    const cols = new Set(
      (sql.prepare("PRAGMA table_info(llm_usage_events)").all() as Array<{ name: string }>).map(
        (c) => c.name,
      ),
    );
    for (const col of ["agent_execution_id", "has_thinking", "ttft_includes_thinking"]) {
      if (!cols.has(col)) {
        throw new Error(
          `Migration 012 verification failed: missing column llm_usage_events.${col}`,
        );
      }
    }
  },
};
