import { agentCatalog, delegationTemplates } from "@agent-platform/domains";
import { builtinToolCatalog, type ToolCatalogEntry } from "@agent-platform/tools";

export function agentToolCatalog(agentId: string): ToolCatalogEntry[] {
  const entry = agentCatalog.find((item) => item.agent.id === agentId);
  if (!entry) return [];
  const allowed = new Set(entry.agent.allowedTools);
  return builtinToolCatalog(delegationTemplates(agentId).map((item) => item.template)).filter(
    (tool) => allowed.has(tool.contract.name),
  );
}
