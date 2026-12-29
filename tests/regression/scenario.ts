import { type UserRef } from "@agent-platform/protocol";
import type { DeliveryRecord, RunRecord } from "@agent-platform/store";

export const capabilities = [
  "web-search",
  "package-registry",
  "info-digest",
  "wiki-lookup",
  "sandbox",
] as const;
export type Capability = (typeof capabilities)[number];

export const regressionSuites = [
  "basic",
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
export type SamplingTier = "casual" | "lookup" | "deep";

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
  toolResults: readonly unknown[];
  toolCalls?: readonly { name: string; state: string; modelTurnId: string | null }[];
  skillReads?: readonly string[];
  samplingTier?: SamplingTier | null;
  discoverySources?: readonly string[];
  digResults?: readonly (readonly unknown[])[];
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

export interface ToolPolicy {
  /** Max total tool/dispatch calls. */
  maxCalls?: number;
  /** At least one successful tool must match one of these exact names or prefixes (ending with "_"). */
  mustMatchAny?: readonly string[];
  /** Forbid calling any tool starting with these prefixes. */
  forbidPrefixes?: readonly string[];
  /** Cap total calls per tool prefix (e.g. { github_: 1 }). */
  maxByPrefix?: Readonly<Record<string, number>>;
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
  /** Optional prior isolated conversations (group or private DM) executed before the main conversation to test cross-conversation / DM-to-group leakage isolation. */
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
  mustUse: readonly string[];
  capability?: Capability;
  research?: {
    discoveryTool: string;
    discoverySources(result: unknown): string[];
    minimumSources: number;
    detailTools?: readonly string[];
    digTools: readonly string[];
    hasDigEvidence(result: unknown): boolean;
  };
  basic?: true;
  requireGuard?: true;
  /** Require a real (non-mock) model bound to system.memory. */
  requireMemoryModel?: true;
  forbidOtherTools: boolean | "except-context-reads";
  /** Declarative persona invariant check (anti-bypass, no AI clichés, no banned kaomoji). */
  checkPersona?: true;
  /** Declarative upper bound on total tool/dispatch calls for efficiency regression. */
  maxToolCalls?: number;
  /** Declarative tool-usage policy (prefer over manual toolCalls.filter boilerplate). */
  toolPolicy?: ToolPolicy;
  /** Declarative expected LLM semantic sampling tier (checked against run trace when present). */
  expectedSamplingTier?: SamplingTier;
  /** Optional post-run verification of persisted memories and decay scoring. */
  checkMemory?(ctx: MemoryCheckContext): string[];
  checkAnswer(answer: string, evidence: AnswerEvidence): string[];
}

/** Concise helper for adding new regression scenarios with sensible defaults. */
export function defineScenario(
  spec: Omit<Scenario, "version" | "agentId" | "mustUse" | "forbidOtherTools"> &
    Partial<Pick<Scenario, "version" | "agentId" | "mustUse" | "forbidOtherTools">>,
): Scenario {
  return {
    version: 1,
    agentId: "chat.main",
    mustUse: [],
    forbidOtherTools: false,
    ...spec,
  };
}

export function isContextRead(name: string): boolean {
  return name === "memory_recall" || name === "skills_read";
}
