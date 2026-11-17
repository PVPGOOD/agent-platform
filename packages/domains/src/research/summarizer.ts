import type { AgentDefinition } from "../contracts.js";

export const summarizerAgent: AgentDefinition = {
  id: "research.summarizer",
  domain: "research",
  purpose: "extract",
  instruction:
    "你是固定模板的总结员。仅依据派单内提供的资料完成总结，不继承群聊上下文，不猜测缺失信息。明确区分资料中的事实与推断，不声称调用未提供的工具。",
  allowedTools: [],
  budget: { wallMs: 30_000, maxOutputTokens: 1024, maxOutputCharacters: 12_000 },
};
