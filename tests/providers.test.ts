import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import {
  AnthropicProvider,
  GoogleProvider,
  OpenAIProvider,
  type ModelProvider,
  type ModelRequest,
  type ModelEvent,
} from "@agent-platform/models";

async function fixture(events: unknown[], work: (url: string, bodies: unknown[]) => Promise<void>) {
  const bodies: unknown[] = [];
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk as Buffer));
    bodies.push(JSON.parse(Buffer.concat(chunks).toString()) as unknown);
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    for (const event of events) {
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
      { id: "c", choices: [], usage: { prompt_tokens: 10, completion_tokens: 4 } },
    ],
    async (url, bodies) => {
      const provider = new OpenAIProvider(
        { id: "test", apiKey: "fixture-not-a-real-key", baseUrl: url },
        true,
      );
      const events = await collect(provider);
      const call = events.find((event) => event.type === "tool_call");
      assert.ok(call && call.type === "tool_call");
      assert.deepEqual(call.call.args, { a: 2 });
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
        response: { id: "resp-fixture", usage: { input_tokens: 8, output_tokens: 3 } },
      },
    ],
    async (url, bodies) => {
      const provider = new OpenAIProvider({
        id: "test",
        apiKey: "fixture-not-a-real-key",
        baseUrl: url,
      });
      const events = await collect(provider);
      const call = events.find((event) => event.type === "tool_call");
      assert.ok(call && call.type === "tool_call");
      assert.equal(call.call.providerMetadata?.openaiResponseId, "resp-fixture");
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
        message: { id: "msg1", role: "assistant", usage: { input_tokens: 12, output_tokens: 0 } },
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
    async (url) => {
      const events = await collect(
        new AnthropicProvider({ id: "test", apiKey: "fixture-not-a-real-key", baseUrl: url }),
      );
      assert.ok(events.some((event) => event.type === "tool_call" && event.call.id === "t1"));
      assert.ok(
        events.some((event) => event.type === "usage" && event.input === 12 && event.output === 5),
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
        usageMetadata: { promptTokenCount: 9, candidatesTokenCount: 4 },
      },
    ],
    async (url, bodies) => {
      const provider = new GoogleProvider({
        id: "test",
        apiKey: "fixture-not-a-real-key",
        baseUrl: url,
      });
      const events = await collect(provider);
      const call = events.find((event) => event.type === "tool_call");
      assert.ok(call && call.type === "tool_call");
      assert.equal(call.call.providerMetadata?.googleThoughtSignature, "fixture-signature");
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
