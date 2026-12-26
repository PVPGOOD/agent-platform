import type { AgentDefinition } from "./contracts.js";
import { loadSystemSkillContent } from "./skills.js";

export const researchAgent: AgentDefinition = {
  id: "research.agent",
  domain: "research",
  purpose: "extract",
  allowedTools: [
    "knowledge_search",
    "research_checkpoint",
    "research_search",
    "research_read",
    "artifact_grep",
    "artifact_read",
    "skills_read",
    "tool_discover",
    "tool_call",
    "tool_exec",
  ],
  maxToolRounds: 10,
  maxToolCalls: 30,
  budget: {
    wallMs: 120_000,
    maxOutputTokens: 6_144,
    maxOutputCharacters: 24_000,
    softTotalTokens: 75_000,
  },
  get instruction() {
    return loadSystemSkillContent("system_agent_research");
  },
};

export const codingAgent: AgentDefinition = {
  id: "coding.specialist",
  domain: "coding",
  purpose: "synth",
  allowedTools: [
    "research_checkpoint",
    "research_search",
    "research_read",
    "artifact_grep",
    "artifact_read",
    "skills_read",
    "tool_discover",
    "tool_call",
    "tool_exec",
  ],
  maxToolRounds: 18,
  maxToolCalls: 40,
  budget: {
    wallMs: 240_000,
    maxOutputTokens: 6_144,
    maxOutputCharacters: 18_000,
  },
  get instruction() {
    return loadSystemSkillContent("system_agent_coding");
  },
};
