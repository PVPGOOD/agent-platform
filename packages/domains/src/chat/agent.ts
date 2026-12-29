import type { AgentDefinition } from "../contracts.js";
import { loadSystemSkillContent } from "../skills.js";

export const chatAgent: AgentDefinition = {
  id: "chat.main",
  domain: "chat",
  purpose: "synth",
  get instruction() {
    return loadSystemSkillContent("system_agent_chat");
  },
  allowedTools: [
    "conversation_read",
    "memory_save",
    "memory_recall",
    "knowledge_search",
    "research_search",
    "research_read",
    "skills_read",
    "math_calculate",
    "artifact_grep",
    "artifact_read",
    "tool_discover",
    "tool_call",
    "subagent_spawn",
    "subagent_control",
    "send_message",
    "ask_question",
  ],
  budget: {
    wallMs: 300_000,
    maxContextTokens: 256_000,
  },
};
