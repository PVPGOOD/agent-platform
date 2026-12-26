import { initialSchema } from "../migrations/001-initial.js";
import { executionSchema } from "../migrations/002-execution-nodes.js";
import { memorySchema } from "../migrations/004-memory.js";
import { researchSchema } from "../migrations/005-research.js";
import { usersAndGroupsSchema } from "../migrations/006-users-and-groups.js";
import { llmUsageSchema } from "../migrations/007-llm-usage.js";
import { knowledgeSchema } from "../migrations/008-knowledge.js";
import { subagentSchema } from "../migrations/009-subagents.js";
import { authSchema } from "../migrations/010-auth.js";

/** Minimum legacy schema_version supported for automatic baseline adoption. */
export const LEGACY_MIN_SUPPORTED_VERSION = 7;

/** Frozen legacy baseline version covering historical migrations 001..010. */
export const BASELINE_SCHEMA_VERSION = 10;

export interface BaselineEntry {
  readonly version: number;
  readonly name: string;
  readonly sql: string;
}

/**
 * Frozen historical schema scripts (001..010).
 * Do NOT edit these definitions after release; add new versioned SchemaMigration files instead.
 * Note:
 * - v3 exists in older production databases as a historical marker with no separate file.
 * - v5 (005-research.ts) historically omitted `INSERT INTO schema_version VALUES (5)`.
 */
export const BASELINE_ENTRIES: readonly BaselineEntry[] = [
  { version: 1, name: "001_initial", sql: initialSchema },
  { version: 2, name: "002_execution_nodes", sql: executionSchema },
  { version: 3, name: "003_legacy_marker", sql: "" },
  { version: 4, name: "004_memory", sql: memorySchema },
  { version: 5, name: "005_research", sql: researchSchema },
  { version: 6, name: "006_users_and_groups", sql: usersAndGroupsSchema },
  { version: 7, name: "007_llm_usage", sql: llmUsageSchema },
  { version: 8, name: "008_knowledge", sql: knowledgeSchema },
  { version: 9, name: "009_subagents", sql: subagentSchema },
  { version: 10, name: "010_auth", sql: authSchema },
];

export const BASELINE_SQL_SCRIPTS: readonly string[] = [
  initialSchema,
  executionSchema,
  memorySchema,
  researchSchema,
  usersAndGroupsSchema,
  llmUsageSchema,
  knowledgeSchema,
  subagentSchema,
  authSchema,
];
