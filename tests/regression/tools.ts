import type { AgentMcpView } from "@agent-platform/api-contracts";
import { capabilities, type Capability } from "./scenario.js";

const builtinTools: Partial<Record<Capability, readonly string[]>> = {
  "web-search": ["web_search", "web_fetch"],
  "info-digest": ["info_digest"],
  "wiki-lookup": ["wiki_lookup"],
  sandbox: [
    "sandbox_status",
    "sandbox_git_prepare",
    "sandbox_git_insights",
    "sandbox_host_exec",
    "sandbox_exec",
  ],
};

export type ToolTarget = { id: string; selector: string; alternatives?: string[] };

export function parseToolMappings(values: readonly string[]) {
  const mappings = new Map<string, string>();
  for (const value of values) {
    const match = /^([^=]+)=([^/]+)\/(.+)$/.exec(value);
    if (!match || !capabilities.includes(match[1] as Capability) || mappings.has(match[1]!))
      throw new Error(`无效或重复的 --tool：${value}（格式：能力=服务ID/远端工具名）`);
    mappings.set(match[1]!, `${match[2]}/${match[3]}`);
  }
  return mappings;
}

export function resolveTool(
  capability: Capability,
  agentId: string,
  mappings: ReadonlyMap<string, string>,
  catalog: AgentMcpView | null,
): ToolTarget | { reason: string } {
  if (!catalog) return { reason: "未启用 --with-mcp" };
  const selector = mappings.get(capability);
  const builtins = builtinTools[capability];
  const approved = catalog.tools.filter(
    ({ id, available }) => available && catalog.toolIds.includes(id),
  );
  if (selector) {
    const tool = approved.find(({ server, name }) => `${server}/${name}` === selector);
    if (tool) return { id: tool.id, selector };
  } else {
    const [id, ...alternatives] =
      builtins?.filter((id) => approved.some((tool) => tool.id === id)) ?? [];
    if (id) return { id, selector: id, ...(alternatives.length ? { alternatives } : {}) };
  }
  return {
    reason: selector
      ? `${selector} 未获批或未分配给 ${agentId}`
      : builtins
        ? `内置 ${builtins.join(" / ")} 未启用或未分配给 ${agentId}（可用 --tool 指定替代工具）`
        : `未映射能力 ${capability}（使用 --tool）`,
  };
}
