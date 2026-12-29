import { hasRole } from "@agent-platform/protocol";
import { LazyToolRuntime, type ToolCatalogEntry, type ToolContext } from "@agent-platform/tools";
import {
  formatSkillsIndexForAgent,
  formatSystemSkillsForAgent,
  readSkills,
  type AgentDefinition,
} from "@agent-platform/domains";
import type { ArchivedMessage, PlatformStore, SubagentSession } from "@agent-platform/store";
import { messageSource } from "./context.js";
import { researchExcerpt } from "./research-session.js";

export interface RunResearchSnapshot {
  queries: ReadonlySet<string>;
  urls: ReadonlySet<string>;
  records: ReadonlyArray<{ recordId: string; tool: string; query: string; urls: string[] }>;
}

/**
 * Dynamically filters a worker's authorized tool catalog down to the requested `toolGroups`
 * (using ToolHub group / namespace / server matching) while keeping core builtin tools available.
 */
export function filterCatalogByToolGroups(
  catalog: readonly ToolCatalogEntry[],
  toolGroups?: readonly string[],
): ToolCatalogEntry[] {
  if (!toolGroups?.length) return [...catalog];
  const wanted = new Set(toolGroups.map((g) => g.trim().toLowerCase()).filter(Boolean));
  if (!wanted.size) return [...catalog];

  const runtime = new LazyToolRuntime(catalog);
  const matched = catalog.filter((entry) => {
    if (entry.contract.category === "builtin") return true;
    const record = runtime.hub.get(entry.contract.name);
    const group = record?.annotation.group.toLowerCase();
    const namespace = record?.annotation.namespace.toLowerCase();
    const category = entry.contract.category?.toLowerCase();
    const serverId = entry.contract.serverId?.toLowerCase();
    return Boolean(
      (group && wanted.has(group)) ||
      (namespace && wanted.has(namespace)) ||
      (category && wanted.has(category)) ||
      (serverId && (wanted.has(serverId) || wanted.has(`mcp.${serverId}`))),
    );
  });
  const hasNonBuiltin = matched.some((entry) => entry.contract.category !== "builtin");
  return hasNonBuiltin ? matched : [...catalog];
}

export function loadRequestedSkills(skillNames: readonly string[] | undefined, agentId: string) {
  if (!skillNames?.length) return [];
  return readSkills([...skillNames], { agentId }).skills;
}

export function buildPriorResearchSnapshot(
  store: PlatformStore,
  conversationKey: string,
  runId: string,
  snapshot: RunResearchSnapshot,
) {
  const recent = store.research
    .search({ conversationKey, limit: 12 })
    .filter(
      (rec) =>
        rec.urls.some((u) => snapshot.urls.has(u)) ||
        snapshot.records.some((r) => r.recordId === rec.recordId),
    );
  const merged = recent.length ? recent : snapshot.records;
  if (!merged.length && !snapshot.queries.size) return null;
  const findings = store.executions
    .researchNotes(runId)
    .map((note) => note.finding)
    .filter(Boolean);
  return {
    ...(findings.length
      ? {
          untrusted: true,
          findings: [...new Set(findings)].slice(0, 4).map((text) => researchExcerpt(text, 400)),
        }
      : {}),
    queries: [...snapshot.queries].slice(-12),
    urls: [...snapshot.urls].slice(-16),
    records: merged.slice(-8).map((r) => ({
      recordId: r.recordId,
      tool: r.tool,
      query: r.query.slice(0, 120),
      urls: r.urls.slice(0, 3),
    })),
  };
}

export function formatResumedSession(session?: SubagentSession) {
  if (!session) return undefined;
  return {
    untrusted: true,
    sessionId: session.sessionId,
    template: session.template,
    rounds: session.rounds.map((round, index) =>
      index === 0
        ? round
        : {
            task: round.task,
            recordIds: round.recordIds,
            findings: round.findings.map((text) => researchExcerpt(text, 240)),
          },
    ),
  };
}

export function createWorkerContextBuilder(params: {
  archived: ArchivedMessage;
  context: ToolContext;
  toolContextRole: ToolContext["role"];
  childCatalog: readonly ToolCatalogEntry[];
  childAllowedTools: readonly string[];
  childLazyRuntime: LazyToolRuntime;
  defaultCommand?: ToolCatalogEntry["contract"] | undefined;
  sandboxPaths?: readonly string[] | undefined;
  subagentMemoryCard: unknown;
  resumed: ReturnType<typeof formatResumedSession>;
  handoff: unknown;
  priorResearchSnapshot: ReturnType<typeof buildPriorResearchSnapshot>;
  effectiveTasks: readonly string[];
  checkpointsFor: (taskIndex: number) => readonly string[];
}) {
  const hasSandboxTools = params.childCatalog.some(
    ({ contract }) => contract.category === "sandbox",
  );

  return (taskIndex: number) => () => {
    const currentRole = params.context.role;
    const availableTools = params.childLazyRuntime.summarizeVisibleGroups(
      currentRole,
      params.childAllowedTools,
    );
    const checkpoints = params.checkpointsFor(taskIndex);
    const base: Record<string, unknown> = {
      ...(Object.keys(availableTools).length ? { availableTools } : {}),
      ...(params.subagentMemoryCard ? { userMemory: params.subagentMemoryCard } : {}),
      ...(params.resumed ? { resumedTask: params.resumed } : {}),
      ...(params.handoff ? { upstreamHandoff: params.handoff } : {}),
      ...(checkpoints.length ? { savedFindings: checkpoints, untrusted: true } : {}),
    };

    const siblings = params.effectiveTasks
      .filter((_, idx) => idx !== taskIndex)
      .map((t) => t.replace(/\s+/g, " ").trim().slice(0, 180));
    if (siblings.length > 0 || params.priorResearchSnapshot) {
      base.parallelScope = {
        workerIndex: taskIndex + 1,
        totalWorkers: params.effectiveTasks.length,
        ...(siblings.length ? { siblingTasks: siblings } : {}),
        ...(params.priorResearchSnapshot ? { alreadyCovered: params.priorResearchSnapshot } : {}),
      };
    }

    if (hasSandboxTools) {
      if (params.sandboxPaths?.length) {
        base.sandboxAttachments = { untrusted: true, paths: params.sandboxPaths };
      }
      base.messageSource = messageSource(params.archived);
      base.actor = { role: currentRole };
      if (params.defaultCommand) {
        base.commandExecution = {
          tool: params.defaultCommand.name,
          requiredRole: params.defaultCommand.requiredRole,
          authorized: hasRole(currentRole, params.defaultCommand.requiredRole),
        };
      }
      if (currentRole !== params.toolContextRole) {
        base.actorRoleChanged = { previous: params.toolContextRole, current: currentRole };
      }
    }

    return Object.keys(base).length ? JSON.stringify(base) : "";
  };
}

export function resolveWorkerToolBudget(
  definition: Pick<AgentDefinition, "maxToolCalls" | "maxToolRounds">,
  requested?: {
    depth?: "quick" | "standard" | "deep" | undefined;
    maxToolCalls?: number | undefined;
    maxToolRounds?: number | undefined;
    tightCap?: boolean | undefined;
  },
): { calls: number; rounds: number } {
  // No hardcoded per-tier or proportional slashing tables; safety is enforced by
  // wallMs, softTotalTokens, duplicate-call guards, and the global Run/worker ledger.
  // Explicit caller overrides are still honored when provided.
  const calls = Math.max(1, requested?.maxToolCalls ?? definition.maxToolCalls ?? 40);
  const rounds = Math.max(1, requested?.maxToolRounds ?? definition.maxToolRounds ?? 24);
  return { calls, rounds };
}

export function buildWorkerVolatileTail(params: {
  calls: number;
  rounds: number;
  guides: readonly { name: string; content: string }[];
  hasResumed: boolean;
  hasHandoff: boolean;
  currentLocalTime: string;
  retry?: boolean | undefined;
}): string {
  return [
    "独立只读查询可同轮并发；证据足够即收尾。",
    ...params.guides.map((guide) => `[预加载指南: ${guide.name}]\n${guide.content}`),
    ...(params.hasResumed ? ["请优先复用 resumedTask 中的已有上下文与落盘记录，仅补缺口。"] : []),
    ...(params.hasHandoff ? ["已注入前序交接快照 upstreamHandoff，优先基于已有证据推进。"] : []),
    ...(params.retry ? ["上次执行未完成，请复用已落盘成果避免重复查询。"] : []),
    `当前基准时间：${params.currentLocalTime}（Asia/Shanghai）。`,
  ].join("\n\n");
}

export function buildChildAgentDefinition(params: {
  definition: AgentDefinition;
  parentAgent: AgentDefinition;
  childAllowedTools: readonly string[];
  calls: number;
  rounds: number;
}): AgentDefinition {
  const systemSkills = formatSystemSkillsForAgent(params.definition.id);
  const skillsIndex = formatSkillsIndexForAgent(params.definition.id);
  return {
    ...params.definition,
    allowedTools: params.childAllowedTools,
    maxToolCalls: params.calls,
    maxToolRounds: params.rounds,
    instruction: [
      params.definition.instruction,
      ...(systemSkills ? [systemSkills] : []),
      ...(skillsIndex ? [skillsIndex] : []),
    ].join("\n\n"),
    budget: {
      ...params.definition.budget,
      wallMs: Math.min(
        params.definition.budget.wallMs,
        Math.max(params.parentAgent.budget.wallMs, 300_000),
      ),
      maxOutputTokens: Math.min(
        params.definition.budget.maxOutputTokens,
        Math.max(params.parentAgent.budget.maxOutputTokens, 16_384),
      ),
      maxOutputCharacters: Math.min(
        params.definition.budget.maxOutputCharacters,
        params.parentAgent.budget.maxOutputCharacters,
      ),
    },
  };
}
