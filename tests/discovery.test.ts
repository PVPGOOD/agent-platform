import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import {
  compareModelRelease,
  isFastModel,
  modelGroup,
  providerProbeSchema,
} from "@agent-platform/api-contracts";
import { ProviderDiscovery } from "../backends/server/src/provider-discovery.js";

test("official DeepSeek discovery verifies a key with the models endpoint and handles rejection", async () => {
  let status = 200;
  const discovery = new ProviderDiscovery(async (url, init) => {
    if (
      String(url).startsWith("https://models.loveloli.de/") ||
      String(url).startsWith("https://models.dev/")
    )
      return new Response(null, { status: 503 });
    assert.equal(String(url), "https://api.deepseek.com/models");
    assert.equal(new Headers(init?.headers).get("authorization"), "Bearer fixture-key");
    return Response.json({ data: [{ id: "deepseek-flash" }] }, { status });
  });
  const input = providerProbeSchema.parse({
    adapter: "deepseek",
    apiKey: "fixture-key",
    includeModels: false,
  });
  const accepted = await discovery.probe(input);
  assert.equal(accepted.gateway, undefined);
  assert.equal(accepted.models, undefined);
  const result = await discovery.probe({ ...input, includeModels: true });
  assert.deepEqual(
    result.models?.map(({ remoteModelId }) => remoteModelId),
    ["deepseek-flash"],
  );
  assert.equal(result.models?.[0]?.contextWindow, 1_000_000);
  assert.equal(result.catalogAvailable, false);
  assert.equal(result.catalogSource, "unavailable");
  assert.ok(result.catalogWarning?.includes("公共模型目录获取失败"));
  assert.equal(modelGroup(result.models![0]!), "DeepSeek");
  status = 401;
  await assert.rejects(() => discovery.probe(input), { code: "PROVIDER_KEY_REJECTED" });
  status = 429;
  await assert.rejects(() => discovery.probe(input), { code: "PROVIDER_RATE_LIMITED" });
});

test("compatible gateway discovery uses the model list and enriches only returned IDs", async (t) => {
  const requests: Array<{
    path: string | undefined;
    method: string | undefined;
    authorization: string | undefined;
  }> = [];
  const app = createServer((request, response) => {
    requests.push({
      path: request.url,
      method: request.method,
      authorization: request.headers.authorization,
    });
    if (request.url === "/api/v1/settings/public") {
      response.setHeader("Content-Type", "application/json");
      response.end(
        JSON.stringify({
          code: 0,
          data: { site_name: "Fixture", api_base_url: "", registration_enabled: false },
        }),
      );
    } else if (request.url === "/catalog") {
      response.end(
        JSON.stringify({
          "openai/gpt-6-astra-fast": {
            id: "openai/gpt-6-astra-fast",
            name: "GPT Fast",
            tool_call: true,
            modalities: { input: ["text", "image"] },
            limit: { context: 400000 },
            release_date: "2026-09-03",
            last_updated: "2026-10-04",
          },
          "anthropic/claude-missing": { id: "anthropic/claude-missing", name: "Not in gateway" },
        }),
      );
    } else if (request.url === "/v1/models") {
      response.end(
        JSON.stringify({
          data: [
            { id: "gpt-6-astra-fast" },
            { id: "custom/gemini-test" },
            { id: "gpt-6-astra-fast" },
          ],
        }),
      );
    } else {
      response.statusCode = 404;
      response.end();
    }
  });
  await new Promise<void>((resolve) => app.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>((resolve) => app.close(() => resolve())));
  const address = app.address();
  assert.ok(address && typeof address === "object");
  const root = `http://127.0.0.1:${address.port}`;
  const discovery = new ProviderDiscovery((url, init) =>
    fetch(String(url).startsWith("https://models.loveloli.de/") ? `${root}/catalog` : url, init),
  );
  const input = {
    adapter: "openai-compatible" as const,
    baseUrl: `${root}/v1/`,
    apiKey: "fixture-key",
  };
  const connection = await discovery.probe({ ...input, includeModels: false });
  assert.equal(connection.models, undefined);
  assert.equal(connection.gateway, "sub2api");
  const result = await discovery.probe({ ...input, includeModels: true });
  assert.equal(result.catalogAvailable, true);
  assert.equal(result.gateway, "sub2api");
  assert.deepEqual(
    requests.filter((request) => request.path === "/v1/models" || request.path === "/catalog"),
    [
      { path: "/v1/models", method: "GET", authorization: "Bearer fixture-key" },
      { path: "/v1/models", method: "GET", authorization: "Bearer fixture-key" },
      { path: "/catalog", method: "GET", authorization: undefined },
    ],
  );
  assert.ok(
    requests
      .filter((request) => request.path !== "/v1/models")
      .every((request) => !request.authorization),
  );
  assert.deepEqual(
    result.models?.map((model) => model.remoteModelId),
    ["custom/gemini-test", "gpt-6-astra-fast"],
  );
  const [gemini, fast] = result.models!;
  assert.equal(modelGroup(gemini!), "Google / Gemini");
  assert.equal(gemini?.metadata, undefined);
  assert.equal(isFastModel(fast!), true);
  assert.equal(fast?.metadata?.speed, "fast");
  assert.equal(fast?.contextWindow, 400000);
  assert.equal(fast?.metadata?.images, true);
  assert.equal(fast?.metadata?.tools, true);
  assert.equal(fast?.metadata?.releaseDate, "2026-09-03");
  assert.equal(fast?.metadata?.lastUpdated, "2026-10-04");
  assert.deepEqual(
    [
      gemini!,
      {
        remoteModelId: "gpt-old",
        metadata: {
          catalogId: "openai/gpt-old",
          releaseDate: "2025-01-01",
          lastUpdated: "2026-11-01",
        },
      },
      fast!,
    ]
      .sort(compareModelRelease)
      .map((model) => model.remoteModelId),
    ["gpt-6-astra-fast", "gpt-old", "custom/gemini-test"],
  );
});

test("catalog failure does not block model discovery", async () => {
  const discovery = new ProviderDiscovery(async (url) =>
    String(url).startsWith("https://models.loveloli.de/") ||
    String(url).startsWith("https://models.dev/")
      ? new Response(null, { status: 503 })
      : Response.json({ data: [{ id: "claude-test" }] }),
  );
  const result = await discovery.probe({
    adapter: "anthropic",
    apiKey: "fixture-key",
    includeModels: true,
  });
  assert.equal(result.catalogAvailable, false);
  assert.equal(result.catalogSource, "unavailable");
  assert.ok(result.catalogWarning);
  assert.equal(result.models?.[0]?.remoteModelId, "claude-test");
});

test("retries primary catalog once and falls back to models.dev nested schema when primary fails", async () => {
  // 1. Transient primary failure recovers on retry without warning.
  let primaryCalls = 0;
  const retryingDiscovery = new ProviderDiscovery(async (url) => {
    if (String(url).startsWith("https://models.loveloli.de/")) {
      primaryCalls++;
      if (primaryCalls === 1) return new Response(null, { status: 503 });
      return Response.json({
        "deepseek/deepseek-v4-flash": {
          id: "deepseek/deepseek-v4-flash",
          name: "DeepSeek V4 Flash",
          limit: { context: 1_000_000 },
          tool_call: true,
        },
      });
    }
    return Response.json({ data: [{ id: "deepseek-flash" }] });
  });
  const retried = await retryingDiscovery.probe({
    adapter: "deepseek",
    apiKey: "fixture-key",
    includeModels: true,
  });
  assert.equal(primaryCalls, 2);
  assert.equal(retried.catalogAvailable, true);
  assert.equal(retried.catalogSource, "primary");
  assert.equal(retried.catalogWarning, undefined);
  assert.equal(retried.models?.[0]?.contextWindow, 1_000_000);

  // 2. Persistent primary failure falls back to models.dev nested schema and surfaces warning.
  const fallbackDiscovery = new ProviderDiscovery(async (url) => {
    if (String(url).startsWith("https://models.loveloli.de/")) {
      return new Response(null, { status: 502 });
    }
    if (String(url).startsWith("https://models.dev/")) {
      return Response.json({
        deepseek: {
          models: {
            "deepseek-v4-flash": {
              id: "deepseek-v4-flash",
              name: "DeepSeek V4 Flash",
              limit: { context: 1_000_000 },
              tool_call: true,
              reasoning: true,
            },
          },
        },
      });
    }
    return Response.json({ data: [{ id: "deepseek-flash" }] });
  });
  const fallenBack = await fallbackDiscovery.probe({
    adapter: "deepseek",
    apiKey: "fixture-key",
    includeModels: true,
  });
  assert.equal(fallenBack.catalogAvailable, true);
  assert.equal(fallenBack.catalogSource, "fallback");
  assert.ok(fallenBack.catalogWarning?.includes("models.dev"));
  assert.equal(fallenBack.models?.[0]?.contextWindow, 1_000_000);
  assert.equal(fallenBack.models?.[0]?.metadata?.catalogId, "deepseek/deepseek-v4-flash");
});

test("gateway variants reference a known base without changing the requested ID", async () => {
  const catalog = {
    "google/gemini-4-argon": {
      id: "google/gemini-4-argon",
      name: "Gemini 4 Argon",
      tool_call: true,
      last_updated: "2026-11-01",
      limit: { context: 1000000 },
    },
    "google/gemini-4-argon-low": {
      id: "google/gemini-4-argon-low",
      name: "Exact low variant",
      tool_call: false,
    },
    "anthropic/claude-opus-4-6": {
      id: "anthropic/claude-opus-4-6",
      name: "Claude Opus 4.6",
      reasoning: true,
    },
  };
  const discovery = new ProviderDiscovery(async (url) =>
    String(url).startsWith("https://models.loveloli.de/")
      ? Response.json(catalog)
      : Response.json({
          data: [
            "google/gemini-4-argon-high",
            "gemini-4-argon-low",
            "gemini-4-argon-preview-high",
            "claude-opus-4-6-thinking",
            "claude-opus-4-6-low",
            "claude-opus-4-6-medium",
            "claude-opus-4-6(high)",
            "claude-opus-4-6-high-fast",
          ].map((id) => ({ id })),
        }),
  );
  const result = await discovery.probe({
    adapter: "openai-compatible",
    baseUrl: "https://fixture.example/v1",
    apiKey: "fixture-key",
    includeModels: true,
  });
  const models = new Map(result.models?.map((item) => [item.remoteModelId, item]));
  const high = models.get("google/gemini-4-argon-high");
  assert.equal(high?.metadata?.catalogId, "google/gemini-4-argon");
  assert.equal(high?.metadata?.match, "base-model");
  assert.equal(high?.metadata?.tools, true);
  assert.equal(high?.metadata?.lastUpdated, "2026-11-01");
  assert.equal(high?.contextWindow, 1000000);
  assert.equal(models.get("gemini-4-argon-low")?.metadata?.tools, false);
  assert.equal(models.get("gemini-4-argon-low")?.metadata?.match, undefined);
  assert.equal(models.get("gemini-4-argon-preview-high")?.metadata, undefined);
  assert.equal(models.get("claude-opus-4-6-thinking")?.metadata?.match, "base-model");
  assert.equal(models.get("claude-opus-4-6-low")?.name, "Claude Opus 4.6");
  assert.equal(models.get("claude-opus-4-6-low")?.metadata?.effort, "low");
  assert.equal(models.get("claude-opus-4-6-medium")?.metadata?.effort, "medium");
  assert.equal(models.get("claude-opus-4-6(high)")?.metadata?.effort, "high");
  assert.equal(models.get("claude-opus-4-6-high-fast")?.metadata?.effort, "high");
  assert.equal(models.get("claude-opus-4-6-high-fast")?.metadata?.speed, "fast");
});

test("detects CLIProxyAPI and New API and leaves conflicting markers unidentified", async () => {
  for (const expected of ["cliproxyapi", "newapi", "unknown"] as const) {
    const discovery = new ProviderDiscovery(async (url, init) => {
      const path = new URL(String(url)).pathname;
      if (path === "/relay/v1/models") return Response.json({ data: [] });
      assert.equal(new Headers(init?.headers).has("authorization"), false);
      assert.equal(init?.redirect, "error");
      if (path === "/relay/" && expected !== "newapi")
        return Response.json({ message: "CLI Proxy API Server" });
      if (path === "/relay/api/status" && expected !== "cliproxyapi")
        return Response.json({
          success: true,
          data: { system_name: "Fixture", version: "1.0", enable_drawing: true },
        });
      return new Response(null, { status: 404 });
    });
    const result = await discovery.probe({
      adapter: "openai-compatible",
      baseUrl: "https://fixture.example/relay/v1",
      apiKey: "fixture-key",
      includeModels: false,
    });
    assert.equal(result.gateway, expected);
  }
});

test("maps versionless deepseek-flash/pro, deepseek thinking suffix, and -latest aliases to newest catalog entry", async () => {
  const discovery = new ProviderDiscovery(async (url) => {
    if (String(url).startsWith("https://models.loveloli.de/")) {
      return Response.json({
        "deepseek/deepseek-v4-flash": {
          id: "deepseek/deepseek-v4-flash",
          name: "DeepSeek V4 Flash",
          tool_call: true,
          reasoning: true,
          limit: { context: 1_000_000 },
          release_date: "2026-04-24",
        },
        "deepseek/deepseek-v4.1-flash": {
          id: "deepseek/deepseek-v4.1-flash",
          name: "DeepSeek V4.1 Flash",
          tool_call: true,
          reasoning: true,
          modalities: { input: ["text", "image"] },
          limit: { context: 1_000_000 },
          release_date: "2026-09-10",
        },
        "deepseek/deepseek-v4-pro": {
          id: "deepseek/deepseek-v4-pro",
          name: "DeepSeek V4 Pro",
          tool_call: true,
          reasoning: true,
          limit: { context: 1_000_000 },
          release_date: "2026-04-24",
        },
        "subquadratic/subq-savant-1.4": {
          id: "subquadratic/subq-savant-1.4",
          name: "SubQ Savant 1.4",
          tool_call: true,
          reasoning: true,
          limit: { context: 4_194_304 },
          release_date: "2026-12-02",
        },
      });
    }
    return Response.json({
      data: [
        { id: "deepseek-flash" },
        { id: "deepseek-pro" },
        { id: "deepseek-v4-pro-thinking" },
        { id: "subq-savant-latest" },
      ],
    });
  });

  const result = await discovery.probe({
    adapter: "openai-compatible",
    baseUrl: "https://fixture.example/v1",
    apiKey: "fixture-key",
    includeModels: true,
  });
  const byId = new Map(result.models?.map((m) => [m.remoteModelId, m]));

  const flash = byId.get("deepseek-flash");
  assert.equal(flash?.contextWindow, 1_000_000);
  assert.equal(flash?.metadata?.catalogId, "deepseek/deepseek-v4.1-flash");
  assert.equal(flash?.metadata?.match, "base-model");
  assert.equal(flash?.metadata?.tools, true);
  assert.equal(flash?.metadata?.reasoning, true);
  assert.equal(flash?.metadata?.images, true);

  const pro = byId.get("deepseek-pro");
  assert.equal(pro?.contextWindow, 1_000_000);
  assert.equal(pro?.metadata?.catalogId, "deepseek/deepseek-v4-pro");
  assert.equal(pro?.metadata?.match, "base-model");

  const proThinking = byId.get("deepseek-v4-pro-thinking");
  assert.equal(proThinking?.contextWindow, 1_000_000);
  assert.equal(proThinking?.metadata?.catalogId, "deepseek/deepseek-v4-pro");
  assert.equal(proThinking?.metadata?.effort, "thinking");

  const subq = byId.get("subq-savant-latest");
  assert.equal(subq?.contextWindow, 4_194_304);
  assert.equal(subq?.metadata?.catalogId, "subquadratic/subq-savant-1.4");
});

test("gateway models keep brand grouping across routes, aliases and variants", () => {
  for (const [remoteModelId, expected] of [
    ["openrouter/moonshotai/kimi-k2:free", "Kimi"],
    ["x-ai/grok-4.1-fast:online", "Grok"],
    ["qwen/qwq-32b", "Qwen"],
    ["minimax/minimax-m2:latest", "MiniMax"],
    ["z-ai/glm-4.6", "GLM"],
    ["unknown/unrelated", "其他模型"],
  ] as const)
    assert.equal(modelGroup({ remoteModelId, metadata: { catalogId: "gateway/alias" } }), expected);
  assert.equal(
    modelGroup({ remoteModelId: "alias", metadata: { catalogId: "moonshotai/kimi-k2" } }),
    "Kimi",
  );
});

test("OpenRouter validates the key before public model discovery and imports native metadata", async () => {
  const calls: string[] = [];
  let rejected = false;
  const discovery = new ProviderDiscovery(async (url, init) => {
    const path = new URL(String(url));
    if (path.hostname !== "openrouter.ai") return Response.json({});
    assert.equal(new Headers(init?.headers).get("authorization"), "Bearer fixture");
    calls.push(path.pathname);
    if (path.pathname === "/api/v1/key")
      return Response.json({ data: {} }, { status: rejected ? 401 : 200 });
    return Response.json({
      data: [
        {
          id: "moonshotai/kimi-k2",
          name: "Kimi K2",
          context_length: 131072,
          supported_parameters: ["tools", "reasoning"],
          architecture: { input_modalities: ["text"] },
        },
      ],
    });
  });
  const input = providerProbeSchema.parse({
    adapter: "openrouter",
    apiKey: "fixture",
    includeModels: true,
  });
  const result = await discovery.probe(input);
  assert.deepEqual(calls, ["/api/v1/key", "/api/v1/models"]);
  const model = result.models![0]!;
  assert.equal(model.contextWindow, 131072);
  assert.equal(model.name, "Kimi K2");
  assert.equal(model.metadata?.tools, true);
  assert.equal(model.metadata?.images, false);
  rejected = true;
  await assert.rejects(
    () =>
      discovery.probe({
        ...input,
        adapter: "openai-compatible",
        baseUrl: "https://openrouter.ai/api/v1",
      }),
    { code: "PROVIDER_KEY_REJECTED" },
  );
  assert.equal(calls.length, 3);
});

test("chat presets use their regional defaults and model groups retain vendor prefixes", async () => {
  for (const [adapter, url, id, group] of [
    ["kimi", "https://api.moonshot.ai/v1/models", "moonshotai/kimi-k2.5", "Kimi"],
    ["minimax", "https://api.minimax.io/v1/models", "minimax/MiniMax-M2.5", "MiniMax"],
    [
      "qwen",
      "https://dashscope-intl.aliyuncs.com/compatible-mode/v1/models",
      "qwen/qwen3-max:free",
      "Qwen",
    ],
  ] as const) {
    const discovery = new ProviderDiscovery(async (endpoint) => {
      assert.equal(String(endpoint), url);
      return Response.json({ data: [{ id }] });
    });
    await discovery.probe({ adapter, apiKey: "fixture", includeModels: false });
    assert.equal(modelGroup({ remoteModelId: id }), group);
  }
});
