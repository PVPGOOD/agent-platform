import { chatAgent } from "./chat/agent.js";
import type { AgentDefinition } from "./contracts.js";
import { memoryAgent } from "./memory/index.js";
import { loadSystemSkillContent } from "./skills.js";
import { codingAgent, researchAgent } from "./specialists.js";

export interface SubagentPolicy {
  readonly allowWriteTools?: readonly string[];
  readonly allowedToolCategories?: readonly ("research" | "sandbox" | "external")[];
  readonly defaultToolCategories?: readonly ("research" | "sandbox")[];
  readonly requiredToolCategory?: "research" | "sandbox";
  readonly requiresAssignedMcp?: boolean;
  readonly unavailableGap?: string;
  readonly archiveAssignedResults?: boolean;
}

export const chatAgentRegistration = {
  agent: chatAgent,
  configuration: {
    name: "对话主 Agent",
    description: "维护 256k 连续语境、记忆与人设表达；按需派发深度调研或沙箱编程。",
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
    agent: researchAgent,
    template: "research",
    callers: [chatAgent.id],
    policy: {
      allowedToolCategories: ["research", "sandbox", "external"],
      defaultToolCategories: ["research"],
      requiresAssignedMcp: true,
      archiveAssignedResults: true,
      unavailableGap:
        "深度调研子 Agent（research.agent）尚未启用或分配联网搜索 / 网页抓取 / 资讯 / GitHub MCP 工具",
    } as SubagentPolicy,
    configuration: {
      name: "深度调研（Research）",
      description:
        "承接全部联网搜索、网页抓取、社区思路检索、资讯与 GitHub 只读调研，支持多路并发并将结果全量落盘到本地研究库供二次检索。",
    },
  },
  {
    kind: "subagent",
    agent: codingAgent,
    template: "coding",
    callers: [chatAgent.id],
    policy: {
      allowWriteTools: [
        "sandbox_extract_archive",
        "sandbox_git_pr",
        "sandbox_exec",
        "sandbox_host_exec",
      ],
      allowedToolCategories: ["sandbox"],
      defaultToolCategories: ["sandbox"],
      requiredToolCategory: "sandbox",
      unavailableGap: "工作区编程子 Agent（coding.specialist）尚未启用工作区/沙箱 MCP 工具",
    } as SubagentPolicy,
    configuration: {
      name: "工作区与沙箱编程（Coding）",
      description:
        "在宿主机受控工作目录（免 Docker）或隔离 Alpine 容器中拉取/同步 GitHub 仓库、分析拓扑/AST/近期 diff 与提交时间、修改代码、跑测试（宿主 exec 与容器 exec 均仅 owner）并创建 GitHub PR。",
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
  const entry = agentCatalog.find((item) => item.kind === "subagent" && item.agent.id === agentId);
  return entry && "policy" in entry ? entry.policy : undefined;
}
