import { delegationTemplates } from "@agent-platform/domains";
import { builtinToolCatalog, type ToolCatalogEntry } from "@agent-platform/tools";

export function agentToolCatalog(agentId: string): ToolCatalogEntry[] {
  return builtinToolCatalog(delegationTemplates(agentId).map((entry) => entry.template));
}
