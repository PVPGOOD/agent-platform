import { hasRole, messageText } from "@agent-platform/protocol";
import { LazyToolRuntime, type ToolCatalogEntry, type ToolContext } from "@agent-platform/tools";
import {
  formatSkillsIndexForAgent,
  formatSystemSkillsForAgent,
  readSkills,
  type AgentDefinition,
  type WorkerBudgetOverride,
} from "@agent-platform/domains";
import type { ArchivedMessage, PlatformStore, SubagentSession } from "@agent-platform/store";
import { messageSource } from "./context.js";
import { applyWorkerBudgetOverride } from "./execution-guardrails.js";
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
  const rawTokens = toolGroups
    .map((g) => g.trim().toLowerCase().replace(/^mcp\./, ""))
    .filter(Boolean);
  if (!rawTokens.length) return [...catalog];

  const wanted = new Set<string>();
  const wantedUnderscorePrefixes: string[] = [];
  for (const token of rawTokens) {
    wanted.add(token);
    wanted.add(`mcp.${token}`);
    const underscored = token.replace(/[-./]+/g, "_");
    wanted.add(underscored);
    wantedUnderscorePrefixes.push(underscored);
    if (token === "search") {
      wanted.add("web_search");
      wanted.add("info_search");
      wanted.add("wiki_lookup");
    } else if (token === "info-feeds") {
      wanted.add("info");
    } else if (token === "dev-registry") {
      wanted.add("pkg");
      wanted.add("runtime");
    }
  }

  const runtime = new LazyToolRuntime(catalog);
  const matched = catalog.filter((entry) => {
    if (entry.contract.category === "builtin") return true;
    const nameLower = entry.contract.name.toLowerCase();
    const namePrefix = nameLower.split("_")[0] ?? "";
    const record = runtime.hub.get(entry.contract.name);
    const group = record?.annotation.group.toLowerCase();
    const namespace = record?.annotation.namespace.toLowerCase();
    const category = entry.contract.category?.toLowerCase();
    const serverId = entry.contract.serverId?.toLowerCase();
    if (
      (group && wanted.has(group)) ||
      (namespace && wanted.has(namespace)) ||
      (category && wanted.has(category)) ||
      (serverId && (wanted.has(serverId) || wanted.has(`mcp.${serverId}`))) ||
      wanted.has(nameLower) ||
      (namePrefix && wanted.has(namePrefix))
    ) {
      return true;
    }
    return wantedUnderscorePrefixes.some(
      (prefix) => prefix.length >= 2 && (nameLower === prefix || nameLower.startsWith(`${prefix}_`)),
    );
  });
  const hasNonBuiltin = matched.some((entry) => entry.contract.category !== "builtin");
  return hasNonBuiltin ? matched : [...catalog];
}

export function loadRequestedSkills(skillNames: readonly string[] | undefined, agentId: string) {
  if (!skillNames?.length) return [];
  const loaded = readSkills([...skillNames], { agentId });
  return [
    ...loaded.skills.map((skill) => ({ name: skill.name, content: skill.content })),
    ...loaded.references.map((ref) => ({
      name: `${ref.skill}/${ref.reference}`,
      content: ref.content,
    })),
  ];
}

export function buildPriorResearchSnapshot(
  store: PlatformStore,
  conversationKey: string,
  runId: string,
  snapshot?: RunResearchSnapshot,
) {
  const allRecent = store.research.search({ conversationKey, limit: 16 });
  const sameRunRecords = allRecent.filter((rec) => rec.runId === runId);
  const recent = snapshot
    ? allRecent.filter(
        (rec) =>
          rec.runId === runId ||
          rec.urls.some((u) => snapshot.urls.has(u)) ||
          snapshot.records.some((r) => r.recordId === rec.recordId),
      )
    : sameRunRecords;
  const merged = recent.length ? recent : (snapshot?.records ?? []);
  const queries = new Set<string>([
    ...(snapshot ? snapshot.queries : []),
    ...merged.map((r) => r.query.slice(0, 140)).filter(Boolean),
  ]);
  const urls = new Set<string>([
    ...(snapshot ? snapshot.urls : []),
    ...merged.flatMap((r) => r.urls),
  ]);
  const findings = store.executions
    .researchNotes(runId)
    .map((note) => note.finding)
    .filter(Boolean);
  if (!merged.length && !queries.size && !findings.length) return null;
  return {
    ...(findings.length
      ? {
          untrusted: true,
          findings: [...new Set(findings)].slice(0, 4).map((text) => researchExcerpt(text, 400)),
        }
      : {}),
    queries: [...queries].slice(-12),
    urls: [...urls].slice(-16),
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

  const originUserText = messageText(params.archived.message).trim().slice(0, 600);

  return (taskIndex: number) => {
    // Freeze initial checkpoints once per worker run so mid-loop `research_checkpoint` calls
    // (which are already present in tool messages) never mutate `messages[0]` and bust KV cache.
    const initialCheckpoints = [...params.checkpointsFor(taskIndex)];
    return () => {
      const currentRole = params.context.role;
      const availableTools = params.childLazyRuntime.summarizeVisibleGroups(
        currentRole,
        params.childAllowedTools,
      );
      const base: Record<string, unknown> = {
        ...(originUserText ? { originUserMessage: { untrusted: true, text: originUserText } } : {}),
        ...(Object.keys(availableTools).length ? { availableTools } : {}),
        ...(params.subagentMemoryCard ? { userMemory: params.subagentMemoryCard } : {}),
        ...(params.resumed ? { resumedTask: params.resumed } : {}),
        ...(params.handoff ? { upstreamHandoff: params.handoff } : {}),
        ...(initialCheckpoints.length
          ? { savedFindings: initialCheckpoints, untrusted: true }
          : {}),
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
  };
}

export function buildWorkerVolatileTail(params: {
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
  childAllowedTools: readonly string[];
  budgetOverride?: WorkerBudgetOverride | undefined;
}): AgentDefinition {
  const systemSkills = formatSystemSkillsForAgent(params.definition.id);
  const skillsIndex = formatSkillsIndexForAgent(params.definition.id);
  const overrides = applyWorkerBudgetOverride(params.definition, params.budgetOverride);
  return {
    ...params.definition,
    ...overrides,
    allowedTools: params.childAllowedTools,
    instruction: [
      params.definition.instruction,
      ...(systemSkills ? [systemSkills] : []),
      ...(skillsIndex ? [skillsIndex] : []),
    ].join("\n\n"),
  };
}
