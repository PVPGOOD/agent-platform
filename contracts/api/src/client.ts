import { z } from "zod";
import {
  providerViewSchema,
  providerTestResultSchema,
  providerProbeResultSchema,
  providerDeleteResultSchema,
  providerRefreshResultSchema,
  type ProviderDelete,
  type ProviderCreate,
  type ProviderPatch,
  type ProviderProbe,
} from "./providers.js";
import { modelViewSchema, modelPatchSchema, type ModelView } from "./models.js";
import { agentViewSchema, type AgentBinding } from "./agents.js";
import { executionViewSchema, toolViewSchema } from "./execution.js";
import { mcpCatalogSchema, type McpReview } from "./mcp.js";
import {
  conversationViewSchema,
  deliveryViewSchema,
  errorSchema,
  healthSchema,
  messageViewSchema,
  pageSchema,
  runViewSchema,
  type SimulatorMessage,
} from "./runtime.js";

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}
export class ApiClient {
  constructor(
    private readonly base = "/api/v1",
    private readonly token = "",
  ) {}
  private async request<T>(
    path: string,
    schema: z.ZodType<T>,
    method = "GET",
    body?: unknown,
  ): Promise<T> {
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (this.token) headers.Authorization = `Bearer ${this.token}`;
    const response = await fetch(`${this.base}${path}`, {
      method,
      headers,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const json: unknown = await response.json();
    if (!response.ok) {
      const parsed = errorSchema.safeParse(json);
      throw new ApiError(
        response.status,
        parsed.success ? parsed.data.error.code : "HTTP_ERROR",
        parsed.success ? parsed.data.error.message : `HTTP ${response.status}`,
      );
    }
    return schema.parse(json);
  }
  health() {
    return this.request("/health", healthSchema);
  }
  providers() {
    return this.request("/providers", z.array(providerViewSchema));
  }
  createProvider(input: ProviderCreate) {
    return this.request("/providers", providerViewSchema, "POST", input);
  }
  probeProvider(input: ProviderProbe) {
    return this.request("/providers/probe", providerProbeResultSchema, "POST", input);
  }
  patchProvider(id: string, input: ProviderPatch) {
    return this.request(`/providers/${encodeURIComponent(id)}`, providerViewSchema, "PATCH", input);
  }
  deleteProvider(id: string, input: ProviderDelete) {
    return this.request(
      `/providers/${encodeURIComponent(id)}`,
      providerDeleteResultSchema,
      "DELETE",
      input,
    );
  }
  testProvider(id: string, remoteModelId: string) {
    return this.request(
      `/providers/${encodeURIComponent(id)}/test`,
      providerTestResultSchema,
      "POST",
      { remoteModelId },
    );
  }
  refreshProviderModels(id: string, revision: number) {
    return this.request(
      `/providers/${encodeURIComponent(id)}/models/refresh`,
      providerRefreshResultSchema,
      "POST",
      { revision },
    );
  }
  models() {
    return this.request("/models", z.array(modelViewSchema));
  }
  createModel(input: Omit<ModelView, "id" | "revision">) {
    return this.request("/models", modelViewSchema, "POST", input);
  }
  patchModel(id: string, input: z.infer<typeof modelPatchSchema>) {
    return this.request(`/models/${encodeURIComponent(id)}`, modelViewSchema, "PATCH", input);
  }
  agents() {
    return this.request("/agents", z.array(agentViewSchema));
  }
  bindAgent(id: string, input: AgentBinding) {
    return this.request(
      `/agents/${encodeURIComponent(id)}/model-binding`,
      agentViewSchema,
      "PUT",
      input,
    );
  }
  conversations() {
    return this.request("/conversations", z.array(conversationViewSchema));
  }
  messages(id: string) {
    return this.request(
      `/conversations/${encodeURIComponent(id)}/messages`,
      pageSchema(messageViewSchema),
    );
  }
  runs() {
    return this.request("/runs", pageSchema(runViewSchema));
  }
  run(id: string) {
    return this.request(`/runs/${encodeURIComponent(id)}`, runViewSchema);
  }
  execution(id: string) {
    return this.request(`/runs/${encodeURIComponent(id)}/execution`, executionViewSchema);
  }
  tools() {
    return this.request("/tools", z.array(toolViewSchema));
  }
  mcpCatalog() {
    return this.request("/mcp", mcpCatalogSchema);
  }
  refreshMcp(id: string) {
    return this.request(`/mcp/${encodeURIComponent(id)}/refresh`, mcpCatalogSchema, "POST");
  }
  reviewMcp(id: string, input: McpReview) {
    return this.request(`/mcp/tools/${encodeURIComponent(id)}`, mcpCatalogSchema, "PUT", input);
  }
  deliveries() {
    return this.request("/deliveries", z.array(deliveryViewSchema));
  }
  simulate(input: SimulatorMessage) {
    return this.request("/simulator/messages", z.object({ messageId: z.string() }), "POST", input);
  }
}
