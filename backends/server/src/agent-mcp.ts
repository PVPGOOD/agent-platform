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
};

function sameToolSet(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  const set = new Set(b);
  return a.every((id) => set.has(id));
}

export class AgentMcp {
  constructor(
    private readonly store: PlatformStore,
    private readonly mcp: McpExtensions,
    private readonly search: SearchMcpConfiguration,
    private readonly builtins?: BuiltinMcpRegistry,
  ) {
    this.migrateBuiltInDefaults();
  }

  /**
   * Decouples built-in Agent MCP tool defaults from persisted SQLite records
   * and drops removed legacy agent keys, so upgrades automatically propagate
   * newly added built-in tools to matching subagents unless explicitly customized.
   */
  private migrateBuiltInDefaults(): void {
    const validIds = new Set(
      configurableAgents.filter(({ kind }) => kind !== "internal").map(({ agent }) => agent.id),
    );
    let changed = false;
    for (const key of this.store.settings.keys("agent-mcp:")) {
      const agentId = key.slice("agent-mcp:".length);
      if (!validIds.has(agentId)) {
        this.store.settings.delete(key);
        changed = true;
        continue;
      }
      const stored = this.store.settings.get<StoredAgentMcp>(key);
      if (stored && !stored.custom && stored.toolIds?.length) {
        this.store.settings.set(key, { revision: stored.revision, toolIds: [] });
        changed = true;
      }
    }
    if (changed) {
      this.store.settings.audit("agent.mcp.defaults_synced", {});
    }
  }

  private defaultToolIds(id: string): string[] {
    const categories = subagentPolicy(id)?.defaultToolCategories;
    if (!categories?.length) return [];
    const allowed = new Set<string>(categories);
    return [...this.search.tools(), ...(this.builtins?.tools() ?? []), ...this.mcp.tools(true)]
      .filter((entry) => entry.contract.category && allowed.has(entry.contract.category))
      .map((entry) => entry.contract.name);
  }

  private read(id: string): AgentMcpSelection & { usesDefault: boolean } {
    const stored = this.store.settings.get<StoredAgentMcp>(`agent-mcp:${id}`);
    if (stored?.custom && stored.toolIds) {
      return { revision: stored.revision, toolIds: stored.toolIds, usesDefault: false };
    }
    return {
      revision: stored?.revision ?? 1,
      toolIds: this.defaultToolIds(id),
      usesDefault: true,
    };
  }

  view(id: string): AgentMcpView {
    if (!configurableAgents.some(({ agent, kind }) => kind !== "internal" && agent.id === id))
      throw new HttpError(404, "AGENT_NOT_FOUND", "未找到可配置的 Agent");
    const search = this.search.view();
    return {
      ...this.read(id),
      tools: [
        {
          id: searchMcpToolId,
          name: search.tool.name,
          server: "Exa + Tavily",
          available: search.enabled,
        },
        ...(this.builtins?.agentToolViews() ?? []),
        ...this.mcp.catalog().servers.flatMap((server) =>
          server.tools.map((tool) => ({
            id: tool.id,
            name: tool.remoteName,
            server: server.id,
            available: server.enabled && tool.supported && Boolean(tool.approval),
          })),
        ),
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
    const matchesDefault = sameToolSet(input.toolIds, this.defaultToolIds(id));
    const nextRecord: StoredAgentMcp = matchesDefault
      ? { revision: input.revision + 1, toolIds: [] }
      : { revision: input.revision + 1, custom: true, toolIds: input.toolIds };
    this.store.settings.set(`agent-mcp:${id}`, nextRecord);
    this.store.settings.audit("agent.mcp.updated", {
      agentId: id,
      toolIds: input.toolIds,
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
    return [...this.search.tools(), ...(this.builtins?.tools() ?? []), ...this.mcp.tools()]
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
