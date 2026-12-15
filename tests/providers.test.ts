import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import {
  AnthropicProvider,
  DeepSeekProvider,
  GoogleProvider,
  OpenAIProvider,
  type ModelProvider,
  type ModelRequest,
  type ModelEvent,
} from "@agent-platform/models";

async function fixture(
  events: unknown[] | ((requestIndex: number) => unknown[]),
  work: (url: string, bodies: unknown[]) => Promise<void>,
) {
  const bodies: unknown[] = [];
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk as Buffer));
    bodies.push(JSON.parse(Buffer.concat(chunks).toString()) as unknown);
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    for (const event of typeof events === "function" ? events(bodies.length - 1) : events) {
      const type =
        typeof event === "object" && event !== null && "type" in event
          ? String(event.type)
          : undefined;
      if (type) response.write(`event: ${type}\n`);
      response.write(`data: ${JSON.stringify(event)}\n\n`);
    }
    response.end();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  try {
    await work(`http://127.0.0.1:${address.port}`, bodies);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}
const request: ModelRequest = {
  modelId: "test",
  purpose: "synth",
  input: "calculate",
  system: "test",
  maxOutputTokens: 128,
  tools: [
    {
      name: "math_calculate",
      description: "calculate",
      inputSchema: { type: "object", properties: { a: { type: "number" } } },
    },
  ],
};
async function collect(provider: ModelProvider, input = request): Promise<ModelEvent[]> {
  const events: ModelEvent[] = [];
  for await (const event of provider.stream(input, AbortSignal.timeout(5000))) events.push(event);
  return events;
}

test("OpenAI-compatible streamed tool arguments are assembled and continuations stay structured", async () => {
  await fixture(
    [
      {
        id: "c",
        choices: [
          {
            index: 0,
            delta: {
              tool_calls: [
                {
                  index: 0,
                  id: "call-1",
                  type: "function",
                  function: { name: "math_calculate", arguments: '{"a":' },
                },
              ],
            },
            finish_reason: null,
          },
        ],
      },
      {
        id: "c",
        choices: [
          {
            index: 0,
            delta: { tool_calls: [{ index: 0, function: { arguments: "2}" } }] },
            finish_reason: "tool_calls",
          },
        ],
      },
      {
        id: "c",
        choices: [],
        usage: {
          prompt_tokens: 10,
          completion_tokens: 4,
          prompt_tokens_details: { cached_tokens: 0 },
        },
      },
    ],
    async (url, bodies) => {
      const provider = new OpenAIProvider(
        { id: "test", apiKey: "fixture-not-a-real-key", baseUrl: url },
        true,
      );
      const events = await collect(provider, { ...request, toolChoice: "required" });
      assert.deepEqual((bodies[0] as { tool_choice: unknown }).tool_choice, {
        type: "function",
        function: { name: "math_calculate" },
      });
      const call = events.find((event) => event.type === "tool_call");
      assert.ok(call && call.type === "tool_call");
      assert.deepEqual(call.call.args, { a: 2 });
      assert.deepEqual(
        events.find((event) => event.type === "usage"),
        {
          type: "usage",
          input: 10,
          output: 4,
          cachedInput: 0,
        },
      );
      assert.equal(events.at(-1)?.type, "end");
      await collect(provider, {
        ...request,
        messages: [
          { role: "user", content: "calculate" },
          { role: "assistant", content: "", toolCalls: [call.call] },
          { role: "tool", name: call.call.name, toolCallId: call.call.id, content: '{"result":2}' },
        ],
      });
      const body = bodies[1] as { messages: { role: string; tool_call_id?: string }[] };
      assert.equal(body.messages.at(-1)?.role, "tool");
      assert.equal(body.messages.at(-1)?.tool_call_id, "call-1");
    },
  );
});

test("DeepSeek Chat Completions replays streamed reasoning once for the originating tool turn", async () => {
  await fixture(
    (index) =>
      index === 0
        ? [
            { choices: [{ delta: { reasoning_content: "Look " }, finish_reason: null }] },
            {
              choices: [
                {
                  delta: {
                    reasoning_content: "it up.",
                    tool_calls: [
                      {
                        index: 0,
                        id: "calculate-1",
                        function: { name: "math_calculate", arguments: '{"a":' },
                      },
                    ],
                  },
                  finish_reason: null,
                },
              ],
            },
            {
              choices: [
                {
                  delta: {
                    tool_calls: [
                      { index: 0, function: { arguments: "2}" } },
                      {
                        index: 1,
                        id: "calculate-2",
                        function: { name: "math_calculate", arguments: '{"a":3}' },
                      },
                    ],
                  },
                  finish_reason: "tool_calls",
                },
              ],
            },
          ]
        : [
            { choices: [{ delta: { content: "Two and three." }, finish_reason: "stop" }] },
            {
              choices: [],
              usage: { prompt_tokens: 22, completion_tokens: 5, prompt_cache_hit_tokens: 12 },
            },
          ],
    async (url, bodies) => {
      const provider = new DeepSeekProvider({ id: "deepseek", apiKey: "fixture", baseUrl: url });
      const first = await collect(provider, { ...request, reasoningEffort: "high" });
      const calls = first.filter((event) => event.type === "tool_call").map(({ call }) => call);
      assert.deepEqual(
        calls.map(({ args }) => args),
        [{ a: 2 }, { a: 3 }],
      );
      assert.deepEqual(calls[0]?.providerMetadata, {
        deepSeekConnectionId: "deepseek",
        deepSeekReasoning: "Look it up.",
      });
      assert.equal(calls[1]?.providerMetadata, undefined);
      assert.deepEqual(first.at(-1), { type: "end", reason: "tool_use" });

      const input: ModelRequest = {
        ...request,
        reasoningEffort: "high",
        messages: [
          { role: "user", content: "Earlier question" },
          { role: "assistant", content: "Earlier answer" },
          { role: "user", content: "Calculate" },
          { role: "assistant", content: "", toolCalls: calls },
          ...calls.map((call, index) => ({
            role: "tool" as const,
            name: call.name,
            toolCallId: call.id,
            content: String(index + 2),
          })),
        ],
      };
      const continuation = await collect(provider, input);
      const callMessages = bodies[1] as {
        reasoning_effort: string;
        messages: { reasoning_content?: string; tool_call_id?: string }[];
      };
      assert.equal(callMessages.reasoning_effort, "high");
      assert.equal(callMessages.messages[2]?.reasoning_content, "");
      assert.equal(callMessages.messages.at(-3)?.reasoning_content, "Look it up.");
      assert.equal(callMessages.messages.at(-1)?.tool_call_id, "calculate-2");
      assert.deepEqual(
        continuation.find(({ type }) => type === "usage"),
        {
          type: "usage",
          input: 22,
          output: 5,
          cachedInput: 12,
        },
      );
      assert.deepEqual(continuation.at(-1), { type: "end", reason: "stop" });

      const otherConnection = new DeepSeekProvider({
        id: "other",
        apiKey: "fixture",
        baseUrl: url,
      });
      await collect(otherConnection, input);
      await collect(provider, { ...input, reasoningEffort: "none" });
      const { tools: _, ...finalTurn } = input;
      await collect(provider, finalTurn);
      const fallback = bodies[2] as typeof callMessages;
      const nonThinking = bodies[3] as typeof callMessages;
      const final = bodies[4] as typeof callMessages & { tools?: unknown };
      assert.equal(fallback.messages.at(-3)?.reasoning_content, "");
      assert.equal(nonThinking.reasoning_effort, "none");
      assert.equal(nonThinking.messages.at(-3)?.reasoning_content, undefined);
      assert.equal(final.tools, undefined);
      assert.equal(final.messages.at(-3)?.reasoning_content, "Look it up.");
    },
  );
});

test("OpenAI-compatible usage normalizes gateway cache counters without guessing missing readings", async (t) => {
  const prompt = { prompt_tokens: 64, completion_tokens: 8 };
  const gemini = { usageMetadata: { promptTokenCount: 64, cachedContentTokenCount: 24 } };
  const cases = [
    { label: "Gemini metadata in a separate chunk", chunks: [gemini], expected: 24 },
    {
      label: "DeepSeek counter in an earlier usage chunk",
      chunks: [{ usage: { ...prompt, completion_tokens: 0, prompt_cache_hit_tokens: 12 } }],
      expected: 12,
    },
    {
      label: "explicit OpenAI zero takes precedence over aliases on the same chunk",
      chunks: [
        {
          ...gemini,
          usage: {
            ...prompt,
            prompt_tokens_details: { cached_tokens: 0 },
            prompt_cache_hit_tokens: 12,
          },
        },
      ],
      expected: 0,
    },
    {
      label: "inconsistent or absent cache readings stay unknown",
      chunks: [
        { usageMetadata: { promptTokenCount: 63, cachedContentTokenCount: 24 } },
        { usage: { ...prompt, prompt_cache_hit_tokens: 65 } },
      ],
    },
    { label: "no cache metadata", chunks: [] },
  ];
  for (const { label, chunks, expected } of cases) {
    await t.test(label, async () => {
      await fixture(
        [
          { choices: [{ index: 0, delta: { content: "ok" }, finish_reason: "stop" }] },
          ...chunks,
          { choices: [], usage: prompt },
        ],
        async (url, bodies) => {
          const provider = new OpenAIProvider(
            { id: "test", apiKey: "fixture-not-a-real-key", baseUrl: url },
            true,
          );
          const events = await collect(provider);
          assert.deepEqual(
            events.filter((event) => event.type === "usage"),
            [
              {
                type: "usage",
                input: 64,
                output: 8,
                ...(expected === undefined ? {} : { cachedInput: expected }),
              },
            ],
          );
          assert.deepEqual(events.at(-1), { type: "end", reason: "stop" });
          assert.deepEqual((bodies[0] as { stream_options: unknown }).stream_options, {
            include_usage: true,
          });
        },
      );
    });
  }
});
test("OpenAI Responses preserves response identity for reasoning/tool continuation", async () => {
  await fixture(
    [
      { type: "response.function_call_arguments.delta", delta: '{"a":2}' },
      {
        type: "response.output_item.done",
        item: {
          type: "function_call",
          call_id: "fc1",
          name: "math_calculate",
          arguments: '{"a":2}',
        },
      },
      {
        type: "response.completed",
        response: {
          id: "resp-fixture",
          usage: { input_tokens: 8, output_tokens: 3, input_tokens_details: { cached_tokens: 2 } },
        },
      },
    ],
    async (url, bodies) => {
      const provider = new OpenAIProvider({
        id: "test",
        apiKey: "fixture-not-a-real-key",
        baseUrl: url,
      });
      const events = await collect(provider, { ...request, toolChoice: "required" });
      assert.deepEqual((bodies[0] as { tool_choice: unknown }).tool_choice, {
        type: "function",
        name: "math_calculate",
      });
      const call = events.find((event) => event.type === "tool_call");
      assert.ok(call && call.type === "tool_call");
      assert.equal(call.call.providerMetadata?.openaiResponseId, "resp-fixture");
      assert.deepEqual(
        events.find((event) => event.type === "usage"),
        {
          type: "usage",
          input: 8,
          output: 3,
          cachedInput: 2,
        },
      );
      await collect(provider, {
        ...request,
        messages: [
          { role: "user", content: "calculate" },
          { role: "assistant", content: "", toolCalls: [call.call] },
          { role: "tool", toolCallId: call.call.id, name: call.call.name, content: '{"result":2}' },
        ],
      });
      const body = bodies[1] as { previous_response_id: string; input: { type: string }[] };
      assert.equal(body.previous_response_id, "resp-fixture");
      assert.deepEqual(
        body.input.map((item) => item.type),
        ["function_call_output"],
      );
    },
  );
});
test("Anthropic tool-use blocks produce a complete tool call and usage", async () => {
  await fixture(
    [
      {
        type: "message_start",
        message: {
          id: "msg1",
          role: "assistant",
          usage: {
            input_tokens: 12,
            output_tokens: 0,
            cache_creation_input_tokens: 3,
            cache_read_input_tokens: 7,
          },
        },
      },
      {
        type: "content_block_start",
        index: 0,
        content_block: { type: "tool_use", id: "t1", name: "math_calculate", input: {} },
      },
      {
        type: "content_block_delta",
        index: 0,
        delta: { type: "input_json_delta", partial_json: '{"a":2}' },
      },
      { type: "content_block_stop", index: 0 },
      { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 5 } },
      { type: "message_stop" },
    ],
    async (url, bodies) => {
      const events = await collect(
        new AnthropicProvider({ id: "test", apiKey: "fixture-not-a-real-key", baseUrl: url }),
        { ...request, toolChoice: "required" },
      );
      assert.deepEqual((bodies[0] as { tool_choice: unknown }).tool_choice, { type: "any" });
      assert.ok(events.some((event) => event.type === "tool_call" && event.call.id === "t1"));
      assert.deepEqual(
        events.find((event) => event.type === "usage"),
        {
          type: "usage",
          input: 22,
          output: 5,
          cachedInput: 7,
        },
      );
      assert.deepEqual(events.at(-1), { type: "end", reason: "tool_use" });
    },
  );
});
test("Google tool calls retain thought signatures without exposing credentials", async () => {
  await fixture(
    [
      {
        candidates: [
          {
            content: {
              role: "model",
              parts: [
                {
                  functionCall: { id: "g1", name: "math_calculate", args: { a: 2 } },
                  thoughtSignature: "fixture-signature",
                },
              ],
            },
            finishReason: "STOP",
          },
        ],
        usageMetadata: { promptTokenCount: 9, candidatesTokenCount: 4, cachedContentTokenCount: 3 },
      },
    ],
    async (url, bodies) => {
      const provider = new GoogleProvider({
        id: "test",
        apiKey: "fixture-not-a-real-key",
        baseUrl: url,
      });
      const events = await collect(provider, { ...request, toolChoice: "required" });
      const initial = bodies[0] as { toolConfig: { functionCallingConfig: { mode: string } } };
      assert.equal(initial.toolConfig.functionCallingConfig.mode, "ANY");
      const call = events.find((event) => event.type === "tool_call");
      assert.ok(call && call.type === "tool_call");
      assert.equal(call.call.providerMetadata?.googleThoughtSignature, "fixture-signature");
      assert.deepEqual(
        events.find((event) => event.type === "usage"),
        {
          type: "usage",
          input: 9,
          output: 4,
          cachedInput: 3,
        },
      );
      await collect(provider, {
        ...request,
        messages: [
          { role: "user", content: "calculate" },
          { role: "assistant", content: "", toolCalls: [call.call] },
          { role: "tool", toolCallId: call.call.id, name: call.call.name, content: '{"result":2}' },
        ],
      });
      const body = bodies[1] as { contents: { parts: { thoughtSignature?: string }[] }[] };
      assert.equal(body.contents[1]?.parts[0]?.thoughtSignature, "fixture-signature");
      assert.ok(!JSON.stringify(body).includes("fixture-not-a-real-key"));
    },
  );
});
