import {
  computeDecodeDurationMs,
  type ApiClient,
  type ExecutionNodeView,
} from "@agent-platform/api-contracts";

function unwrapToolArgs(request: unknown): Record<string, unknown> {
  if (!request || typeof request !== "object" || Array.isArray(request)) return {};
  const raw = request as Record<string, unknown>;
  if (raw.args && typeof raw.args === "object" && !Array.isArray(raw.args)) {
    return raw.args as Record<string, unknown>;
  }
  return raw;
}

function readSkillNames(request: unknown): string[] {
  const names = unwrapToolArgs(request).names;
  if (!Array.isArray(names)) return [];
  return names.filter((item): item is string => typeof item === "string" && item.trim().length > 0);
}

export interface CachedExecution {
  nodes: ExecutionNodeView[];
  samplingTier?: "casual" | "lookup" | "deep" | undefined;
}

const executionCache = new Map<string, CachedExecution>();
const inFlight = new Map<string, Promise<CachedExecution>>();
const MAX_CACHE = 150;

export function getCachedExecution(runId: string): CachedExecution | null {
  return executionCache.get(runId) ?? null;
}

export function fetchExecutionCached(api: ApiClient, runId: string): Promise<CachedExecution> {
  const cached = executionCache.get(runId);
  if (cached) return Promise.resolve(cached);
  const existing = inFlight.get(runId);
  if (existing) return existing;
  const promise = api
    .execution(runId)
    .then((res) => {
      const entry: CachedExecution = { nodes: res.nodes, samplingTier: res.samplingTier };
      const stillRunning = res.nodes.some((n) => n.state === "running");
      if (!stillRunning) {
        if (executionCache.size >= MAX_CACHE) {
          const oldest = executionCache.keys().next().value;
          if (oldest) executionCache.delete(oldest);
        }
        executionCache.set(runId, entry);
      }
      return entry;
    })
    .catch(() => ({ nodes: [] }))
    .finally(() => {
      inFlight.delete(runId);
    });
  inFlight.set(runId, promise);
  return promise;
}

const AGENT_LABELS: Record<string, string> = {
  "chat.main": "对话主 Agent",
  "worker.fast": "快工具层",
  "worker.heavy": "重推理层",
  "system.guard": "工具守卫",
  "system.memory": "记忆整理",
  "system.router": "群聊路由",
  "system.broadcast": "系统广播",
  "system.health": "连接探测",
};

export function agentDisplayName(agentId: string): string {
  return AGENT_LABELS[agentId] ?? agentId;
}

export function extractTaskSummary(request: unknown): string {
  if (typeof request === "string") return request.trim();
  if (!request || typeof request !== "object") return "";
  const rec = request as Record<string, unknown>;
  for (const key of ["task", "input", "prompt", "query", "goal"]) {
    if (typeof rec[key] === "string" && rec[key].trim()) return rec[key].trim();
  }
  return "";
}

function collectRecordIds(value: unknown, out: Set<string>, depth = 0): void {
  if (depth > 4 || value === null || value === undefined) return;
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (
      trimmed.length >= 2 &&
      ((trimmed.startsWith("{") && trimmed.endsWith("}")) ||
        (trimmed.startsWith("[") && trimmed.endsWith("]")))
    ) {
      try {
        collectRecordIds(JSON.parse(trimmed), out, depth + 1);
      } catch {
        // ignore non-json
      }
    }
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value.slice(0, 30)) collectRecordIds(item, out, depth + 1);
    return;
  }
  if (typeof value === "object") {
    const rec = value as Record<string, unknown>;
    if (typeof rec.recordId === "string" && rec.recordId.trim()) {
      out.add(rec.recordId.trim());
    }
    if (Array.isArray(rec.recordIds)) {
      for (const id of rec.recordIds) {
        if (typeof id === "string" && id.trim()) out.add(id.trim());
      }
    }
    for (const val of Object.values(rec)) collectRecordIds(val, out, depth + 1);
  }
}

export interface ToolChainEntry {
  node: ExecutionNodeView;
  children: ToolChainEntry[];
}

/** Keep model rounds in sequence and nest calls under the request or tool that issued them. */
export function groupToolChain(steps: readonly ExecutionNodeView[]): ToolChainEntry[] {
  const entries = steps.map((node): ToolChainEntry => ({ node, children: [] }));
  const byId = new Map(entries.map((entry) => [entry.node.id, entry]));
  const roots: ToolChainEntry[] = [];
  for (const entry of entries) {
    const parent = entry.node.parentId ? byId.get(entry.node.parentId) : undefined;
    (parent?.children ?? roots).push(entry);
  }
  return roots;
}

export interface SubagentGroup {
  id: string;
  agentId: string;
  label: string;
  task: string;
  tier?: string | undefined;
  mode?: string | undefined;
  budget?: Record<string, unknown> | undefined;
  toolGroups: string[];
  skills: string[];
  state: ExecutionNodeView["state"];
  startedAt: string;
  durationMs?: number | undefined;
  error?: string | undefined;
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens: number;
  cacheReportedInputTokens: number;
  usageCalls: number;
  usageEstimated: boolean;
  llmCalls: number;
  failedTools: number;
  tools: ExecutionNodeView[];
  steps: ExecutionNodeView[];
  recordIds: string[];
  node: ExecutionNodeView;
}

export interface RunSkillReadSummary {
  name: string;
  agentId: string;
  nodeId: string;
}

export interface RunToolSummary {
  name: string;
  count: number;
  failed: number;
  lastNodeId: string;
}

export interface RunHierarchy {
  mainAgentId: string;
  mainTools: ExecutionNodeView[];
  mainSteps: ExecutionNodeView[];
  subagents: SubagentGroup[];
  totalSubagentTools: number;
  allRecordIds: string[];
  skillsRead: RunSkillReadSummary[];
  toolSummary: RunToolSummary[];
  stats: {
    inputTokens: number;
    outputTokens: number;
    mainInputTokens: number;
    mainOutputTokens: number;
    subagentInputTokens: number;
    subagentOutputTokens: number;
    cachedInputTokens: number;
    cacheReportedInputTokens: number;
    cacheHitRate: number | null;
    ttftMs: number | null;
    tokensPerSec: number | null;
    llmCalls: number;
    estimated: boolean;
  };
}

export function buildRunHierarchy(nodes: ExecutionNodeView[]): RunHierarchy {
  const byId = new Map<string, ExecutionNodeView>(nodes.map((n) => [n.id, n]));
  const root =
    nodes.find((n) => n.kind === "agent" && n.parentId === null && n.agentId === "chat.main") ??
    nodes.find((n) => n.kind === "agent" && n.parentId === null);
  const mainAgentId = root?.agentId ?? "chat.main";

  // Identify subagent anchor nodes: prefer child `agent` nodes under `dispatch`, plus any
  // detached worker `agent` nodes (e.g. historical async supervisor runs saved with parentId=null).
  const subagentAnchors: ExecutionNodeView[] = [];
  const anchorById = new Map<string, ExecutionNodeView>();

  const findAncestor = (
    node: ExecutionNodeView,
    predicate: (candidate: ExecutionNodeView) => boolean,
  ): ExecutionNodeView | undefined => {
    let cursor = node.parentId ? byId.get(node.parentId) : undefined;
    let hops = 0;
    while (cursor && hops < 24) {
      if (predicate(cursor)) return cursor;
      cursor = cursor.parentId ? byId.get(cursor.parentId) : undefined;
      hops += 1;
    }
    return undefined;
  };

  const detachedWorkerAgents = nodes.filter(
    (node) =>
      node.kind === "agent" &&
      node.id !== root?.id &&
      node.parentId === null &&
      node.agentId !== mainAgentId &&
      node.agentId !== "system.guard",
  );

  for (const node of nodes) {
    if (node.kind === "dispatch") {
      // Anchor each dispatched child agent individually so parallel subagents (e.g. 2-3 research tasks)
      // each render as their own card with accurate task prompt, duration, tokens, and tool chain.
      const childAgents = nodes.filter(
        (candidate) =>
          candidate.parentId === node.id &&
          candidate.kind === "agent" &&
          candidate.agentId !== "system.guard",
      );
      if (childAgents.length > 0) {
        for (const child of childAgents) {
          subagentAnchors.push(child);
          anchorById.set(child.id, child);
        }
      } else if (detachedWorkerAgents.length === 0) {
        subagentAnchors.push(node);
        anchorById.set(node.id, node);
      }
    }
  }
  for (const node of nodes) {
    if (
      node.kind === "agent" &&
      node.id !== root?.id &&
      node.agentId !== mainAgentId &&
      node.agentId !== "system.guard" &&
      !anchorById.has(node.id)
    ) {
      const dispatchParent = findAncestor(node, (c) => c.kind === "dispatch");
      if (!dispatchParent) {
        subagentAnchors.push(node);
        anchorById.set(node.id, node);
      }
    }
  }

  const groupMap = new Map<string, SubagentGroup>();
  const groupRecordSets = new Map<string, Set<string>>();

  for (const anchor of subagentAnchors) {
    const parentDispatch =
      anchor.kind === "agent" && anchor.parentId ? byId.get(anchor.parentId) : undefined;
    const effectiveAgentId =
      anchor.kind === "agent"
        ? anchor.agentId
        : anchor.agentId !== mainAgentId
          ? anchor.agentId
          : anchor.name;
    const task =
      extractTaskSummary(anchor.request) ||
      (parentDispatch?.kind === "dispatch" ? extractTaskSummary(parentDispatch.request) : "") ||
      (anchor.name !== effectiveAgentId ? anchor.name : "");

    const recordSet = new Set<string>();
    collectRecordIds(anchor.output, recordSet);
    if (parentDispatch?.kind === "dispatch" && subagentAnchors.length === 1) {
      collectRecordIds(parentDispatch.output, recordSet);
    }
    groupRecordSets.set(anchor.id, recordSet);

    const dispatchArgs =
      parentDispatch?.kind === "dispatch"
        ? unwrapToolArgs(parentDispatch.request)
        : unwrapToolArgs(anchor.request);
    const tier =
      typeof dispatchArgs.tier === "string"
        ? dispatchArgs.tier
        : effectiveAgentId === "worker.heavy"
          ? "heavy"
          : effectiveAgentId === "worker.fast"
            ? "fast"
            : undefined;
    const mode = typeof dispatchArgs.mode === "string" ? dispatchArgs.mode : undefined;
    const budget =
      dispatchArgs.budget &&
      typeof dispatchArgs.budget === "object" &&
      !Array.isArray(dispatchArgs.budget)
        ? (dispatchArgs.budget as Record<string, unknown>)
        : undefined;
    const toolGroups = Array.isArray(dispatchArgs.toolGroups)
      ? dispatchArgs.toolGroups.filter((v): v is string => typeof v === "string" && Boolean(v))
      : [];
    const preloadedSkills = Array.isArray(dispatchArgs.skills)
      ? dispatchArgs.skills.filter((v): v is string => typeof v === "string" && Boolean(v))
      : [];

    groupMap.set(anchor.id, {
      id: anchor.id,
      agentId: effectiveAgentId,
      label: agentDisplayName(effectiveAgentId),
      task,
      tier,
      mode,
      budget,
      toolGroups,
      skills: [...preloadedSkills],
      state: anchor.state,
      startedAt: anchor.startedAt,
      durationMs: anchor.durationMs,
      error: anchor.error,
      inputTokens: 0,
      outputTokens: 0,
      cachedInputTokens: 0,
      cacheReportedInputTokens: 0,
      usageCalls: 0,
      usageEstimated: false,
      llmCalls: 0,
      failedTools: 0,
      tools: [],
      steps: [],
      recordIds: [],
      node: anchor,
    });
  }

  const mainTools: ExecutionNodeView[] = [];
  const mainSteps: ExecutionNodeView[] = [];
  const allRecordSet = new Set<string>();
  const skillsRead: RunSkillReadSummary[] = [];
  const seenSkillRead = new Set<string>();
  const toolSummaryMap = new Map<string, RunToolSummary>();

  let inputTokens = 0;
  let outputTokens = 0;
  let mainInputTokens = 0;
  let mainOutputTokens = 0;
  let subagentInputTokens = 0;
  let subagentOutputTokens = 0;
  let cachedInputTokens = 0;
  let cacheReportedInputTokens = 0;
  let speedOutputTokens = 0;
  let totalLlmDurationMs = 0;
  let llmCalls = 0;
  let estimated = false;
  let mainFirstTtft: number | null = null;

  for (const node of nodes) {
    const ownerAnchor = anchorById.has(node.id)
      ? node
      : findAncestor(node, (candidate) => anchorById.has(candidate.id));
    if (node.kind !== "agent") {
      const stepOwner =
        ownerAnchor === node
          ? findAncestor(node, (candidate) => anchorById.has(candidate.id))
          : ownerAnchor;
      const group = stepOwner ? groupMap.get(stepOwner.id) : undefined;
      (group?.steps ?? mainSteps).push(node);
      if (group && node.kind === "llm") group.llmCalls += 1;
    }

    if (node.kind === "tool") {
      if (node.name === "skills_read") {
        for (const name of readSkillNames(node.request)) {
          const dedupKey = `${node.agentId}:${name}`;
          if (!seenSkillRead.has(dedupKey)) {
            seenSkillRead.add(dedupKey);
            skillsRead.push({ name, agentId: node.agentId, nodeId: node.id });
          }
          if (ownerAnchor) {
            const g = groupMap.get(ownerAnchor.id);
            if (g && !g.skills.includes(name)) g.skills.push(name);
          }
        }
      }
      if (node.name !== "subagent_spawn") {
        const entry = toolSummaryMap.get(node.name) ?? {
          name: node.name,
          count: 0,
          failed: 0,
          lastNodeId: node.id,
        };
        entry.count += 1;
        if (node.state === "failed") {
          entry.failed += 1;
          entry.lastNodeId = node.id;
        } else if (entry.failed === 0) {
          entry.lastNodeId = node.id;
        }
        toolSummaryMap.set(node.name, entry);
      }
      if (ownerAnchor) {
        const group = groupMap.get(ownerAnchor.id);
        if (group) {
          group.tools.push(node);
          if (node.state === "failed") group.failedTools += 1;
          const recSet = groupRecordSets.get(ownerAnchor.id);
          if (recSet) collectRecordIds(node.output, recSet);
        }
      } else {
        // Hide wrapper spawn tools when we already have dispatch/subagent cards representing them
        if (node.name === "subagent_spawn" && subagentAnchors.length > 0) {
          continue;
        }
        mainTools.push(node);
        collectRecordIds(node.output, allRecordSet);
      }
      continue;
    }

    if (node.kind === "llm") {
      llmCalls += 1;
      if (
        node.agentId === mainAgentId &&
        mainFirstTtft === null &&
        typeof node.ttftMs === "number"
      ) {
        mainFirstTtft = node.ttftMs;
      }
      if (node.usage) {
        const inp = node.usage.input;
        const out = node.usage.output;
        inputTokens += inp;
        outputTokens += out;
        if (node.usage.estimated || node.simulated) estimated = true;
        if (out > 0 && typeof node.durationMs === "number" && node.durationMs > 0) {
          const hasThinking = Boolean(
            node.output &&
            typeof node.output === "object" &&
            typeof (node.output as { thinking?: unknown }).thinking === "string" &&
            (node.output as { thinking: string }).thinking.length > 0,
          );
          const decodeMs = computeDecodeDurationMs(
            node.durationMs,
            typeof node.ttftMs === "number" ? node.ttftMs : null,
            out,
            {
              hasThinking,
              ...(node.ttftIncludesThinking !== undefined
                ? { ttftIncludesThinking: node.ttftIncludesThinking }
                : {}),
            },
          );
          speedOutputTokens += out;
          totalLlmDurationMs += decodeMs;
        }
        if (typeof node.usage.cachedInput === "number") {
          cachedInputTokens += node.usage.cachedInput;
          cacheReportedInputTokens += inp;
        }

        if (ownerAnchor) {
          subagentInputTokens += inp;
          subagentOutputTokens += out;
          const group = groupMap.get(ownerAnchor.id);
          if (group) {
            group.usageCalls += 1;
            group.usageEstimated ||= Boolean(node.usage.estimated || node.simulated);
            group.inputTokens += inp;
            group.outputTokens += out;
            if (typeof node.usage.cachedInput === "number") {
              group.cachedInputTokens += node.usage.cachedInput;
              group.cacheReportedInputTokens += inp;
            }
          }
        } else if (node.agentId === mainAgentId) {
          mainInputTokens += inp;
          mainOutputTokens += out;
        } else {
          subagentInputTokens += inp;
          subagentOutputTokens += out;
        }
      }
    }
  }

  const subagents: SubagentGroup[] = [];
  let totalSubagentTools = 0;
  for (const anchor of subagentAnchors) {
    const group = groupMap.get(anchor.id);
    if (!group) continue;
    const recSet = groupRecordSets.get(anchor.id);
    if (recSet) {
      group.recordIds = [...recSet];
      for (const id of recSet) allRecordSet.add(id);
    }
    totalSubagentTools += group.tools.length;
    subagents.push(group);
  }

  const toolSummary = [...toolSummaryMap.values()].sort(
    (a, b) => b.failed - a.failed || b.count - a.count || a.name.localeCompare(b.name),
  );

  return {
    mainAgentId,
    mainTools,
    mainSteps,
    subagents,
    totalSubagentTools,
    allRecordIds: [...allRecordSet],
    skillsRead,
    toolSummary,
    stats: {
      inputTokens,
      outputTokens,
      mainInputTokens,
      mainOutputTokens,
      subagentInputTokens,
      subagentOutputTokens,
      cachedInputTokens,
      cacheReportedInputTokens,
      cacheHitRate:
        cacheReportedInputTokens > 0 ? cachedInputTokens / cacheReportedInputTokens : null,
      ttftMs: mainFirstTtft,
      tokensPerSec:
        speedOutputTokens > 0 && totalLlmDurationMs > 0
          ? Number((speedOutputTokens / (totalLlmDurationMs / 1000)).toFixed(1))
          : null,
      llmCalls,
      estimated,
    },
  };
}
