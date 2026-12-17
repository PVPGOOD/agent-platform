import type { AgentDefinition } from "../contracts.js";
import { composeMemoryInstruction } from "./rules.js";

export const memoryAgent: AgentDefinition = {
  id: "system.memory",
  domain: "chat",
  purpose: "memory",
  instruction: composeMemoryInstruction(),
  allowedTools: [],
  reasoningEffort: "none",
  budget: {
    wallMs: 60_000,
    maxOutputTokens: 4_096,
    maxOutputCharacters: 12_000,
  },
};
