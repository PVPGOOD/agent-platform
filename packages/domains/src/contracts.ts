import type { Purpose } from "@agent-platform/models";

export type Domain = "research" | "coding" | "chat";
export interface AgentDefinition {
  id: string;
  domain: Domain;
  instruction: string;
  purpose: Purpose;
  temperature?: number;
  configRevision?: number;
  allowedTools: readonly string[];
  budget: { wallMs: number; maxOutputTokens: number; maxOutputCharacters: number };
}
