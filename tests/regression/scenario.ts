import { type UserRef } from "@agent-platform/protocol";
import type { DeliveryRecord, RunRecord } from "@agent-platform/store";

export const regressionSuites = [
  "basic",
  "domains",
  "github",
  "persona",
  "skills",
  "group",
  "tools",
  "research",
  "leakage",
  "memory",
  "agentic-bench",
] as const;
export type RegressionSuite = (typeof regressionSuites)[number];

export interface ResearchPage {
  url: string;
  content: string;
  start: number;
  end: number;
}

export interface AnswerEvidence {
  outputFormat?: "markdown" | "plain_im";
  researchPages?: readonly ResearchPage[];
  visibleTools: readonly string[];
  /** All completed tool outputs recorded during this turn (unwrapped from local archives). */
  toolResults: readonly unknown[];
  toolCalls?: readonly { name: string; state: string; modelTurnId: string | null }[];
  skillReads?: readonly string[];
}

export interface SeedHistoryTurn {
  role: "user" | "assistant";
  text: string;
  offsetMs?: number;
  userId?: string;
  nickname?: string;
  platformRole?: UserRef["platformRole"];
}

export interface SeedMemoryEntry {
  subject: string;
  kind: "profile" | "preference" | "summary" | "background" | "consensus" | "decision";
  slot: string;
  content: string;
  horizon?: "short" | "medium" | "long";
  activation?: "global" | "contextual";
  scopeMode?: "global" | "conversation";
  tags?: string[];
  offsetMs?: number;
  revision?: number;
}

export interface MemorySnapshotEntry {
  id: string;
  subject: string;
  subjectName: string | null;
  kind: string;
  slot: string;
  content: string;
  revision: number;
  status: string;
  source: string;
  validFrom: string;
  validTo: string | null;
  horizon: "short" | "medium" | "long";
  activation: "global" | "contextual";
  tags: string[];
  evidenceIds: string[];
}

export interface MemoryCheckContext {
  memories: readonly MemorySnapshotEntry[];
  messages: readonly { id: string; nickname?: string }[];
  scoredMemory: readonly {
    id: string;
    scope: string;
    tier: string;
    kind: string;
    slot: string;
    content: string;
    weight: number;
    heat: string;
    elapsedMinutes: number;
  }[];
  organizeCount: number;
  organizeFailedCount: number;
}

export interface MidRunScriptMessage {
  delayMs: number;
  userId: string;
  nickname: string;
  text: string;
  mentionBot: boolean;
}

export interface TurnDetailedCheckContext {
  loadedSkillPaths: readonly string[];
  answer: string;
  outputFormat?: "markdown" | "plain_im" | undefined;
  tools: readonly { name: string; state: string }[];
  run: RunRecord;
  deliveries: readonly DeliveryRecord[];
  allRuns: readonly RunRecord[];
  midRunMessageIds: readonly string[];
}

export interface ScriptTurn {
  userId: string;
  nickname: string;
  text: string;
  mentionBot: boolean;
  /** Reply to the previous answered turn without requiring an @ mention. */
  quotePreviousReply?: true;
  /** Unmentioned answer to an active numbered question. */
  selection?: true;
  mentionUserId?: string;
  platformRole?: UserRef["platformRole"];
  /** Optional: trigger a real mid-conversation LLM Compact right before sending this turn. */
  compactBefore?: { keepRecent?: number };
  /** Historical sender timestamp relative to the scenario start, for ambient messages. */
  sentAtOffsetMs?: number;
  /** Wall-clock pause before publishing the turn, for short timing-sensitive interactions. */
  pauseBeforeMs?: number;
  /** Optional: wait for background memory organization to settle after this turn. */
  waitForMemory?: boolean;
  /** Optional: fire concurrent messages while THIS turn's run is actively in flight. */
  midRunMessages?: readonly MidRunScriptMessage[];
  checkTurn?(answer: string, tools: readonly { name: string; state: string }[]): string[];
  checkTurnDetailed?(ctx: TurnDetailedCheckContext): string[];
}

export interface PreConversationTurn {
  kind: "group" | "private";
  userId: string;
  nickname: string;
  text: string;
  silent?: true;
  sentAtOffsetMs?: number;
}

export interface Scenario {
  id: string;
  version: number;
  suite: RegressionSuite;
  agentId: string;
  /** Optional prior isolated conversations (group or private DM) executed before the main conversation. */
  preConversations?: readonly PreConversationTurn[];
  /** Optional: seed platform user roles (e.g. admin) in the isolated regression DB. */
  seedRoles?: readonly { userId: string; nickname?: string; role: "member" | "admin" | "owner" }[];
  seedHistory?: readonly SeedHistoryTurn[];
  /** Simulate a conversation opened under an earlier prompt contract. */
  previousContract?: boolean;
  /** Optional pre-seeded memory entries (with custom validFrom offsets) to test time-weight decay & recall. */
  seedMemories?: readonly SeedMemoryEntry[];
  /** Optional multi-turn live conversation script (supports interleaved multi-speaker chatter). */
  turns?: readonly ScriptTurn[];
  prompt: string;
  basic?: true;
  requireGuard?: true;
  /** Require a real (non-mock) model bound to system.memory. */
  requireMemoryModel?: true;
  /** Declarative persona invariant check (anti-bypass, no AI clichés, no banned kaomoji). */
  checkPersona?: true;
  /** Optional post-run verification of persisted memories and decay scoring. */
  checkMemory?(ctx: MemoryCheckContext): string[];
  checkAnswer(answer: string, evidence: AnswerEvidence): string[];
}

/** Concise helper for adding new regression scenarios with production-aligned defaults. */
export function defineScenario(
  spec: Omit<Scenario, "version" | "agentId"> & Partial<Pick<Scenario, "version" | "agentId">>,
): Scenario {
  return {
    version: 1,
    agentId: "chat.main",
    ...spec,
  };
}
