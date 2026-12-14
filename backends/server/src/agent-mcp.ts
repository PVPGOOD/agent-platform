import type { AgentMcpSelection, AgentMcpView } from "@agent-platform/api-contracts";
import { configurableAgents } from "@agent-platform/domains";
import type { PlatformStore } from "@agent-platform/store";
import { ToolPolicyError, type ToolCatalogEntry } from "@agent-platform/tools";
import { HttpError } from "./errors.js";
import type { McpExtensions } from "./mcp.js";
import { searchMcpToolId, type SearchMcpConfiguration } from "./search-mcp.js";
import type { GitHubMcpConfiguration } from "./github-mcp.js";

export class AgentMcp {
  constructor(
    private readonly store: PlatformStore,
    private readonly mcp: McpExtensions,
    private readonly search: SearchMcpConfiguration,
    private readonly github?: GitHubMcpConfiguration,
  ) {}

  private read(id: string) {
    return (
      this.store.settings.get<AgentMcpSelection>(`agent-mcp:${id}`) ?? { revision: 1, toolIds: [] }
    );
  }

  view(id: string): AgentMcpView {
    if (!configurableAgents.some(({ agent, kind }) => kind !== "internal" && agent.id === id))
      throw new HttpError(404, "AGENT_NOT_FOUND", "未找到可配置的 Agent");
    const search = this.search.view();
    const github = this.github?.view();
    return {
      ...this.read(id),
      tools: [
        {
          id: searchMcpToolId,
          name: search.tool.name,
          server: "Exa + Tavily",
          available: search.enabled,
        },
        ...(github
          ? github.tools.map((tool) => ({
              id: tool.name,
              name: tool.name,
              server: "GitHub",
              available: github.enabled,
            }))
          : []),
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
    this.store.settings.set(`agent-mcp:${id}`, {
      revision: input.revision + 1,
      toolIds: input.toolIds,
    });
    this.store.settings.audit("agent.mcp.updated", { agentId: id, toolIds: input.toolIds });
    return this.view(id);
  }

  tools(id: string): ToolCatalogEntry[] {
    if (!configurableAgents.some(({ agent, kind }) => kind !== "internal" && agent.id === id))
      return [];
    const selected = this.read(id).toolIds;
    if (!selected.length) return [];
    return [...this.search.tools(), ...(this.github?.tools() ?? []), ...this.mcp.tools()]
      .filter((entry) => selected.includes(entry.contract.name))
      .map((entry) => ({
        ...entry,
        bind: (handlers) => {
          const bound = entry.bind(handlers);
          return {
            ...bound,
            handler: (input, context) => {
              if (!this.read(id).toolIds.includes(entry.contract.name))
                throw new ToolPolicyError("Agent 已取消选择此 MCP 工具");
              return bound.handler(input, context);
            },
          };
        },
      }));
  }
}
