import type { Purpose, ReasoningEffort } from "@agent-platform/models";
import type { AgentPersona } from "./chat/persona.js";
import type { ResponseSegmentConfig } from "./chat/segments.js";

export type Domain = "worker" | "research" | "coding" | "chat";
export interface AgentDefinition {
  id: string;
  domain: Domain;
  instruction: string;
  purpose: Purpose;
  temperature?: number;
  reasoningEffort?: ReasoningEffort;
  configRevision?: number;
  personaName?: string | undefined;
  persona?: AgentPersona | undefined;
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
    softTotalTokens?: number | undefined;
  };
}
