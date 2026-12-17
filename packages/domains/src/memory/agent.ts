import type { AgentDefinition } from "../contracts.js";
import { composeMemoryInstruction } from "./rules.js";

export const memoryAgent: AgentDefinition = {
  id: "system.memory",
  domain: "chat",
  purpose: "memory",
  instruction: composeMemoryInstruction(),
  allowedTools: [],
  budget: {
    wallMs: 60_000,
    maxOutputTokens: 2_048,
    maxOutputCharacters: 8_000,
  },
};
