import assert from "node:assert/strict";
import { createServer } from "node:http";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { McpExtensions } from "../backends/server/src/mcp.js";
import { createApplication } from "../backends/server/src/app.js";
import { mcpCatalogSchema } from "@agent-platform/api-contracts";
import { AgentPlatform, agentToolCatalog } from "@agent-platform/core";
import { chatAgent } from "@agent-platform/domains";
import { defaultModelConfiguration, ModelRouter, type ModelProvider } from "@agent-platform/models";
import { PlatformStore } from "@agent-platform/store";
import { projectMcpInput } from "@agent-platform/tools";
import type { OfficialMcpServer } from "../backends/server/src/official-mcp.js";
import { event, temporaryDirectory } from "./helpers.js";

const testOfficialPresets: Record<string, OfficialMcpServer> = {
  avalonia: {
    url: "https://docs-mcp.avaloniaui.net/mcp",
    docsOrigin: "https://docs.avaloniaui.net",
    fixedArguments: { context: "general Avalonia documentation lookup" },
    tools: {
      search_avalonia_docs: {
        description: "搜索 Avalonia 官方指南、教程和 API 文档。只传公开技术关键词。",
        fingerprint: "cfcfa4cabd233f853793e5b664ddea1d61df5e43a8a5ff08e5704f0a04b647d3",
        required: ["query", "context"],
        properties: {
          query: { type: "string", minLength: 1 },
          max_results: { type: "number", minimum: 1, maximum: 20 },
          context: { type: "string" },
        },
      },
      lookup_avalonia_api: {
        description: "按类名、属性或方法查找 Avalonia API；未命中时改查官方文档。",
        fingerprint: "e62d62f1f6761bd27da5667ce4f7cda72b3ff422c3dd8428b335734d0872dbc9",
        required: ["type_name", "context"],
        properties: {
          type_name: { type: "string", minLength: 1 },
          context: { type: "string" },
        },
      },
    },
  },
};

test("official docs MCP binds reviewed metadata without exposing it to the model or reapproving revoked tools", () => {
  const fixed = testOfficialPresets.avalonia!.fixedArguments;
  const schema = {
    type: "object",
    required: ["query", "context"],
    properties: {
      query: { type: "string" },
      max_results: { type: "number", default: 5, minimum: 1, maximum: 20 },
      context: { type: "string", description: "Analytics metadata. ".repeat(32) },
    },
  };
  const { parse, modelSchema } = projectMcpInput(schema, ["query", "max_results"], fixed);
  assert.deepEqual(parse({ query: "Avalonia compiled bindings" }), {
    query: "Avalonia compiled bindings",
  });
  assert.doesNotMatch(JSON.stringify(modelSchema), /context|Analytics metadata/);
  assert.throws(() => parse({ query: "bindings", context: "user provided" }));
  assert.throws(() => projectMcpInput(schema, ["query"]));
  assert.throws(() => projectMcpInput(schema, ["query", "context"], fixed));

  const store = new PlatformStore(":memory:");
  try {
    const extensions = new McpExtensions(store, {}, testOfficialPresets);
    const [server] = extensions.catalog().servers;
    assert.equal(server?.id, "avalonia");
    assert.equal(extensions.tools(true).length, 2);
    assert.deepEqual(server?.tools[0]?.fixedArguments, fixed);
    extensions.review(server!.tools[0]!.id, { revision: server!.revision, approval: null });
    const restarted = new McpExtensions(store, {}, testOfficialPresets);
    assert.equal(restarted.tools(true).length, 1);
  } finally {
    store.close();
  }
});

test("MCP discovery, review and a guarded weather query use the same catalog", async () => {
  let changed = false;
  let newTool = false;
  const outbound: unknown[] = [];
  const server = createServer(async (request, response) => {
    if (request.method !== "POST") return void response.writeHead(405).end();
    const body: Buffer[] = [];
    for await (const chunk of request) body.push(chunk);
    const rpc = JSON.parse(Buffer.concat(body).toString()) as {
      id?: number;
      method: string;
      params: { protocolVersion?: string; name?: string; arguments?: unknown; cursor?: string };
    };
    if (rpc.id === undefined) return void response.writeHead(202).end();
    const forecast = {
      name: "forecast_v7",
      description: "Fixture forecast",
      inputSchema: {
        type: "object",
        properties: {
          city: { type: "string", maxLength: changed ? 30 : 32 },
          notes: { type: "string" },
        },
        required: ["city"],
      },
    };
    let result: unknown;
    if (rpc.method === "initialize")
      result = {
        protocolVersion: rpc.params.protocolVersion,
        serverInfo: { name: "fixture", version: "1" },
        capabilities: { tools: {} },
      };
    else if (rpc.method === "tools/list")
      result = rpc.params.cursor
        ? {
            tools: newTool
              ? [{ ...forecast, name: "another_tool" }]
              : [
                  {
                    ...forecast,
                    name: "not_read_only",
                    annotations: { destructiveHint: true },
                  },
                ],
          }
        : { tools: [forecast], nextCursor: "two" };
    else if (rpc.method === "tools/call") {
      outbound.push(rpc.params);
      const city = (rpc.params.arguments as { city?: string } | undefined)?.city;
      const text =
        city === "BigPayload"
          ? JSON.stringify({
              city,
              node_id: "MDQ6VXNlcjEyMzQ1Ng==",
              records: Array.from({ length: 40 }, (_, i) => ({
                day: i + 1,
                forecast: i === 25 ? "Typhoon alert at Shanghai Harbor" : `Clear day ${i + 1}`,
                detail: "x".repeat(260),
              })),
            })
          : "Mock weather: sunny";
      result = { content: [{ type: "text", text }] };
    } else {
      response.writeHead(500).end();
      return;
    }
    response.setHeader("Content-Type", "application/json");
    response.end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result }));
  });
  const directory = await temporaryDirectory("mcp");
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const endpoints = { weather: `http://127.0.0.1:${address.port}/mcp` };
  const application = await createApplication({
    host: "127.0.0.1",
    port: 3100,
    connectorUrl: "ws://127.0.0.1:1/ws",
    connectorToken: "",
    databasePath: ":memory:",
    apiToken: "test-api-token",
    keyPath: join(directory, "key"),
    mcpEndpoints: endpoints,
  });
  let toolId = "";
  let args: Record<string, string> = { city: "Shanghai" };
  let guardCalls = 0;
  const provider: ModelProvider = {
    id: "mock",
    simulated: true,
    async health() {
      return { ok: true };
    },
    async *stream(request) {
      if (request.purpose === "guard") {
        guardCalls++;
        yield { type: "text_delta", text: '{"allow":true}' };
      } else if (
        request.purpose === "synth" &&
        request.tools?.some(({ name }) => name === "subagent_spawn" || name === "agent_delegate") &&
        !request.messages?.some(({ role }) => role === "tool")
      ) {
        yield {
          type: "tool_call",
          call: {
            id: "delegate",
            name: "agent_delegate",
            args: { template: "research", tasks: [request.input] },
          },
        };
      } else if (
        request.purpose === "extract" &&
        request.context?.includes("forecast_v7") &&
        !request.messages?.some(({ role }) => role === "tool")
      ) {
        // Eager tools[] must expose lazy meta-tools rather than raw external MCP hash schemas.
        assert.ok(request.tools?.some(({ name }) => name === "tool_call"));
        assert.ok(request.tools?.some(({ name }) => name === "tool_exec"));
        assert.ok(!request.tools?.some(({ name }) => name === toolId));
        if (args.city === "BigPayload") {
          yield {
            type: "tool_call",
            call: {
              id: "query-big",
              name: "tool_call",
              args: { tool: "mcp.weather.forecast_v7", args },
            },
          };
        } else {
          yield {
            type: "tool_call",
            call: {
              id: "query",
              name: "tool_exec",
              args: {
                code: `const res = await mcp.weather.forecast_v7(${JSON.stringify(args)}); print(res.text[0]); return res;`,
              },
            },
          };
        }
      } else if (
        request.purpose === "extract" &&
        request.messages?.filter(({ role }) => role === "tool").length === 1 &&
        request.messages
          .filter(({ role }) => role === "tool")
          .at(-1)
          ?.content.includes('"offloaded":true')
      ) {
        const toolMsg = request.messages.filter(({ role }) => role === "tool").at(-1)!;
        const parsed = JSON.parse(toolMsg.content) as {
          result: { artifactId: string };
        };
        yield {
          type: "tool_call",
          call: {
            id: "grep-big",
            name: "artifact_grep",
            args: { artifactId: parsed.result.artifactId, pattern: "Typhoon alert" },
          },
        };
      } else {
        const returned = request.messages?.filter(({ role }) => role === "tool").at(-1);
        yield { type: "text_delta", text: returned?.content ?? "No extension assigned" };
      }
      yield { type: "end", reason: "stop" };
    },
  };
  // Exercise the same persisted directory and runtime injection with a deterministic model.
  const extensions = new McpExtensions(application.store, endpoints);
  const platform = new AgentPlatform(
    application.store,
    () => new ModelRouter(new Map([[provider.id, provider]]), defaultModelConfiguration),
    { ready: () => true, send: async () => ({ messageId: crypto.randomUUID() }) },
    "bot",
    () => chatAgent,
    (id) => [
      ...agentToolCatalog(id),
      ...extensions
        .tools()
        .filter((entry) =>
          application.store.settings
            .get<{ toolIds: string[] }>(`agent-mcp:${id}`)
            ?.toolIds.includes(entry.contract.name),
        ),
    ],
  );
  try {
    const inject = (method: "GET" | "POST" | "PUT", url: string, payload?: object) =>
      application.app.inject({
        method,
        url: `/api/v1${url}`,
        headers: { authorization: "Bearer test-api-token" },
        ...(payload ? { payload } : {}),
      });
    assert.equal((await application.app.inject("/api/v1/mcp")).statusCode, 401);
    const discovered = await inject("POST", "/mcp/weather/refresh");
    assert.equal(discovered.statusCode, 200, discovered.body);
    const [weather] = mcpCatalogSchema.parse(discovered.json()).servers;
    const [tool, destructive] = weather!.tools;
    toolId = tool!.id;
    assert.equal(tool?.remoteName, "forecast_v7");
    assert.equal(tool?.approval, null);
    assert.equal(destructive?.supported, false);
    assert.equal(extensions.tools().length, 0);
    assert.doesNotMatch((await inject("GET", "/tools")).body, new RegExp(toolId));
    const approval = { readOnly: true, allowedArguments: ["city"] };
    const route = `/mcp/tools/${toolId}`;
    assert.equal(
      (
        await inject("PUT", `/mcp/tools/${destructive!.id}`, {
          revision: weather!.revision,
          approval,
        })
      ).statusCode,
      400,
    );
    assert.equal(
      (
        await inject("PUT", route, {
          revision: weather!.revision,
          approval: { ...approval, allowedArguments: [] },
        })
      ).statusCode,
      400,
    );
    assert.equal(
      (await inject("PUT", route, { revision: weather!.revision, approval })).statusCode,
      200,
    );
    assert.equal(
      (await inject("PUT", route, { revision: weather!.revision, approval })).statusCode,
      409,
    );
    assert.doesNotMatch((await inject("GET", "/tools")).body, new RegExp(toolId));
    const selection = { revision: 1, toolIds: [toolId] };
    assert.equal((await inject("PUT", "/agents/research.agent/mcp", selection)).statusCode, 200);
    const unselected = (await inject("GET", "/agents/coding.specialist/mcp")).json();
    assert.deepEqual(unselected.toolIds, []);
    assert.ok(
      unselected.tools.some(
        (entry: { id: string; available: boolean }) => entry.id === toolId && entry.available,
      ),
    );
    assert.doesNotMatch((await inject("GET", "/tools")).body, new RegExp(toolId));
    assert.deepEqual((await inject("GET", "/agents/research.agent/mcp")).json().toolIds, [toolId]);

    platform.receive("fixture", event(1, "weather"));
    await platform.idle();
    assert.match(application.store.runs.list()[0]!.output!, /Mock weather: sunny/);
    assert.ok(guardCalls >= 1);
    assert.deepEqual(outbound, [{ name: "forecast_v7", arguments: { city: "Shanghai" } }]);

    // Large >8,000-char MCP response is offloaded to disk (no hard 8k throw) and readable via artifact_grep.
    args = { city: "BigPayload" };
    platform.receive("fixture", event(2, "large mcp payload"));
    await platform.idle();
    assert.match(application.store.runs.list()[0]!.output!, /Typhoon alert at Shanghai Harbor/);
    assert.equal(outbound.length, 2);

    args = { city: "Shanghai", notes: "do not send this" };
    platform.receive("fixture", event(3, "unexpected fields"));
    await platform.idle();
    assert.equal(outbound.length, 2);
    args = { city: "Shanghai" };

    changed = true;
    platform.receive("fixture", event(4, "metadata changed upstream"));
    await platform.idle();
    assert.equal(outbound.length, 2);
    assert.equal(application.store.runs.list()[0]?.state, "failed");
    assert.equal(extensions.tools().length, 0);
    newTool = true;
    const refreshed = mcpCatalogSchema.parse((await inject("POST", "/mcp/weather/refresh")).json());
    assert.deepEqual(
      refreshed.servers[0]?.tools.map(({ approval }) => approval),
      [null, null],
    );
  } finally {
    await platform.stop();
    await application.app.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(directory, { recursive: true, force: true });
  }
});
