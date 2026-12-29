import { setTimeout } from "node:timers/promises";
import type { ModelEvent, ModelProvider, ModelRequest, ModelToolCall } from "../contracts.js";

export class MockProvider implements ModelProvider {
  readonly id = "mock";
  readonly simulated = true;
  constructor(
    private readonly delayMs = 30,
    private readonly respond?: (request: ModelRequest) => string,
  ) {}
  async health(): Promise<{ ok: boolean }> {
    return { ok: true };
  }
  async *stream(request: ModelRequest, signal: AbortSignal): AsyncIterable<ModelEvent> {
    signal.throwIfAborted();
    yield { type: "start", requestId: crypto.randomUUID(), at: Date.now() };
    await setTimeout(this.delayMs, undefined, { signal });
    yield { type: "first_token", at: Date.now() };
    const tools = request.tools?.map((tool) => tool.name) ?? [];
    const results = request.messages?.filter((message) => message.role === "tool") ?? [];
    let call: ModelToolCall | undefined;
    if (!this.respond && !results.length && request.purpose !== "guard") {
      const calculation = request.input.match(
        /(-?\d+(?:\.\d+)?)\s*([+\-*/×÷])\s*(-?\d+(?:\.\d+)?)/,
      );
      if (calculation && tools.includes("math_calculate"))
        call = {
          id: crypto.randomUUID(),
          name: "math_calculate",
          args: {
            a: Number(calculation[1]),
            b: Number(calculation[3]),
            operation: (
              {
                "+": "add",
                "-": "subtract",
                "*": "multiply",
                "/": "divide",
                "×": "multiply",
                "÷": "divide",
              } as Record<string, string>
            )[calculation[2]!],
          },
        };
      else if (
        /派发|子\s*agent|subagent|分工/i.test(request.input) &&
        (tools.includes("subagent_spawn") || tools.includes("agent_delegate"))
      )
        call = tools.includes("subagent_spawn")
          ? {
              id: crypto.randomUUID(),
              name: "subagent_spawn",
              args: {
                tier: "fast",
                mode: "sync",
                tasks: [
                  `根据以下用户资料调研目标，不增加外部事实：${request.input}`,
                  `根据以下用户资料列出未决问题，不增加外部事实：${request.input}`,
                ],
              },
            }
          : {
              id: crypto.randomUUID(),
              name: "agent_delegate",
              args: {
                template: "research",
                tasks: [
                  `根据以下用户资料调研目标，不增加外部事实：${request.input}`,
                  `根据以下用户资料列出未决问题，不增加外部事实：${request.input}`,
                ],
              },
            };
      else if (
        /历史|之前|上一条|刚才|记得/.test(request.input) &&
        tools.includes("conversation_read")
      )
        call = { id: crypto.randomUUID(), name: "conversation_read", args: { limit: 10 } };
    }
    if (call) {
      yield { type: "tool_call", call };
      yield {
        type: "usage",
        input: Math.ceil(request.input.length / 2),
        output: Math.ceil(JSON.stringify(call).length / 2),
      };
      yield { type: "end", reason: "tool_use" };
      return;
    }
    const text = this.respond
      ? this.respond(request)
      : request.purpose === "guard"
        ? '{"allow":true}'
        : request.purpose === "memory"
          ? '{"items":[]}'
          : results.length
            ? `【Mock 回复】以下工具结果来自本次真实执行，模型解释为 mock：\n${results.map((result) => result.content).join("\n")}`
            : request.purpose === "extract"
              ? `【Mock 调研员】已读取独立派单：${request.input}`
              : `【Mock 回复】收到：${request.input}\n\n本次使用脚本化模型。历史来自当前连接器会话，可继续对话；工具与派发记录只在实际执行后产生。`;
    for (const chunk of text.match(/.{1,24}/gs) ?? []) {
      signal.throwIfAborted();
      yield { type: "text_delta", text: chunk };
    }
    yield {
      type: "usage",
      input: Math.ceil(request.input.length / 2),
      output: Math.ceil(text.length / 2),
    };
    yield { type: "end", reason: "stop" };
  }
}
