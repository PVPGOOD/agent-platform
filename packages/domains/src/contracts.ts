import type { Purpose, ReasoningEffort } from "@agent-platform/models";
import type { ResponseSegmentConfig } from "./chat/segments.js";

export type Domain = "research" | "coding" | "chat";
export interface AgentDefinition {
  id: string;
  domain: Domain;
  instruction: string;
  purpose: Purpose;
  temperature?: number;
  reasoningEffort?: ReasoningEffort;
  configRevision?: number;
  personaName?: string | undefined;
  responseSegment?: ResponseSegmentConfig | undefined;
  allowedTools: readonly string[];
  maxToolRounds?: number;
  maxToolCalls?: number;
  maxToolCallsPerRound?: number;
  budget: {
    wallMs: number;
    maxOutputTokens: number;
    maxOutputCharacters: number;
    maxContextTokens?: number | undefined;
  };
}
