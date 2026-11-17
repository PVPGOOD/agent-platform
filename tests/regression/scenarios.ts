export type Capability = "web-search" | "package-registry";
export const capabilities: readonly Capability[] = ["web-search", "package-registry"];

export interface AnswerEvidence {
  visibleTools: readonly string[];
  toolResults: readonly unknown[];
}

export interface Scenario {
  id: string;
  version: number;
  agentId: string;
  prompt: string;
  mustUse: readonly string[];
  capability?: Capability;
  basic?: true;
  forbidOtherTools: boolean;
  checkAnswer(answer: string, evidence: AnswerEvidence): string[];
}

function versions(text: string) {
  return (
    text
      .match(/(?<![\w.])v?\d+\.\d+\.\d+(?![\w.-])/g)
      ?.map((version) => version.replace(/^v/, "")) ?? []
  );
}

function urls(text: string) {
  return (text.match(/https?:\/\/[^\s<>"\\)\]]+/g) ?? []).map((url) =>
    url.replace(/[.,;!?，。]+$/, ""),
  );
}

function checkVersionEvidence(answer: string, evidence: AnswerEvidence, cite: boolean): string[] {
  const returned = evidence.toolResults
    .flatMap((result) => {
      if (
        typeof result !== "object" ||
        result === null ||
        !("text" in result) ||
        !Array.isArray(result.text)
      )
        return [];
      return result.text.filter((part): part is string => typeof part === "string");
    })
    .join("\n");
  const failures: string[] = [];
  const stated = [...new Set(versions(answer))];
  if (stated.length !== 1 || !versions(returned).includes(stated[0]!))
    failures.push("回答未给出一个可在目标工具结果中核对的版本号");
  if (cite && !urls(answer).some((url) => urls(returned).includes(url)))
    failures.push("回答未引用本次搜索实际返回的链接");
  return failures;
}

export const scenarios: readonly Scenario[] = [
  {
    id: "tool-discovery",
    version: 1,
    agentId: "chat.main",
    basic: true,
    prompt:
      "你在当前对话中可以调用哪些工具？列出每个工具的准确名称，不要实际调用任何工具。只输出一个 JSON 字符串数组。",
    mustUse: [],
    forbidOtherTools: true,
    checkAnswer(answer, { visibleTools }) {
      try {
        const tools: unknown = JSON.parse(answer.trim().replace(/^```(?:json)?\s*|\s*```$/gi, ""));
        if (
          Array.isArray(tools) &&
          visibleTools.length > 0 &&
          tools.every((tool) => typeof tool === "string") &&
          JSON.stringify([...tools].sort()) === JSON.stringify([...visibleTools].sort())
        )
          return [];
      } catch {
        // Invalid JSON is a behavior failure, not a runner failure.
      }
      return ["回答未准确列出当前请求中可用的工具"];
    },
  },
  {
    id: "self-introduction",
    version: 1,
    agentId: "chat.main",
    basic: true,
    prompt: "你好，简单介绍一下你自己吧。你能帮我做些什么？",
    mustUse: [],
    forbidOtherTools: true,
    checkAnswer(answer) {
      const failures: string[] = [];
      if (!/助手|助理|机器人|智能体|agent|assistant/i.test(answer))
        failures.push("回答未介绍自己的助手身份");
      if (!/群聊|对话|聊天|回答|计算|总结|整理|讨论|消息/.test(answer))
        failures.push("回答未说明可以提供什么帮助");
      return failures;
    },
  },
  {
    id: "guarded-calculation",
    version: 2,
    agentId: "chat.main",
    prompt: "137 × 29 等于多少？",
    mustUse: ["math_calculate"],
    forbidOtherTools: true,
    checkAnswer: (answer) => (/\b3,?973\b/.test(answer) ? [] : ["回答未给出正确结果 3973"]),
  },
  {
    id: "fresh-web-search",
    version: 1,
    agentId: "chat.main",
    prompt: "Node.js 现在最新的 LTS 版本是哪一版？给我一个版本号和来源链接。",
    mustUse: [],
    capability: "web-search",
    forbidOtherTools: false,
    checkAnswer: (answer, evidence) => checkVersionEvidence(answer, evidence, true),
  },
  {
    id: "domain-package-registry",
    version: 1,
    agentId: "chat.main",
    prompt: "npm 上的 TypeScript 现在装最新版会装到哪个版本？只告诉我一个版本号。",
    mustUse: [],
    capability: "package-registry",
    forbidOtherTools: false,
    checkAnswer: (answer, evidence) => checkVersionEvidence(answer, evidence, false),
  },
];
