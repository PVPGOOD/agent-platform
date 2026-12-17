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
    maxOutputTokens: 2_048,
    maxOutputCharacters: 6_000,
  },
};
