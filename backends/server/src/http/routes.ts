import { z } from "zod";
import type { FastifyInstance, FastifyRequest, HTTPMethods } from "fastify";
import {
  agentBindingSchema,
  agentViewSchema,
  conversationViewSchema,
  conversationDeleteResultSchema,
  identityRolePatchSchema,
  identityViewSchema,
  deliveryViewSchema,
  errorSchema,
  healthSchema,
  messageViewSchema,
  modelCreateSchema,
  modelPatchSchema,
  modelViewSchema,
  pageSchema,
  providerCreateSchema,
  providerPatchSchema,
  providerDeleteSchema,
  providerDeleteResultSchema,
  providerRefreshSchema,
  providerRefreshResultSchema,
  providerProbeSchema,
  providerProbeResultSchema,
  providerTestResultSchema,
  providerTestSchema,
  providerViewSchema,
  runViewSchema,
  simulatorMessageSchema,
  executionViewSchema,
  toolViewSchema,
  mcpCatalogSchema,
  mcpSwitchSchema,
  searchMcpSchema,
  searchMcpPatchSchema,
  searchMcpCheckSchema,
  agentMcpSelectionSchema,
  agentMcpViewSchema,
  mcpReviewSchema,
} from "@agent-platform/api-contracts";
import { messageText } from "@agent-platform/protocol";
import type { agentToolCatalog } from "@agent-platform/core";
import type { PlatformStore } from "@agent-platform/store";
import type { ConfigurationService } from "../configuration.js";
import type { ConnectorConnection } from "../connectors/connection.js";
import type { ServerConfig } from "../config.js";
import { HttpError } from "../errors.js";
import type { McpExtensions } from "../mcp.js";
import type { SearchMcpConfiguration } from "../search-mcp.js";
import type { AgentMcp } from "../agent-mcp.js";

export function registerRoutes(
  app: FastifyInstance,
  dependencies: {
    store: PlatformStore;
    configuration: ConfigurationService;
    connector: ConnectorConnection;
    config: ServerConfig;
    tools: typeof agentToolCatalog;
    mcp: McpExtensions;
    searchMcp: SearchMcpConfiguration;
    agentMcp: AgentMcp;
  },
): void {
  const { store, configuration, connector, config, tools, mcp, searchMcp, agentMcp } = dependencies;
  const paths: Record<string, Record<string, unknown>> = {};
  const schemaJson = (schema: z.ZodType) =>
    z.toJSONSchema(schema, { target: "draft-7", unrepresentable: "any" });
  function route(
    method: HTTPMethods,
    path: string,
    response: z.ZodType,
    handler: (request: FastifyRequest) => unknown | Promise<unknown>,
    body?: z.ZodType,
  ): void {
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
      parameters: [...path.matchAll(/:([\w]+)/g)].map((match) => ({
        name: match[1],
        in: "path",
        required: true,
        schema: { type: "string" },
      })),
      responses: {
        [method === "POST" && ["/providers", "/models", "/simulator/messages"].includes(path)
          ? "201"
          : "200"]: {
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
      handler: async (request, reply) => {
        if (body) body.parse(request.body);
        const data = await handler(request);
        const parsed = response.safeParse(data);
        if (!parsed.success)
          throw new HttpError(500, "RESPONSE_CONTRACT_ERROR", "服务端响应与 API 契约不一致");
        const result = parsed.data;
        if (method === "POST" && ["/providers", "/models", "/simulator/messages"].includes(path))
          reply.code(201);
        return result;
      },
    });
  }
  const id = (request: FastifyRequest) =>
    z.object({ id: z.string().min(1) }).parse(request.params).id;
  const cursor = (request: FastifyRequest): number | undefined =>
    z.object({ cursor: z.coerce.number().int().positive().safe().optional() }).parse(request.query)
      .cursor;
  route("GET", "/health", healthSchema, () => ({ ok: true, connector: connector.status() }));
  route("GET", "/identities", z.array(identityViewSchema), () => store.settings.identities());
  route(
    "PUT",
    "/identities/:id/role",
    identityViewSchema,
    (request) => {
      const { revision, role } = identityRolePatchSchema.parse(request.body);
      const result = store.settings.updateIdentityRole(id(request), revision, role);
      if (result === "missing") throw new HttpError(404, "NOT_FOUND", "连接器尚未上报这个用户");
      if (result === "conflict") throw new HttpError(409, "REVISION_CONFLICT", "身份角色已变化");
      return result;
    },
    identityRolePatchSchema,
  );
  route("GET", "/providers", z.array(providerViewSchema), () => configuration.providers());
  route(
    "POST",
    "/providers/probe",
    providerProbeResultSchema,
    (request) => configuration.probeProvider(providerProbeSchema.parse(request.body)),
    providerProbeSchema,
  );
  route(
    "POST",
    "/providers",
    providerViewSchema,
    (request) => configuration.createProvider(request.body),
    providerCreateSchema,
  );
  route(
    "PATCH",
    "/providers/:id",
    providerViewSchema,
    (request) => configuration.patchProvider(id(request), request.body),
    providerPatchSchema,
  );
  route(
    "DELETE",
    "/providers/:id",
    providerDeleteResultSchema,
    (request) => configuration.deleteProvider(id(request), request.body),
    providerDeleteSchema,
  );
  route(
    "POST",
    "/providers/:id/test",
    providerTestResultSchema,
    (request) =>
      configuration.testProvider(id(request), providerTestSchema.parse(request.body).remoteModelId),
    providerTestSchema,
  );
  route(
    "POST",
    "/providers/:id/models/refresh",
    providerRefreshResultSchema,
    (request) =>
      configuration.refreshProviderModels(
        id(request),
        providerRefreshSchema.parse(request.body).revision,
      ),
    providerRefreshSchema,
  );
  route("GET", "/models", z.array(modelViewSchema), () => configuration.models());
  route(
    "POST",
    "/models",
    modelViewSchema,
    (request) => configuration.createModel(request.body),
    modelCreateSchema,
  );
  route(
    "PATCH",
    "/models/:id",
    modelViewSchema,
    (request) => configuration.patchModel(id(request), request.body),
    modelPatchSchema,
  );
  route("GET", "/agents", z.array(agentViewSchema), () => configuration.agents());
  route(
    "PUT",
    "/agents/:id/model-binding",
    agentViewSchema,
    (request) => configuration.bind(id(request), request.body),
    agentBindingSchema,
  );
  route("GET", "/conversations", z.array(conversationViewSchema), () =>
    store.archive.conversations(),
  );
  route("DELETE", "/conversations/:id", conversationDeleteResultSchema, (request) => {
    switch (store.archive.deleteMockConversation(id(request))) {
      case "missing":
        throw new HttpError(404, "NOT_FOUND", "会话不存在");
      case "forbidden":
        throw new HttpError(403, "NOT_MOCK_CONVERSATION", "仅支持删除 Mock 测试会话");
      case "busy":
        throw new HttpError(409, "CONVERSATION_BUSY", "会话仍在处理或等待回显，请稍后再删除。");
      case "deleted":
        return { deleted: true };
    }
  });
  route("GET", "/conversations/:id/messages", pageSchema(messageViewSchema), (request) => {
    const page = store.archive.page(id(request), cursor(request));
    return {
      ...page,
      items: page.items.map((item) => ({
        id: item.id,
        externalId: item.message.messageId,
        conversationId: item.conversationKey,
        sender: item.message.sender.nickname ?? item.message.sender.userId,
        text: messageText(item.message),
        self: item.self,
        sentAt: item.message.sentAt,
        ...(() => {
          const runId = item.self
            ? store.deliveries.runForMessage(
                item.connectorId,
                item.message.conversation.platform,
                item.message.conversation.conversationId,
                item.message.messageId,
              )
            : store.runs.forMessage(item.id)?.id;
          return runId ? { runId } : {};
        })(),
      })),
    };
  });
  route("GET", "/runs", pageSchema(runViewSchema), (request) => store.runs.page(cursor(request)));
  route("GET", "/runs/:id", runViewSchema, (request) => {
    const run = store.runs.get(id(request));
    if (!run) throw new HttpError(404, "NOT_FOUND", "Run 不存在");
    return run;
  });
  route("GET", "/runs/:id/execution", executionViewSchema, (request) => {
    const runId = id(request);
    if (!store.runs.get(runId)) throw new HttpError(404, "NOT_FOUND", "Run 不存在");
    return { runId, nodes: store.executions.list(runId) };
  });
  route("GET", "/tools", z.array(toolViewSchema), () =>
    tools(configuration.agent().id).map((tool) => ({
      name: tool.contract.name,
      description: tool.contract.description,
      risk: tool.contract.risk,
      inputSchema: tool.inputSchema,
    })),
  );
  route("GET", "/mcp", mcpCatalogSchema, () => mcp.catalog());
  route(
    "PATCH",
    "/mcp/:id",
    mcpCatalogSchema,
    (request) => mcp.setEnabled(id(request), mcpSwitchSchema.parse(request.body)),
    mcpSwitchSchema,
  );
  route("GET", "/mcp/web-search", searchMcpSchema, () => searchMcp.view());
  route("GET", "/agents/:id/mcp", agentMcpViewSchema, (request) => agentMcp.view(id(request)));
  route(
    "PUT",
    "/agents/:id/mcp",
    agentMcpViewSchema,
    (request) => agentMcp.save(id(request), agentMcpSelectionSchema.parse(request.body)),
    agentMcpSelectionSchema,
  );
  route(
    "PATCH",
    "/mcp/web-search",
    searchMcpSchema,
    (request) => searchMcp.patch(searchMcpPatchSchema.parse(request.body)),
    searchMcpPatchSchema,
  );
  route(
    "POST",
    "/mcp/web-search/check",
    searchMcpSchema,
    (request) => searchMcp.check(searchMcpCheckSchema.parse(request.body)),
    searchMcpCheckSchema,
  );
  route("POST", "/mcp/:id/refresh", mcpCatalogSchema, (request) => mcp.refresh(id(request)));
  route(
    "PUT",
    "/mcp/tools/:id",
    mcpCatalogSchema,
    (request) => mcp.review(id(request), mcpReviewSchema.parse(request.body)),
    mcpReviewSchema,
  );
  route("GET", "/deliveries", z.array(deliveryViewSchema), () => store.deliveries.list());
  route(
    "POST",
    "/simulator/messages",
    z.object({ messageId: z.string() }),
    async (request) => {
      const body = simulatorMessageSchema.parse(request.body);
      const url = new URL(config.connectorUrl);
      if (!connector.status().connected)
        throw new HttpError(503, "CONNECTOR_OFFLINE", "连接器尚未连接，请先启动 mock 连接器");
      // This endpoint is explicitly mock-only; never sends HTTP requests to a real connector.
      if (!connector.status().connectorId?.startsWith("mock-"))
        throw new HttpError(400, "NOT_MOCK_CONNECTOR", "当前连接器不支持模拟消息");
      url.protocol = url.protocol === "wss:" ? "https:" : "http:";
      url.pathname = "/messages";
      url.search = "";
      const response = await fetch(url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${config.connectorToken}`,
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(5000),
        redirect: "error",
      });
      if (!response.ok) throw new HttpError(502, "SIMULATOR_FAILED", "mock 连接器拒绝了模拟消息");
      return response.json();
    },
    simulatorMessageSchema,
  );
  app.get("/api/v1/openapi.json", () => ({
    openapi: "3.1.0",
    info: { title: "Agent Platform API", version: "0.1.0" },
    paths,
  }));
}
