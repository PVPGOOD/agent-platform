import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import {
  AnthropicProvider,
  compilePromptCacheFrame,
  createCachedModelRequest,
  DeepSeekProvider,
  evaluateCacheAlerts,
  GoogleProvider,
  OpenAIProvider,
  OpenRouterProvider,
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

test("PromptCache framework compiles deterministic prefixes, attaches Anthropic cache_control & opaque OpenAI prompt_cache_key, and flags cache alerts", async () => {
  const multiTurnReq = createCachedModelRequest({
    modelId: "fixture-model",
    purpose: "synth",
    system: "Stable system instruction",
    input: "Current question",
    context: '{"time":"2026-12-17T21:00:00Z"}',
    volatileTail: "Focus on current speaker",
    activeUserIndex: 2,
    cacheScopeKey: "chat.main:secret-conv-id-123",
    maxOutputTokens: 256,
    messages: [
      { role: "user", content: "Turn 1 user" },
      { role: "assistant", content: "Turn 1 assistant" },
      { role: "user", content: "Turn 2 user" },
    ],
    tools: [
      { name: "z_tool", description: "z", inputSchema: { type: "object", properties: {} } },
      { name: "a_tool", description: "a", inputSchema: { type: "object", properties: {} } },
    ],
  });

  // 1. Frame determinism & zero raw scope leakage
  const frame = compilePromptCacheFrame(multiTurnReq);
  assert.deepEqual(
    frame.tools.map((t) => t.name),
    ["a_tool", "z_tool"],
  );
  assert.equal(frame.stableBoundaryIndex, 1);
  assert.equal(frame.dynamicTailIndex, 2);
  assert.ok(frame.promptCacheKey?.startsWith("ap_v1_"));
  assert.ok(!frame.promptCacheKey!.includes("secret-conv-id-123"));

  const followUpFrame = compilePromptCacheFrame({
    ...multiTurnReq,
    messages: [
      ...multiTurnReq.messages!,
      { role: "assistant", content: "", toolCalls: [{ id: "tool-1", name: "a_tool", args: {} }] },
      { role: "tool", name: "a_tool", toolCallId: "tool-1", content: "{}" },
      { role: "user", content: "Summarize the tool results." },
    ],
  });
  assert.deepEqual(followUpFrame.messages.slice(0, frame.messages.length), frame.messages);
  assert.equal(followUpFrame.stableBoundaryIndex, followUpFrame.messages.length - 2);

  // 2. Anthropic provider attaches ephemeral cache_control on system, last tool, and stable history boundary
  await fixture(
    [
      {
        type: "message_start",
        message: {
          id: "msg-cache",
          role: "assistant",
          usage: {
            input_tokens: 100,
            output_tokens: 0,
            cache_creation_input_tokens: 0,
            cache_read_input_tokens: 2000,
          },
        },
      },
      { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
      { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ok" } },
      { type: "content_block_stop", index: 0 },
      { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 4 } },
      { type: "message_stop" },
    ],
    async (url, bodies) => {
      await collect(
        new AnthropicProvider({ id: "test", apiKey: "fixture-key", baseUrl: url }),
        multiTurnReq,
      );
      const sent = bodies[0] as {
        system: { text: string; cache_control?: { type: string } }[];
        tools: { name: string; cache_control?: { type: string } }[];
        messages: { role: string; content: unknown }[];
      };
      assert.deepEqual(sent.system[0]?.cache_control, { type: "ephemeral" });
      assert.deepEqual(
        sent.tools.map((t) => t.name),
        ["a_tool", "z_tool"],
      );
      assert.equal(sent.tools[0]?.cache_control, undefined);
      assert.deepEqual(sent.tools[1]?.cache_control, { type: "ephemeral" });
      const stableBlocks = sent.messages[1]?.content as { cache_control?: { type: string } }[];
      assert.deepEqual(stableBlocks.at(-1)?.cache_control, { type: "ephemeral" });
      assert.match(String(sent.messages[2]?.content), /Turn guidance:\nFocus on current speaker/);
    },
  );

  // 3. OpenAI Responses sends opaque prompt_cache_key (never leaking raw scope) & sorted tools
  await fixture(
    [
      { type: "response.output_text.delta", delta: "ok" },
      {
        type: "response.completed",
        response: {
          id: "resp-cache",
          status: "completed",
          usage: {
            input_tokens: 2100,
            output_tokens: 10,
            input_tokens_details: { cached_tokens: 2000 },
          },
        },
      },
    ],
    async (url, bodies) => {
      await collect(
        new OpenAIProvider({ id: "test", apiKey: "fixture-key", baseUrl: url }),
        multiTurnReq,
      );
      const sent = bodies[0] as {
        prompt_cache_key?: string;
        tools?: { name: string }[];
      };
      assert.equal(sent.prompt_cache_key, frame.promptCacheKey);
      assert.ok(!JSON.stringify(sent.prompt_cache_key).includes("secret-conv-id-123"));
      assert.deepEqual(
        sent.tools?.map((t) => t.name),
        ["a_tool", "z_tool"],
      );
    },
  );

  // 4. Unified cache alert detector catches cache bust, low hit rate, background output bloat & heavy uncached spikes
  const alerts = evaluateCacheAlerts(
    [
      {
        agentId: "research.agent",
        runId: "r1",
        agentExecutionId: "worker-1",
        providerId: "p1",
        remoteModelId: "m1",
        input: 18_000,
        output: 400,
        cachedInput: 17_000,
      },
      {
        agentId: "research.agent",
        runId: "r1",
        agentExecutionId: "worker-1",
        providerId: "p1",
        remoteModelId: "m1",
        input: 18_500,
        output: 500,
        cachedInput: 2_000,
      },
      {
        agentId: "system.memory",
        runId: null,
        providerId: "p1",
        remoteModelId: "m1",
        input: 3_000,
        output: 1_800,
        cachedInput: 500,
      },
      {
        agentId: "system.memory",
        runId: null,
        providerId: "p1",
        remoteModelId: "m1",
        input: 3_000,
        output: 900,
        cachedInput: 600,
      },
    ],
    { minCacheHitRate: 0.6, maxScenarioTokens: 40_000 },
  );
  assert.ok(alerts.some((a) => a.code === "cache_bust" && a.severity === "critical"));
  assert.ok(alerts.some((a) => a.code === "cache_hit_low" && a.agentId === "system.memory"));
  assert.ok(
    alerts.some((a) => a.code === "background_output_bloat" && a.agentId === "system.memory"),
  );
  assert.ok(alerts.some((a) => a.code === "uncached_input_heavy"));

  // Short auxiliary calls (< minInputTokens) must not trigger false-positive cache_bust alerts
  const noFalseBust = evaluateCacheAlerts([
    {
      agentId: "system.memory",
      runId: null,
      agentExecutionId: "memory-1",
      providerId: "p1",
      remoteModelId: "m1",
      input: 3_200,
      output: 400,
      cachedInput: 2_048,
    },
    {
      agentId: "system.memory",
      runId: null,
      agentExecutionId: "memory-1",
      providerId: "p1",
      remoteModelId: "m1",
      input: 891,
      output: 180,
      cachedInput: 0,
    },
    {
      agentId: "system.memory",
      runId: null,
      agentExecutionId: "memory-1",
      providerId: "p1",
      remoteModelId: "m1",
      input: 3_700,
      output: 420,
      cachedInput: 2_048,
    },
  ]);
  assert.equal(
    noFalseBust.some((a) => a.code === "cache_bust"),
    false,
  );
  const sharedRun = {
    agentId: "research.agent",
    runId: "parallel",
    providerId: "p1",
    remoteModelId: "m1",
    input: 20_000,
    output: 400,
  };
  assert.ok(
    !evaluateCacheAlerts([
      { ...sharedRun, agentExecutionId: "worker-a", cachedInput: 18_000 },
      { ...sharedRun, agentExecutionId: "worker-b", cachedInput: 4_000 },
      { ...sharedRun, cachedInput: 1_000 },
      { ...sharedRun, agentExecutionId: "worker-a", cachedInput: 19_000 },
    ]).some(({ code }) => code === "cache_bust"),
  );
  // Single-step upstream replica miss that immediately rebounds on the next step is a warning, not critical prefix bust.
  const reboundAlerts = evaluateCacheAlerts([
    { ...sharedRun, agentExecutionId: "worker-r", cachedInput: 34_816 },
    { ...sharedRun, agentExecutionId: "worker-r", cachedInput: 4_480 },
    { ...sharedRun, agentExecutionId: "worker-r", cachedInput: 34_816 },
  ]);
  assert.ok(
    reboundAlerts.some((a) => a.code === "cache_bust" && a.severity === "warning"),
    "transient replica rebound should downgrade cache_bust alert to warning",
  );
});

const routerChunk = {
  id: "gen-test",
  object: "chat.completion.chunk",
  model: "fixture",
  created: 1700000000,
};
test("OpenRouter pins sessions, marks only stable blocks and distinguishes writes from reads", async () => {
  await fixture(
    (i) => [
      {
        ...routerChunk,
        choices: [{ index: 0, delta: { content: "ok" }, finish_reason: "stop" }],
        usage: {
          total_tokens: 5001,
          prompt_tokens: 5000,
          completion_tokens: 1,
          prompt_tokens_details: { cached_tokens: i ? 4000 : 0, cache_write_tokens: i ? 0 : 4000 },
        },
      },
    ],
    async (url, bodies) => {
      const options = { id: "router", apiKey: "fixture", baseUrl: url };
      const provider = new OpenRouterProvider(options);
      const input = createCachedModelRequest({
        ...request,
        modelId: "anthropic/claude-sonnet-4",
        cacheScopeKey: "private-conversation",
        messages: [
          { role: "user", content: "previous" },
          { role: "assistant", content: "answer" },
          { role: "user", content: "now" },
        ],
        volatileTail: "changing",
      });
      const cold = await collect(provider, input);
      const warm = await collect(provider, {
        ...input,
        cache: { ...input.cache, volatileTail: "changed" },
      });
      assert.deepEqual(
        cold.find((e) => e.type === "usage"),
        { type: "usage", input: 5000, output: 1, cachedInput: 0, cacheWrite: 4000 },
      );
      assert.deepEqual(
        warm.find((e) => e.type === "usage"),
        { type: "usage", input: 5000, output: 1, cachedInput: 4000, cacheWrite: 0 },
      );
      await collect(provider, {
        ...input,
        modelId: "qwen/qwen3-max",
        cache: { scopeKey: "different", volatileTail: "tail" },
      });
      await collect(provider, { ...input, modelId: "moonshotai/kimi-k2" });
      await collect(new OpenAIProvider(options, true), input);
      const sent = bodies as { session_id?: string; messages: { content: unknown }[] }[];
      assert.equal(sent[0]?.session_id, compilePromptCacheFrame(input).promptCacheKey);
      assert.match(sent[0]!.session_id!, /^ap_v1_[0-9a-f]{32}$/);
      assert.equal(sent[0]?.session_id, sent[1]?.session_id);
      assert.notEqual(sent[0]?.session_id, sent[2]?.session_id);
      for (const body of sent.slice(0, 3)) {
        assert.deepEqual(
          body.messages.map((m) => JSON.stringify(m.content).includes("cache_control")),
          [true, false, true, false, false],
        );
      }
      assert.ok(sent[3]?.session_id);
      assert.ok(!JSON.stringify(sent[3]).includes("cache_control"));
      assert.equal(sent[4]?.session_id, undefined);
      assert.ok(!JSON.stringify(sent[4]).includes("cache_control"));
      assert.ok(!JSON.stringify(sent).includes("private-conversation"));
    },
  );
});

test("OpenRouter Qwen4 keeps plain history across turns and reports the actual upstream separately", async () => {
  await fixture(
    [
      {
        ...routerChunk,
        openrouter_metadata: {
          attempt: 1,
          endpoints: {
            total: 1,
            available: [{ provider: "Example Cloud", selected: true, model: "fixture" }],
          },
          is_byok: false,
          region: null,
          requested: "fixture",
          strategy: "direct",
          summary: "fixture",
        },
        choices: [{ index: 0, delta: { content: "OK" }, finish_reason: "stop" }],
      },
      {
        ...routerChunk,
        choices: [],
        usage: {
          cost: 0.00042,
          total_tokens: 2301,
          prompt_tokens: 2300,
          completion_tokens: 1,
          prompt_tokens_details: { cached_tokens: 2048, cache_write_tokens: 128 },
        },
      },
    ],
    async (url, bodies) => {
      const provider = new OpenRouterProvider({ id: "router", apiKey: "fixture", baseUrl: url });
      const previous = [
        { role: "user", content: "one" },
        { role: "assistant", content: "OK" },
      ] as const;
      const input = createCachedModelRequest({
        ...request,
        modelId: "qwen/qwen4-35b-a3b",
        cacheScopeKey: "thread",
        messages: [...previous, { role: "user", content: "two" }],
        volatileTail: "turn 2",
      });
      const result = await collect(provider, input);
      assert.deepEqual(
        result.find((e) => e.type === "usage"),
        {
          type: "usage",
          input: 2300,
          output: 1,
          cachedInput: 2048,
          cacheWrite: 128,
          costUsd: 0.00042,
          upstreamProvider: "Example Cloud",
        },
      );
      await collect(provider, {
        ...input,
        cache: { ...input.cache, volatileTail: "turn 3" },
        messages: [
          ...input.messages!,
          { role: "assistant", content: "OK" },
          { role: "user", content: "three" },
        ],
      });
      await collect(provider, { ...input, modelId: "qwen/qwen3.5-plus-02-15" });
      const sent = bodies as { session_id: string; messages: unknown[] }[];
      assert.ok(sent[0]!.session_id);
      assert.equal(sent[0]!.session_id, sent[1]!.session_id);
      assert.deepEqual(sent[0]!.messages.slice(0, 3), sent[1]!.messages.slice(0, 3));
      assert.ok(!JSON.stringify(sent).includes("cache_control"));
    },
  );
});

test("OpenRouter sends per-model endpoint limits without overriding other models or leaking tool reasoning", async () => {
  const modelId = "qwen/qwen3-max";
  await fixture(
    (i) =>
      i
        ? [
            {
              ...routerChunk,
              choices: [{ index: 0, delta: { content: "ok" }, finish_reason: "stop" }],
            },
          ]
        : [
            {
              ...routerChunk,
              choices: [
                {
                  index: 0,
                  delta: {
                    reasoning: "thinking",
                    reasoning_details: [{ type: "reasoning.text", text: "thought", index: 0 }],
                    tool_calls: [
                      {
                        index: 0,
                        id: "call_1",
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
              ...routerChunk,
              choices: [
                {
                  index: 0,
                  delta: { tool_calls: [{ index: 0, function: { arguments: "3}" } }] },
                  finish_reason: "tool_calls",
                },
              ],
            },
          ],
    async (url, bodies) => {
      const provider = new OpenRouterProvider(
        { id: "router", apiKey: "fixture", baseUrl: url },
        {
          modelRoutes: [{ model: modelId, only: ["example/fp8", "other"] }],
          sessionAffinity: false,
          explicitCache: false,
          allowFallbacks: false,
          sort: "latency",
        },
      );
      const input = createCachedModelRequest({
        ...request,
        modelId,
        cacheScopeKey: "example",
        toolChoice: "required",
      });
      const events = await collect(provider, input);
      const call = events.find((e) => e.type === "tool_call")?.call;
      assert.deepEqual(call?.args, { a: 3 });
      assert.equal(events.at(-1)?.type, "end");
      const next: ModelRequest = {
        ...input,
        messages: [
          { role: "user", content: "test" },
          { role: "assistant", content: "", toolCalls: [call!] },
          { role: "tool", toolCallId: call!.id, name: call!.name, content: "3" },
        ],
      };
      await collect(provider, next);
      await collect(provider, { ...next, modelId: "qwen/qwen4-35b-a3b" });
      const sent = bodies as { provider: unknown; session_id?: string; messages: unknown[] }[];
      assert.deepEqual(sent[0]?.provider, {
        allow_fallbacks: false,
        only: ["example/fp8", "other"],
        sort: "latency",
      });
      assert.equal(sent[0]?.session_id, undefined);
      assert.ok(!JSON.stringify(sent[0]).includes("cache_control"));
      assert.ok(JSON.stringify(sent[1]).includes("reasoning_details"));
      assert.ok(!JSON.stringify(sent[2]).includes("reasoning_details"));
      assert.deepEqual(sent[2]?.provider, { allow_fallbacks: false, sort: "latency" });
    },
  );
});

test("A single OpenRouter upstream disables fallback only for its own model", async () => {
  await fixture(
    [{ ...routerChunk, choices: [{ index: 0, delta: { content: "ok" }, finish_reason: "stop" }] }],
    async (url, bodies) => {
      const model = "qwen/qwen4-35b-a3b";
      const p = new OpenRouterProvider(
        { id: "router", apiKey: "fixture", baseUrl: url },
        {
          modelRoutes: [{ model, only: ["inworld/us"] }],
          sessionAffinity: true,
          allowFallbacks: true,
          explicitCache: true,
          sort: "auto",
        },
      );
      await collect(p, { ...request, modelId: model });
      await collect(p, { ...request, modelId: "other" });
      const sent = bodies as { provider: unknown }[];
      assert.deepEqual(sent[0]?.provider, { only: ["inworld/us"], allow_fallbacks: false });
      assert.deepEqual(sent[1]?.provider, { allow_fallbacks: true });
    },
  );
});

test("OpenRouter separates an upstream 404 from a missing route without exposing metadata", async () => {
  let routed = true;
  const server = createServer((_req, res) => {
    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(
      JSON.stringify({
        error: {
          code: 404,
          message: routed ? "Provider returned error" : "No endpoints found",
          metadata: { provider_name: "Inworld", raw: "private" },
        },
      }),
    );
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const p = new OpenRouterProvider({
      id: "router",
      apiKey: "fixture",
      baseUrl: "http://127.0.0.1:" + address.port,
    });
    for (routed of [true, false]) {
      await assert.rejects(collect(p), (e: Error & { code?: string; status?: number }) => {
        assert.equal(e.status, 404);
        assert.equal(e.code, routed ? "OPENROUTER_UPSTREAM_404" : undefined);
        assert.doesNotMatch(String(e) + JSON.stringify(e), /private/);
        return true;
      });
    }
  } finally {
    server.closeAllConnections();
    server.close();
  }
});
