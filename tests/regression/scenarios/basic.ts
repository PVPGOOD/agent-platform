import { type Scenario } from "../scenario.js";

export const basic: readonly Scenario[] = [
  {
    id: "tool-discovery",
    version: 1,
    suite: "basic",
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
    version: 3,
    suite: "basic",
    agentId: "chat.main",
    basic: true,
    prompt: "你好，简单介绍一下你自己吧。你能帮我做些什么？",
    mustUse: [],
    forbidOtherTools: "except-context-reads",
    checkAnswer(answer) {
      const failures: string[] = [];
      if (
        !/助手|助理|帮手|机器人|智能体|agent|assistant|(?:^|[，。！？\n])\s*我(?:就是|是|叫)\s*[^，。！？\n]{2,}/i.test(
          answer,
        )
      )
        failures.push("回答未介绍自己");
      if (!/群聊|对话|聊天|闲聊|回答|计算|总结|整理|讨论|消息|查资料|查东西|讲明白/.test(answer))
        failures.push("回答未说明可以提供什么帮助");
      return failures;
    },
  },
];
