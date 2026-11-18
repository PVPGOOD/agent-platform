import type { AgentMcpView } from "@agent-platform/api-contracts";
import { capabilities, type Capability } from "./scenarios.js";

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
): { id: string; selector: string } | { reason: string } {
  if (!catalog) return { reason: "未启用 --with-mcp" };
  const selector = mappings.get(capability);
  if (!selector) return { reason: `未映射能力 ${capability}（使用 --tool）` };
  const tool = catalog.tools.find(
    ({ id, name, server, available }) =>
      `${server}/${name}` === selector && available && catalog.toolIds.includes(id),
  );
  if (tool) return { id: tool.id, selector };
  return { reason: `${selector} 未获批或未分配给 ${agentId}` };
}
