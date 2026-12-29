import { chatAgent } from "./chat/agent.js";
import type { AgentDefinition } from "./contracts.js";
import { memoryAgent } from "./memory/index.js";
import { loadSystemSkillContent } from "./skills.js";
import { fastWorkerAgent, heavyWorkerAgent } from "./workers.js";

export interface SubagentPolicy {
  readonly allowWriteCategories?: readonly ("sandbox" | "external")[];
  readonly allowedToolCategories?: readonly ("research" | "sandbox" | "external")[];
  readonly defaultToolCategories?: readonly ("research" | "sandbox" | "external")[];
  readonly requiredToolCategory?: "research" | "sandbox";
  readonly requiresAssignedMcp?: boolean;
  readonly unavailableGap?: string;
  readonly archiveAssignedResults?: boolean;
}

export const LEGACY_AGENT_ID_ALIASES: Readonly<Record<string, string>> = {
  "research.agent": "worker.fast",
  "coding.specialist": "worker.heavy",
};

export const LEGACY_TEMPLATE_ALIASES: Readonly<Record<string, string>> = {
  research: "fast",
  coding: "heavy",
};

export function resolveAgentIdAlias(id: string): string {
  return LEGACY_AGENT_ID_ALIASES[id] ?? id;
}

export function resolveTemplateAlias(template: string): string {
  return LEGACY_TEMPLATE_ALIASES[template] ?? template;
}

export const chatAgentRegistration = {
  agent: chatAgent,
  configuration: {
    name: "对话主 Agent",
    description: "维护连续语境、记忆与人设表达；按任务轻重调度快工具层或重推理层执行器。",
  },
};

export const guardAgent: AgentDefinition = {
  id: "system.guard",
  domain: "chat",
  purpose: "guard",
  get instruction() {
    return loadSystemSkillContent("system_agent_guard");
  },
  allowedTools: [],
  budget: { wallMs: 15_000, maxOutputTokens: 128, maxOutputCharacters: 1000 },
};

export const routerAgent: AgentDefinition = {
  id: "system.router",
  domain: "chat",
  purpose: "scene",
  instruction: "",
  allowedTools: [],
  budget: { wallMs: 5_000, maxOutputTokens: 160, maxOutputCharacters: 1000 },
};

export { memoryAgent };

export const agentCatalog = [
  { kind: "main", ...chatAgentRegistration },
  {
    kind: "subagent",
    agent: fastWorkerAgent,
    template: "fast",
    callers: [chatAgent.id],
    policy: {
      allowedToolCategories: ["research", "sandbox", "external"],
      defaultToolCategories: ["research", "sandbox", "external"],
      archiveAssignedResults: true,
      unavailableGap: "快工具执行器（worker.fast）当前无可用的外部或工作区只读工具",
    } as SubagentPolicy,
    configuration: {
      name: "快工具层（worker.fast）",
      description:
        "绑定轻量高速模型：适合并发只读工具调用、单步外调、信息采集与结果提纯；由调用方通过 toolGroups 按需裁剪最小工具面。",
    },
  },
  {
    kind: "subagent",
    agent: heavyWorkerAgent,
    template: "heavy",
    callers: [chatAgent.id],
    policy: {
      allowWriteCategories: ["sandbox"],
      allowedToolCategories: ["research", "sandbox", "external"],
      defaultToolCategories: ["research", "sandbox"],
      archiveAssignedResults: true,
      unavailableGap: "重推理执行器（worker.heavy）当前无可用的工作区或调研工具",
    } as SubagentPolicy,
    configuration: {
      name: "重推理层（worker.heavy）",
      description:
        "绑定强推理/工程模型：适合承接上游结构化证据包做深度分析、复杂综合与受控变更验证。",
    },
  },
  {
    kind: "internal",
    agent: guardAgent,
    configuration: { name: "工具守卫", description: "全局模型审核开关、独立模型和超时预算。" },
  },
  {
    kind: "internal",
    agent: routerAgent,
    configuration: {
      name: "路由分类（Router）",
      description:
        "用于群聊路由、追问合并判定与意图分类；默认继承主模型，也可单独绑定更轻量的独立模型。",
    },
  },
  {
    kind: "background",
    agent: memoryAgent,
    configuration: {
      name: "记忆整理员",
      description: "默认继承主 Agent 模型异步静默整理记忆，也可单独绑定更轻量的独立模型。",
    },
  },
] as const;

export const configurableAgents = agentCatalog;

export function delegationTemplates(callerId: string) {
  return agentCatalog
    .filter((entry) => entry.kind === "subagent")
    .filter((entry) => entry.callers.includes(callerId));
}

export function subagentPolicy(agentId: string): SubagentPolicy | undefined {
  const canonical = resolveAgentIdAlias(agentId);
  const entry = agentCatalog.find(
    (item) => item.kind === "subagent" && item.agent.id === canonical,
  );
  return entry && "policy" in entry ? entry.policy : undefined;
}
