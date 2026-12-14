import type { Purpose, ReasoningEffort } from "@agent-platform/models";

export type Domain = "research" | "coding" | "chat";
export interface AgentDefinition {
  id: string;
  domain: Domain;
  instruction: string;
  purpose: Purpose;
  temperature?: number;
  reasoningEffort?: ReasoningEffort;
  configRevision?: number;
  allowedTools: readonly string[];
  budget: {
    wallMs: number;
    maxOutputTokens: number;
    maxOutputCharacters: number;
    maxContextTokens?: number | undefined;
  };
}
