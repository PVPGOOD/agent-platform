import type { AgentMcpSelection, AgentMcpView } from "@agent-platform/api-contracts";
import { configurableAgents, subagentPolicy } from "@agent-platform/domains";
import type { PlatformStore } from "@agent-platform/store";
import { ToolPolicyError, type ToolCatalogEntry } from "@agent-platform/tools";
import { HttpError } from "./errors.js";
import type { McpExtensions } from "./mcp.js";
import { searchMcpToolId, type SearchMcpConfiguration } from "./search-mcp.js";
import type { BuiltinMcpRegistry } from "./builtin-mcp.js";

type StoredAgentMcp = {
  revision: number;
  custom?: boolean;
  toolIds?: string[];
  autoServers?: string[];
  excludedToolIds?: string[];
};

function sameToolSet(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  const set = new Set(b);
  return a.every((id) => set.has(id));
}

function dedupeToolEntries(entries: ToolCatalogEntry[]): ToolCatalogEntry[] {
  const seen = new Set<string>();
  const out: ToolCatalogEntry[] = [];
  for (const entry of entries) {
    if (seen.has(entry.contract.name)) continue;
    seen.add(entry.contract.name);
    out.push(entry);
  }
  return out;
}

export class AgentMcp {
  constructor(
    private readonly store: PlatformStore,
    private readonly mcp: McpExtensions,
    private readonly search: SearchMcpConfiguration,
    private readonly builtins?: BuiltinMcpRegistry,
  ) {}

  private defaultAutoServers(id: string): string[] {
    return this.builtins?.defaultAssignAgentsFor(id) ?? [];
  }

  private expandAutoServerTools(autoServers: readonly string[]): string[] {
    if (!autoServers.length) return [];
    const serverSet = new Set(autoServers);
    const out: string[] = [];
    for (const serverId of serverSet) {
      for (const toolId of this.builtins?.toolIdsForServer(serverId) ?? []) {
        out.push(toolId);
      }
    }
    for (const server of this.mcp.catalog().servers) {
      if (!serverSet.has(server.id) || !server.enabled) continue;
      for (const tool of server.tools) {
        if (tool.supported && tool.approval) out.push(tool.id);
      }
    }
    return [...new Set(out)];
  }

  private defaultToolIds(id: string): string[] {
    const categories = subagentPolicy(id)?.defaultToolCategories;
    const autoTools = this.expandAutoServerTools(this.defaultAutoServers(id));
    if (!categories?.length) return autoTools;
    const allowed = new Set<string>(categories);
    const categoryTools = dedupeToolEntries([
      ...this.search.tools(),
      ...(this.builtins?.tools() ?? []),
      ...this.mcp.tools(true),
    ])
      .filter((entry) => entry.contract.category && allowed.has(entry.contract.category))
      .map((entry) => entry.contract.name);
    return [...new Set([...categoryTools, ...autoTools])];
  }

  private read(id: string): AgentMcpSelection & { usesDefault: boolean; autoServers: string[] } {
    const stored = this.store.settings.get<StoredAgentMcp>(`agent-mcp:${id}`);
    const defaultAutos = this.defaultAutoServers(id);
    const autoServers = stored?.autoServers ?? defaultAutos;
    const autoTools = this.expandAutoServerTools(autoServers);
    const excluded = new Set(stored?.excludedToolIds ?? []);
    const usesDefault = !stored?.custom;
    const baseToolIds = stored?.custom && stored.toolIds ? stored.toolIds : this.defaultToolIds(id);
    const effective = [...new Set([...baseToolIds, ...autoTools])].filter(
      (toolId) => !excluded.has(toolId),
    );
    return {
      revision: stored?.revision ?? 1,
      toolIds: effective,
      autoServers,
      usesDefault,
    };
  }

  view(id: string): AgentMcpView {
    if (!configurableAgents.some(({ agent, kind }) => kind !== "internal" && agent.id === id))
      throw new HttpError(404, "AGENT_NOT_FOUND", "未找到可配置的 Agent");
    const search = this.search.view();
    const seenToolIds = new Set<string>([searchMcpToolId]);
    const builtinViews = (this.builtins?.agentToolViews() ?? []).filter((tool) => {
      if (seenToolIds.has(tool.id)) return false;
      seenToolIds.add(tool.id);
      return true;
    });
    const remoteViews = this.mcp.catalog().servers.flatMap((server) =>
      server.tools.map((tool) => ({
        id: tool.id,
        name: tool.remoteName,
        server: server.id,
        available: server.enabled && tool.supported && Boolean(tool.approval),
      })),
    );
    return {
      ...this.read(id),
      tools: [
        {
          id: searchMcpToolId,
          name: search.tool.name,
          server: "Exa + Tavily",
          available: search.enabled,
        },
        ...builtinViews,
        ...remoteViews,
      ],
    };
  }

  save(id: string, input: AgentMcpSelection): AgentMcpView {
    const current = this.view(id);
    if (input.revision !== current.revision)
      throw new HttpError(409, "REVISION_CONFLICT", "Agent 工具配置已变化，请重新加载");
    for (const toolId of input.toolIds)
      if (
        !current.toolIds.includes(toolId) &&
        !current.tools.some((tool) => tool.id === toolId && tool.available)
      )
        throw new HttpError(400, "MCP_TOOL_UNAVAILABLE", "只能新增已启用并通过审核的工具");
    const defaultAutos = this.defaultAutoServers(id);
    const autoServers = input.autoServers ?? current.autoServers ?? defaultAutos;
    const autoTools = this.expandAutoServerTools(autoServers);
    const autoToolSet = new Set(autoTools);
    const excludedToolIds = autoTools.filter((toolId) => !input.toolIds.includes(toolId));
    const explicitToolIds = input.toolIds.filter((toolId) => !autoToolSet.has(toolId));
    const matchesDefault =
      sameToolSet(autoServers, defaultAutos) &&
      excludedToolIds.length === 0 &&
      sameToolSet(input.toolIds, this.defaultToolIds(id));
    const nextRecord: StoredAgentMcp = matchesDefault
      ? { revision: input.revision + 1, toolIds: [] }
      : {
          revision: input.revision + 1,
          custom: true,
          toolIds: explicitToolIds,
          autoServers,
          ...(excludedToolIds.length ? { excludedToolIds } : {}),
        };
    this.store.settings.set(`agent-mcp:${id}`, nextRecord);
    this.store.settings.audit("agent.mcp.updated", {
      agentId: id,
      toolIds: input.toolIds,
      autoServers,
      excludedToolIds,
      usesDefault: matchesDefault,
    });
    return this.view(id);
  }

  resetDefaults(): void {
    const validIds = new Set(
      configurableAgents.filter(({ kind }) => kind !== "internal").map(({ agent }) => agent.id),
    );
    for (const key of this.store.settings.keys("agent-mcp:")) {
      const agentId = key.slice("agent-mcp:".length);
      if (!validIds.has(agentId)) {
        this.store.settings.delete(key);
        continue;
      }
      const stored = this.store.settings.get<StoredAgentMcp>(key);
      if (stored) {
        this.store.settings.set(key, { revision: stored.revision + 1, toolIds: [] });
      }
    }
    this.store.settings.audit("agent.mcp.defaults_reset", {});
  }

  tools(id: string): ToolCatalogEntry[] {
    if (!configurableAgents.some(({ agent, kind }) => kind !== "internal" && agent.id === id))
      return [];
    const selected = this.read(id).toolIds;
    if (!selected.length) return [];
    return dedupeToolEntries([
      ...this.search.tools(),
      ...(this.builtins?.tools() ?? []),
      ...this.mcp.tools(),
    ])
      .filter((entry) => selected.includes(entry.contract.name))
      .map((entry) => ({
        ...entry,
        bind: (handlers) => {
          const bound = entry.bind(handlers);
          return {
            ...bound,
            handler: (input, context) => {
              const current = this.read(id);
              if (!current.usesDefault && !current.toolIds.includes(entry.contract.name))
                throw new ToolPolicyError("Agent 已取消选择此 MCP 工具");
              return bound.handler(input, context);
            },
          };
        },
      }));
  }
}
