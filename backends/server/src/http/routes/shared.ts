import { z } from "zod";
import type { FastifyInstance, FastifyRequest, HTTPMethods } from "fastify";
import { errorSchema, maxUploadBase64Length, type BuildInfo } from "@agent-platform/api-contracts";
import { messageText } from "@agent-platform/protocol";
import type { AgentPlatform, agentToolCatalog } from "@agent-platform/core";
import type { PlatformStore } from "@agent-platform/store";
import type { ConfigurationService } from "../../configuration.js";
import type { ConnectorManager } from "../../connectors/manager.js";
import { HttpError } from "../../errors.js";
import type { McpExtensions } from "../../mcp.js";
import type { BuiltinMcpRegistry } from "../../builtin-mcp.js";
import type { AgentMcp } from "../../agent-mcp.js";
import type { UpdateControl } from "../../updates.js";
import type { SystemBroadcastService } from "../../system-broadcast.js";
import type { ModelPricingCatalog } from "../../pricing-catalog.js";
import type { CredentialVault } from "../../credentials.js";
import type { AuthService } from "../../auth.js";
import type { SecurityWebhookService } from "../../webhooks.js";
import type { ExtensionManager } from "../../extensions/index.js";
import type { HostProxyService } from "../../host-proxy.js";

export interface RouteDependencies {
  auth: AuthService;
  webhooks: SecurityWebhookService;
  inboundMedia: import("../../inbound-media.js").InboundMedia;
  store: PlatformStore;
  platform: AgentPlatform;
  build: BuildInfo | undefined;
  configuration: ConfigurationService;
  connector: ConnectorManager;
  tools: typeof agentToolCatalog;
  mcp: McpExtensions;
  sandbox: import("../../sandbox-mcp.js").SandboxMcpConfiguration;
  apiAuthenticated: boolean;
  builtinMcps: BuiltinMcpRegistry;
  agentMcp: AgentMcp;
  extensions: ExtensionManager;
  updates: UpdateControl | undefined;
  broadcasts: SystemBroadcastService;
  hostProxy?: HostProxyService | undefined;
  pricing?: ModelPricingCatalog | undefined;
  regressionDir?: string | undefined;
  vault?: CredentialVault | undefined;
  requestRestart?: (() => "managed" | "process") | undefined;
}

export type RouteFn = (
  method: HTTPMethods,
  path: string,
  response: z.ZodType,
  handler: (request: FastifyRequest) => unknown | Promise<unknown>,
  body?: z.ZodType,
  query?: z.ZodObject,
) => void;

export interface RouteContext {
  app: FastifyInstance;
  deps: RouteDependencies;
  paths: Record<string, Record<string, unknown>>;
  route: RouteFn;
  id: (request: FastifyRequest) => string;
  cursor: (request: FastifyRequest) => number | undefined;
  enrichRuns: <T extends ReturnType<PlatformStore["runs"]["page"]>["items"][number]>(
    runs: readonly T[],
  ) => Array<
    T & {
      connectorId?: string;
      platform?: string;
      conversationName?: string;
      senderName?: string;
      messageExcerpt?: string;
      providerName?: string;
      modelName?: string;
      ttftMs: number | null;
      durationMs: number;
      tokensPerSec: number | null;
      inputTokens: number | null;
      outputTokens: number | null;
      cachedInputTokens: number | null;
      llmCalls: number;
      toolCalls: number;
    }
  >;
}

const CREATED_POST_PATHS = new Set(["/providers", "/models", "/simulator/messages"]);

export function enrichRunsFromStore<
  T extends ReturnType<PlatformStore["runs"]["page"]>["items"][number],
>(store: PlatformStore, configuration: ConfigurationService, runs: readonly T[]) {
  if (!runs.length) return [];
  const mainAgentId = configuration.agent().id;
  const summaries = store.executions.runSummaries(
    runs.map((r) => r.id),
    mainAgentId,
  );
  const messages = store.archive.messagesByRawIds(runs.map((r) => r.messageId));
  const conversations = new Map(store.archive.conversations().map((c) => [c.id, c] as const));
  const providers = new Map(configuration.providers().map((p) => [p.id, p] as const));
  const models = new Map(configuration.models().map((m) => [m.id, m] as const));
  return runs.map((run) => {
    const msg = messages.get(run.messageId);
    const conv = conversations.get(run.conversationKey);
    const summary = summaries.get(run.id);
    const modelId = summary?.modelId ?? run.modelId;
    const model = modelId ? models.get(modelId) : undefined;
    const providerId = summary?.providerId ?? model?.connectionId;
    const provider = providerId ? providers.get(providerId) : undefined;
    const rawText = msg ? messageText(msg.message).replace(/\s+/g, " ").trim() : "";
    const excerpt = rawText.length > 160 ? `${rawText.slice(0, 160)}…` : rawText;
    const connectorId = msg?.connectorId ?? conv?.connectorId;
    const platform = msg?.message.conversation.platform ?? conv?.platform;
    const conversationName = conv?.name ?? msg?.message.conversation.name;
    const senderName = msg
      ? msg.message.sender.nickname?.trim() || msg.message.sender.userId
      : undefined;
    const modelName = model?.name ?? summary?.remoteModelId ?? run.modelId;
    const providerName =
      provider?.name ?? (providerId === "mock" ? "本地 Mock" : providerId ? providerId : undefined);
    const wallSpanMs = Math.max(
      0,
      new Date(run.updatedAt).getTime() - new Date(run.createdAt).getTime(),
    );
    return {
      ...run,
      ...(connectorId ? { connectorId } : {}),
      ...(platform ? { platform } : {}),
      ...(conversationName ? { conversationName } : {}),
      ...(senderName ? { senderName } : {}),
      ...(excerpt ? { messageExcerpt: excerpt } : {}),
      ...(providerName ? { providerName } : {}),
      ...(modelName ? { modelName } : {}),
      ttftMs: summary?.ttftMs ?? null,
      durationMs: summary?.durationMs ?? wallSpanMs,
      tokensPerSec: summary?.tokensPerSec ?? null,
      inputTokens: summary?.inputTokens ?? null,
      outputTokens: summary?.outputTokens ?? null,
      cachedInputTokens: summary?.cachedInputTokens ?? null,
      llmCalls: summary?.llmCalls ?? 0,
      toolCalls: summary?.toolCalls ?? 0,
    };
  });
}

export function buildExecutionViewFromStore(store: PlatformStore, runId: string) {
  const run = store.runs.get(runId);
  if (!run) throw new HttpError(404, "NOT_FOUND", "Run 不存在");
  const routeTrace = run.trace.find(({ stage }) => stage === "sampling.route");
  const tierMatch = routeTrace ? /\btier=(casual|lookup|deep)\b/.exec(routeTrace.detail) : null;
  const samplingTier = tierMatch ? (tierMatch[1] as "casual" | "lookup" | "deep") : undefined;
  const inputs = [
    {
      messageId: run.messageId,
      kind: run.selectionOf ? ("selection" as const) : ("initial" as const),
      at: run.createdAt,
    },
    ...(run.mergedInputs ?? []),
  ];
  const messages = new Map(
    store.archive
      .messagesByIds(
        run.conversationKey,
        inputs.map((i) => i.messageId),
      )
      .map((m) => [m.id, m.message]),
  );
  return {
    runId,
    nodes: store.executions.list(runId),
    prompts: inputs.flatMap(({ messageId, kind, at }) => {
      const msg = messages.get(messageId);
      if (!msg) return [];
      return [
        {
          id: messageId,
          kind,
          at,
          sentAt: msg.sentAt,
          sender: msg.sender.nickname || msg.sender.userId,
          text: messageText(msg).trim() || "（非文本消息）",
        },
      ];
    }),
    ...(samplingTier ? { samplingTier } : {}),
  };
}

export function createRouteContext(app: FastifyInstance, deps: RouteDependencies): RouteContext {
  const { store, configuration } = deps;
  const paths: Record<string, Record<string, unknown>> = {};
  const schemaJson = (schema: z.ZodType) =>
    z.toJSONSchema(schema, { target: "draft-7", unrepresentable: "any" });

  const route: RouteFn = (method, path, response, handler, body, query) => {
    const url = `/api/v1${path}`;
    const openapiPath = url.replace(/:([\w]+)/g, "{$1}");
    paths[openapiPath] ??= {};
    paths[openapiPath]![method.toLowerCase()] = {
      ...(body
        ? {
            requestBody: {
              required: true,
              content: { "application/json": { schema: schemaJson(body) } },
            },
          }
        : {}),
      parameters: [
        ...[...path.matchAll(/:([\w]+)/g)].map((match) => ({
          name: match[1],
          in: "path",
          required: true,
          schema: { type: "string" },
        })),
        ...Object.entries(query?.shape ?? {}).map(([name, schema]) => ({
          name,
          in: "query",
          required: !(schema as z.ZodType).isOptional(),
          schema: schemaJson(schema as z.ZodType),
        })),
      ],
      responses: {
        [method === "POST" && CREATED_POST_PATHS.has(path) ? "201" : "200"]: {
          description: "Success",
          content: { "application/json": { schema: schemaJson(response) } },
        },
        default: {
          description: "Error",
          content: { "application/json": { schema: schemaJson(errorSchema) } },
        },
      },
    };
    app.route({
      method,
      url,
      // Allow Base64 payloads only on upload routes.
      ...(path === "/mcp/sandbox/workspace" ? { bodyLimit: 12 * 1024 * 1024 } : {}),
      ...(path === "/data/import" ? { bodyLimit: 128 * 1024 * 1024 } : {}),
      ...(path === "/simulator/messages" ? { bodyLimit: maxUploadBase64Length + 128 * 1024 } : {}),
      handler: async (request, reply) => {
        if (body) body.parse(request.body);
        if (query) request.query = query.parse(request.query);
        const data = await handler(request);
        const parsed = response.safeParse(data);
        if (!parsed.success)
          throw new HttpError(500, "RESPONSE_CONTRACT_ERROR", "服务端响应与 API 契约不一致");
        const result = parsed.data;
        if (method === "POST" && CREATED_POST_PATHS.has(path)) reply.code(201);
        return result;
      },
    });
  };

  const id = (request: FastifyRequest) =>
    z.object({ id: z.string().min(1) }).parse(request.params).id;

  const cursor = (request: FastifyRequest): number | undefined =>
    z.object({ cursor: z.coerce.number().int().positive().safe().optional() }).parse(request.query)
      .cursor;

  const enrichRuns: RouteContext["enrichRuns"] = (runs) =>
    enrichRunsFromStore(store, configuration, runs);

  return { app, deps, paths, route, id, cursor, enrichRuns };
}
