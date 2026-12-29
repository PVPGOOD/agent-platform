import type { AgentDefinition } from "./contracts.js";
import { loadSystemSkillContent } from "./skills.js";

const DEFAULT_FAST_WORKER_INSTRUCTION = [
  "你是轻量高速执行器（worker.fast）。无角色设定、不写客套话。",
  "优先并发执行独立的只读工具调用，不重复读取已提供的证据，快速完成信息采集、单步调用与去噪提纯。",
  "仅交付精炼的结构化事实与出处（含精确数据、时间、链接或文件位置与明确缺口），不编造未核实内容。",
].join("\n");

const DEFAULT_HEAVY_WORKER_INSTRUCTION = [
  "你是深度推理与工程执行器（worker.heavy）。无角色设定、不写客套话。",
  "优先消费派单与前序交接的结构化证据，深入完成复杂分析、综合推理、受控变更与实测验证。",
  "严格区分已验证事实、已执行变更与未核实缺口，未实测的内容不得声称通过。",
].join("\n");

function loadWorkerInstruction(primary: string, legacy: string, fallback: string): string {
  const fromPrimary = loadSystemSkillContent(primary).trim();
  if (fromPrimary) return fromPrimary;
  const fromLegacy = loadSystemSkillContent(legacy).trim();
  if (fromLegacy) return fromLegacy;
  return fallback;
}

export const fastWorkerAgent: AgentDefinition = {
  id: "worker.fast",
  domain: "worker",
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
  maxToolCalls: 28,
  budget: {
    wallMs: 120_000,
    maxOutputTokens: 8_192,
    maxOutputCharacters: 24_000,
    softTotalTokens: 75_000,
  },
  get instruction() {
    return loadWorkerInstruction(
      "system_agent_worker_fast",
      "system_agent_research",
      DEFAULT_FAST_WORKER_INSTRUCTION,
    );
  },
};

export const heavyWorkerAgent: AgentDefinition = {
  id: "worker.heavy",
  domain: "worker",
  purpose: "synth",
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
  maxToolRounds: 16,
  maxToolCalls: 36,
  budget: {
    wallMs: 240_000,
    maxOutputTokens: 16_384,
    maxOutputCharacters: 24_000,
    softTotalTokens: 120_000,
  },
  get instruction() {
    return loadWorkerInstruction(
      "system_agent_worker_heavy",
      "system_agent_coding",
      DEFAULT_HEAVY_WORKER_INSTRUCTION,
    );
  },
};
