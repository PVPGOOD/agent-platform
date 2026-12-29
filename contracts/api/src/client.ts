import {
  subagentControlActionSchema,
  subagentControlResultSchema,
  supervisedWorkerViewSchema,
  type SubagentControlActionInput,
} from "./subagents.js";
import {
  regressionCatalogSchema,
  regressionReportDetailSchema,
  regressionReportSummarySchema,
  regressionRunRequestSchema,
  regressionRunStatusSchema,
  type RegressionRunRequest,
} from "./regression.js";
import {
  authLoginSchema,
  authChangePasswordSchema,
  authChangePasswordResultSchema,
  authLogoutResultSchema,
  authSessionSchema,
  authSettingsSchema,
  authSettingsUpdateSchema,
  authSetupSchema,
  type AuthChangePasswordInput,
  type AuthChangePasswordResult,
  type AuthLoginInput,
  type AuthSessionView,
  type AuthSettingsView,
  type AuthSetupInput,
} from "./auth.js";
import {
  auditRequestLogSchema,
  auditStatsSchema,
  securityEventSchema,
  type AuditRange,
  type SecurityEventType,
} from "./audit.js";
import {
  webhookDeleteResultSchema,
  webhookDeliverySchema,
  webhookEndpointSchema,
  webhookTestDraftSchema,
  type WebhookCreateInput,
  type WebhookPatchInput,
  type WebhookTestDraftInput,
} from "./webhooks.js";
import {
  builtinSecretRevealSchema,
  revealedSecretSchema,
  workspaceResponseSchema,
  type WorkspaceRequest,
} from "./mcp.js";
import { z } from "zod";
import {
  knowledgeItemsSchema,
  knowledgeQuerySchema,
  knowledgeSourcesSchema,
  type KnowledgeQuery,
} from "./knowledge.js";
import {
  dataBackupCreateSchema,
  dataBackupInfoSchema,
  dataBackupRestoreResultSchema,
  dataExportBundleSchema,
  dataExportRequestSchema,
  dataImportRequestSchema,
  dataImportResultSchema,
  dataOptimizeRequestSchema,
  dataOptimizeResultSchema,
  dataResetApplySchema,
  dataResetPreviewSchema,
  dataResetRequestSchema,
  dataResetResultSchema,
  dataStatusSchema,
  dataTableClearRequestSchema,
  dataTableClearResultSchema,
  type DataBackupCreate,
  type DataExportRequest,
  type DataImportRequest,
  type DataOptimizeRequest,
  type DataResetApply,
  type DataResetRequest,
  type DataTableClearRequest,
} from "./data.js";
import {
  extensionSettingsPatchSchema,
  extensionsOverviewSchema,
  extensionPackStatusSchema,
  skillsCatalogSchema,
  type ExtensionPack,
  type ExtensionSettingsPatch,
} from "./extensions.js";
import {
  providerViewSchema,
  providerTestResultSchema,
  openRouterUpstreamsSchema,
  providerProbeResultSchema,
  providerDeleteResultSchema,
  providerRefreshResultSchema,
  type ProviderDelete,
  type ProviderCreate,
  type ProviderPatch,
  type ProviderProbe,
} from "./providers.js";
import { modelViewSchema, modelPatchSchema, type ModelView } from "./models.js";
import {
  agentViewSchema,
  resetDefaultsResultSchema,
  type AgentBinding,
  type ResetDefaultsScope,
} from "./agents.js";
import { executionViewSchema, toolViewSchema } from "./execution.js";
import {
  memoryBatchDeleteResultSchema,
  memoryDeleteResultSchema,
  memoryParticipantSchema,
  memorySubjectSummarySchema,
  memoryVersionSchema,
  memoryViewSchema,
  sessionDigestViewSchema,
  type MemoryCreate,
  type MemoryPatch,
} from "./memory.js";
import {
  platformGroupPatchSchema,
  platformGroupSchema,
  platformUserBindAccountSchema,
  platformUserBindResultSchema,
  platformUserCreateSchema,
  platformUserDeleteResultSchema,
  platformUserPatchSchema,
  platformUserSchema,
  userConsolidationResultSchema,
  userMergeRecordSchema,
  userMergeUndoResultSchema,
  type PlatformGroupPatch,
  type PlatformUserCreate,
  type PlatformUserPatch,
} from "./users-groups.js";
import {
  agentMcpViewSchema,
  builtinMcpViewSchema,
  mcpCatalogSchema,
  type AgentMcpSelection,
  type BuiltinMcpPatch,
  type McpReview,
} from "./mcp.js";
import { mcpUiRequestSchema, mcpUiResponseSchema, type McpUiRequest } from "./mcp-ui.js";
import {
  systemBroadcastRecordSchema,
  systemContextEventSchema,
  updateEvaluateResultSchema,
  type SystemBroadcastCreate,
  type SystemEventKind,
  type UpdateEvaluateRequest,
} from "./broadcast.js";
import {
  conversationViewSchema,
  conversationPatchSchema,
  conversationUsageSchema,
  conversationDeleteResultSchema,
  conversationBatchDeleteResultSchema,
  usageDeleteRequestSchema,
  usageDeleteResultSchema,
  usageSummarySchema,
  pricingCatalogMetaSchema,
  type UsageDeleteRequest,
  recentDiagnosticsSchema,
  type UsageRange,
  deliveryViewSchema,
  errorSchema,
  healthSchema,
  updateStatusSchema,
  updateCheckSchema,
  updateNoticeGroupsSchema,
  platformRestartResultSchema,
  networkProxySettingsSchema,
  networkProxySettingsPatchSchema,
  type NetworkProxySettingsView,
  type NetworkProxySettingsPatch,
  ingestStateSchema,
  ingestStatePatchSchema,
  type IngestStatePatch,
  messageViewSchema,
  pageSchema,
  runViewSchema,
  simulatorResultSchema,
  type HealthView,
  simulatorMessageSchema,
  type SimulatorMessage,
  type UpdateAction,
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
    private readonly onUnauthorized?: () => void,
  ) {}
  private async request<T>(
    path: string,
    schema: z.ZodType<T>,
    method = "GET",
    body?: unknown,
  ): Promise<T> {
    const headers: Record<string, string> = {};
    if (body !== undefined) headers["Content-Type"] = "application/json";
    if (this.token) headers.Authorization = `Bearer ${this.token}`;
    const response = await fetch(`${this.base}${path}`, {
      method,
      headers,
      credentials: "same-origin",
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const json: unknown = await response.json();
    if (!response.ok) {
      if (response.status === 401 && !path.startsWith("/auth/")) {
        this.onUnauthorized?.();
      }
      const parsed = errorSchema.safeParse(json);
      throw new ApiError(
        response.status,
        parsed.success ? parsed.data.error.code : "HTTP_ERROR",
        parsed.success ? parsed.data.error.message : `HTTP ${response.status}`,
      );
    }
    return schema.parse(json);
  }
  authSession(): Promise<AuthSessionView> {
    return this.request("/auth/session", authSessionSchema);
  }
  setupOwner(input: AuthSetupInput): Promise<AuthSessionView> {
    return this.request("/auth/setup", authSessionSchema, "POST", authSetupSchema.parse(input));
  }
  login(input: AuthLoginInput): Promise<AuthSessionView> {
    return this.request("/auth/login", authSessionSchema, "POST", authLoginSchema.parse(input));
  }
  changePassword(input: AuthChangePasswordInput): Promise<AuthChangePasswordResult> {
    return this.request(
      "/auth/password",
      authChangePasswordResultSchema,
      "POST",
      authChangePasswordSchema.parse(input),
    );
  }
  logout() {
    return this.request("/auth/logout", authLogoutResultSchema, "POST");
  }
  authSettings(): Promise<AuthSettingsView> {
    return this.request("/auth/settings", authSettingsSchema);
  }
  networkProxySettings(): Promise<NetworkProxySettingsView> {
    return this.request("/system/network-proxy", networkProxySettingsSchema);
  }
  updateNetworkProxySettings(input: NetworkProxySettingsPatch): Promise<NetworkProxySettingsView> {
    return this.request(
      "/system/network-proxy",
      networkProxySettingsSchema,
      "PUT",
      networkProxySettingsPatchSchema.parse(input),
    );
  }
  updateAuthSettings(publicOrigins: string[]): Promise<AuthSettingsView> {
    return this.request(
      "/auth/settings",
      authSettingsSchema,
      "PUT",
      authSettingsUpdateSchema.parse({ publicOrigins }),
    );
  }
  auditStats(range: AuditRange = "24h") {
    return this.request(`/audit/stats?range=${encodeURIComponent(range)}`, auditStatsSchema);
  }
  auditRequests(params?: {
    limit?: number;
    statusGroup?: "all" | "2xx" | "4xx" | "5xx" | "401";
    search?: string;
  }) {
    const query = new URLSearchParams();
    if (params?.limit) query.set("limit", String(params.limit));
    if (params?.statusGroup && params.statusGroup !== "all")
      query.set("statusGroup", params.statusGroup);
    if (params?.search?.trim()) query.set("search", params.search.trim());
    const suffix = query.size ? `?${query}` : "";
    return this.request(`/audit/requests${suffix}`, z.array(auditRequestLogSchema));
  }
  securityEvents(params?: { limit?: number; eventType?: SecurityEventType }) {
    const query = new URLSearchParams();
    if (params?.limit) query.set("limit", String(params.limit));
    if (params?.eventType) query.set("eventType", params.eventType);
    const suffix = query.size ? `?${query}` : "";
    return this.request(`/audit/security-events${suffix}`, z.array(securityEventSchema));
  }
  webhooks() {
    return this.request("/webhooks", z.array(webhookEndpointSchema));
  }
  createWebhook(input: WebhookCreateInput) {
    return this.request("/webhooks", webhookEndpointSchema, "POST", input);
  }
  updateWebhook(id: string, input: WebhookPatchInput) {
    return this.request(
      `/webhooks/${encodeURIComponent(id)}`,
      webhookEndpointSchema,
      "PATCH",
      input,
    );
  }
  deleteWebhook(id: string) {
    return this.request(`/webhooks/${encodeURIComponent(id)}`, webhookDeleteResultSchema, "DELETE");
  }
  testWebhook(id: string) {
    return this.request(
      `/webhooks/${encodeURIComponent(id)}/test`,
      webhookDeliverySchema,
      "POST",
      {},
    );
  }
  testWebhookDraft(input: WebhookTestDraftInput) {
    return this.request(
      "/webhooks/test",
      webhookDeliverySchema,
      "POST",
      webhookTestDraftSchema.parse(input),
    );
  }
  webhookDeliveries(limit = 50) {
    return this.request(`/webhooks/deliveries?limit=${limit}`, z.array(webhookDeliverySchema));
  }
  health(): Promise<HealthView> {
    return this.request("/health", healthSchema);
  }
  updateStatus() {
    return this.request("/updates", updateStatusSchema);
  }
  checkForUpdate() {
    return this.request("/updates/check", updateCheckSchema, "POST");
  }
  controlUpdate(action: UpdateAction) {
    return this.request(`/updates/${action}`, updateCheckSchema, "POST");
  }
  updateNoticeGroups() {
    return this.request("/updates/notice-groups", updateNoticeGroupsSchema);
  }
  setUpdateNoticeGroups(groupIds: string[]) {
    return this.request("/updates/notice-groups", updateNoticeGroupsSchema, "PUT", groupIds);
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
  checkProviderKey(id: string) {
    return this.request(
      `/providers/${encodeURIComponent(id)}/check-key`,
      providerProbeResultSchema,
      "POST",
    );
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
  openRouterUpstreams(id: string, remoteModelId: string) {
    return this.request(
      `/providers/${encodeURIComponent(id)}/upstreams`,
      openRouterUpstreamsSchema,
      "POST",
      { remoteModelId },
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
  resetDefaultConfiguration(scope: ResetDefaultsScope = "all") {
    return this.request("/configuration/reset-defaults", resetDefaultsResultSchema, "POST", {
      scope,
    });
  }
  conversations() {
    return this.request("/conversations", z.array(conversationViewSchema));
  }

  knowledge(input: KnowledgeQuery = {}) {
    const { query, tag, since, conversationKey } = knowledgeQuerySchema.parse(input);
    const params = new URLSearchParams();
    if (query) params.set("query", query);
    if (tag) params.set("tag", tag);
    if (since) params.set("since", since);
    if (conversationKey) params.set("conversationKey", conversationKey);
    return this.request(`/knowledge${params.size ? `?${params}` : ""}`, knowledgeItemsSchema);
  }

  knowledgeSources() {
    return this.request("/knowledge/sources", knowledgeSourcesSchema);
  }
  renameConversation(id: string, name: string) {
    return this.request(
      `/conversations/${encodeURIComponent(id)}`,
      conversationViewSchema,
      "PATCH",
      conversationPatchSchema.parse({ name }),
    );
  }
  users() {
    return this.request("/users", z.array(platformUserSchema));
  }
  createUser(input: PlatformUserCreate) {
    return this.request(
      "/users",
      platformUserSchema,
      "POST",
      platformUserCreateSchema.parse(input),
    );
  }
  updateUser(id: string, input: PlatformUserPatch) {
    return this.request(
      `/users/${encodeURIComponent(id)}`,
      platformUserSchema,
      "PATCH",
      platformUserPatchSchema.parse(input),
    );
  }
  deleteUser(id: string) {
    return this.request(
      `/users/${encodeURIComponent(id)}`,
      platformUserDeleteResultSchema,
      "DELETE",
    );
  }
  bindUserAccount(userId: string, accountId: string, consolidateMemory = true) {
    return this.request(
      `/users/${encodeURIComponent(userId)}/accounts`,
      platformUserBindResultSchema,
      "POST",
      platformUserBindAccountSchema.parse({ accountId, consolidateMemory }),
    );
  }
  unbindUserAccount(accountId: string) {
    return this.request(
      `/users/accounts/${encodeURIComponent(accountId)}`,
      platformUserSchema,
      "DELETE",
    );
  }
  consolidateUserMemories(userId: string) {
    return this.request(
      `/users/${encodeURIComponent(userId)}/consolidate-memory`,
      userConsolidationResultSchema,
      "POST",
    );
  }
  userMerges() {
    return this.request("/users/merges", z.array(userMergeRecordSchema));
  }
  undoUserMerge(mergeId: string) {
    return this.request(
      `/users/merges/${encodeURIComponent(mergeId)}/undo`,
      userMergeUndoResultSchema,
      "POST",
    );
  }
  groups(kind?: "group" | "private") {
    const query = kind ? `?kind=${encodeURIComponent(kind)}` : "";
    return this.request(`/groups${query}`, z.array(platformGroupSchema));
  }
  updateGroup(conversationKey: string, input: PlatformGroupPatch) {
    return this.request(
      `/groups/${encodeURIComponent(conversationKey)}`,
      platformGroupSchema,
      "PATCH",
      platformGroupPatchSchema.parse(input),
    );
  }
  memories(conversation: string, options?: { includeRetired?: boolean }) {
    const query = options?.includeRetired ? "?includeRetired=true" : "";
    return this.request(
      `/conversations/${encodeURIComponent(conversation)}/memory${query}`,
      z.array(memoryViewSchema),
    );
  }
  sessionDigests(conversation: string, limit = 12) {
    return this.request(
      `/conversations/${encodeURIComponent(conversation)}/digests?limit=${encodeURIComponent(String(limit))}`,
      z.array(sessionDigestViewSchema),
    );
  }
  deleteSessionDigest(conversation: string, digestId: string) {
    return this.request(
      `/conversations/${encodeURIComponent(conversation)}/digests/${encodeURIComponent(digestId)}`,
      memoryDeleteResultSchema,
      "DELETE",
    );
  }
  memorySubjects() {
    return this.request("/memory/subjects", z.array(memorySubjectSummarySchema));
  }
  subjectMemories(subject: string, options?: { includeRetired?: boolean }) {
    const query = options?.includeRetired ? "?includeRetired=true" : "";
    return this.request(
      `/memory/subjects/${encodeURIComponent(subject)}${query}`,
      z.array(memoryViewSchema),
    );
  }
  memoryParticipants(conversation: string) {
    return this.request(
      `/conversations/${encodeURIComponent(conversation)}/memory/participants`,
      z.array(memoryParticipantSchema),
    );
  }
  memoryHistory(conversation: string, item: string) {
    return this.request(
      `/conversations/${encodeURIComponent(conversation)}/memory/${encodeURIComponent(item)}`,
      z.array(memoryVersionSchema),
    );
  }
  createMemory(conversation: string, input: MemoryCreate) {
    return this.request(
      `/conversations/${encodeURIComponent(conversation)}/memory`,
      memoryViewSchema,
      "POST",
      input,
    );
  }
  reviseMemory(conversation: string, item: string, input: MemoryPatch) {
    return this.request(
      `/conversations/${encodeURIComponent(conversation)}/memory/${encodeURIComponent(item)}`,
      memoryViewSchema,
      "PATCH",
      input,
    );
  }
  restoreMemory(conversation: string, item: string) {
    return this.request(
      `/conversations/${encodeURIComponent(conversation)}/memory/${encodeURIComponent(item)}/restore`,
      memoryViewSchema,
      "POST",
    );
  }
  deleteMemory(conversation: string, item: string) {
    return this.request(
      `/conversations/${encodeURIComponent(conversation)}/memory/${encodeURIComponent(item)}`,
      memoryDeleteResultSchema,
      "DELETE",
    );
  }
  deleteMemories(conversation: string, ids: string[]) {
    return this.request(
      `/conversations/${encodeURIComponent(conversation)}/memory/batch-delete`,
      memoryBatchDeleteResultSchema,
      "POST",
      { ids },
    );
  }
  clearMemories(conversation: string) {
    return this.request(
      `/conversations/${encodeURIComponent(conversation)}/memory`,
      memoryBatchDeleteResultSchema,
      "DELETE",
    );
  }
  conversationUsage(id: string) {
    return this.request(`/conversations/${encodeURIComponent(id)}/usage`, conversationUsageSchema);
  }
  usageSummary(range?: UsageRange) {
    const query = range && range !== "all" ? `?range=${encodeURIComponent(range)}` : "";
    return this.request(`/usage/summary${query}`, usageSummarySchema);
  }
  refreshUsagePricing() {
    return this.request("/usage/pricing/refresh", pricingCatalogMetaSchema, "POST");
  }
  deleteUsage(input: UsageDeleteRequest) {
    return this.request("/usage/delete", usageDeleteResultSchema, "POST", input);
  }
  recentDiagnostics(params?: {
    limit?: number;
    connectorId?: string;
    conversationId?: string;
    includeRaw?: boolean;
  }) {
    const query = new URLSearchParams();
    if (params?.limit !== undefined) query.set("limit", String(params.limit));
    if (params?.connectorId) query.set("connectorId", params.connectorId);
    if (params?.conversationId) query.set("conversationId", params.conversationId);
    if (params?.includeRaw === false) query.set("includeRaw", "0");
    const suffix = query.size ? `?${query}` : "";
    return this.request(`/diagnostics/recent${suffix}`, recentDiagnosticsSchema);
  }
  deleteConversation(id: string) {
    return this.request(
      `/conversations/${encodeURIComponent(id)}`,
      conversationDeleteResultSchema,
      "DELETE",
    );
  }
  deleteConversations(ids: string[]) {
    return this.request(
      "/conversations/batch-delete",
      conversationBatchDeleteResultSchema,
      "POST",
      { ids },
    );
  }
  messages(id: string, cursor?: string) {
    const query = cursor ? `?cursor=${encodeURIComponent(cursor)}` : "";
    return this.request(
      `/conversations/${encodeURIComponent(id)}/messages${query}`,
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
  agentMcp(id: string) {
    return this.request(`/agents/${encodeURIComponent(id)}/mcp`, agentMcpViewSchema);
  }
  saveAgentMcp(id: string, input: AgentMcpSelection) {
    return this.request(`/agents/${encodeURIComponent(id)}/mcp`, agentMcpViewSchema, "PUT", input);
  }
  workspace(input: WorkspaceRequest) {
    return this.request("/mcp/sandbox/workspace", workspaceResponseSchema, "POST", input);
  }
  builtinMcps() {
    return this.request("/mcp/builtins", z.array(builtinMcpViewSchema));
  }
  saveBuiltinMcp(id: string, input: BuiltinMcpPatch) {
    return this.request(
      `/mcp/builtins/${encodeURIComponent(id)}`,
      builtinMcpViewSchema,
      "PATCH",
      input,
    );
  }
  checkBuiltinMcp(id: string) {
    return this.request(
      `/mcp/builtins/${encodeURIComponent(id)}/check`,
      builtinMcpViewSchema,
      "POST",
      {},
    );
  }
  mcpUiView(id: string, viewId: string, input?: Partial<McpUiRequest>) {
    return this.request(
      `/mcp/builtins/${encodeURIComponent(id)}/ui/${encodeURIComponent(viewId)}`,
      mcpUiResponseSchema,
      "POST",
      mcpUiRequestSchema.parse(input ?? {}),
    );
  }
  mcpAction(id: string, actionId: string, payload?: unknown) {
    return this.request(
      `/mcp/builtins/${encodeURIComponent(id)}/action/${encodeURIComponent(actionId)}`,
      z.object({ ok: z.literal(true), data: z.unknown() }),
      "POST",
      payload ?? {},
    );
  }
  refreshMcp(id: string) {
    return this.request(`/mcp/${encodeURIComponent(id)}/refresh`, mcpCatalogSchema, "POST");
  }
  setMcpEnabled(id: string, revision: number, enabled: boolean) {
    return this.request(`/mcp/${encodeURIComponent(id)}`, mcpCatalogSchema, "PATCH", {
      revision,
      enabled,
    });
  }
  reviewMcp(id: string, input: McpReview) {
    return this.request(`/mcp/tools/${encodeURIComponent(id)}`, mcpCatalogSchema, "PUT", input);
  }
  deliveries() {
    return this.request("/deliveries", z.array(deliveryViewSchema));
  }
  simulate(input: SimulatorMessage) {
    return this.request(
      "/simulator/messages",
      simulatorResultSchema,
      "POST",
      simulatorMessageSchema.parse(input),
    );
  }
  systemBroadcasts(params?: { limit?: number; kind?: SystemEventKind }) {
    const query = new URLSearchParams();
    if (params?.limit !== undefined) query.set("limit", String(params.limit));
    if (params?.kind) query.set("kind", params.kind);
    const suffix = query.size ? `?${query}` : "";
    return this.request(`/system/broadcasts${suffix}`, z.array(systemBroadcastRecordSchema));
  }
  sendSystemBroadcast(input: SystemBroadcastCreate) {
    return this.request("/system/broadcasts", systemBroadcastRecordSchema, "POST", input);
  }
  conversationSystemEvents(conversation: string) {
    return this.request(
      `/conversations/${encodeURIComponent(conversation)}/system-events`,
      z.array(systemContextEventSchema),
    );
  }
  evaluateSystemUpdate(input?: Partial<UpdateEvaluateRequest>) {
    return this.request(
      "/system/updates/evaluate",
      updateEvaluateResultSchema,
      "POST",
      input ?? {},
    );
  }
  dataStatus() {
    return this.request("/data/status", dataStatusSchema);
  }
  createDataBackup(input?: DataBackupCreate) {
    return this.request(
      "/data/backups",
      dataBackupInfoSchema,
      "POST",
      dataBackupCreateSchema.parse(input ?? {}),
    );
  }
  restoreDataBackup(id: string) {
    return this.request(
      `/data/backups/${encodeURIComponent(id)}/restore`,
      dataBackupRestoreResultSchema,
      "POST",
    );
  }
  previewDataReset(input: DataResetRequest) {
    return this.request(
      "/data/reset/preview",
      dataResetPreviewSchema,
      "POST",
      dataResetRequestSchema.parse(input),
    );
  }
  applyDataReset(input: DataResetApply) {
    return this.request(
      "/data/reset/apply",
      dataResetResultSchema,
      "POST",
      dataResetApplySchema.parse(input),
    );
  }
  exportDataBundle(input?: DataExportRequest) {
    return this.request(
      "/data/export",
      dataExportBundleSchema,
      "POST",
      dataExportRequestSchema.parse(input ?? {}),
    );
  }
  async exportDataBundleWithProgress(
    input: DataExportRequest,
    onProgress?: (info: { receivedBytes: number; totalBytes: number | null }) => void,
  ) {
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (this.token) headers.Authorization = `Bearer ${this.token}`;
    const response = await fetch(`${this.base}/data/export`, {
      method: "POST",
      headers,
      credentials: "same-origin",
      body: JSON.stringify(dataExportRequestSchema.parse(input)),
    });
    if (!response.ok) {
      if (response.status === 401) this.onUnauthorized?.();
      let json: unknown;
      try {
        json = await response.json();
      } catch {
        json = undefined;
      }
      const parsed = errorSchema.safeParse(json);
      throw new ApiError(
        response.status,
        parsed.success ? parsed.data.error.code : "HTTP_ERROR",
        parsed.success ? parsed.data.error.message : `HTTP ${response.status}`,
      );
    }
    const totalHeader = Number(response.headers.get("content-length"));
    const totalBytes = Number.isFinite(totalHeader) && totalHeader > 0 ? totalHeader : null;
    if (!response.body || !onProgress) {
      const text = await response.text();
      onProgress?.({ receivedBytes: text.length, totalBytes: totalBytes ?? text.length });
      return dataExportBundleSchema.parse(JSON.parse(text));
    }
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let receivedBytes = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        chunks.push(value);
        receivedBytes += value.byteLength;
        onProgress({ receivedBytes, totalBytes });
      }
    }
    const merged = new Uint8Array(receivedBytes);
    let offset = 0;
    for (const chunk of chunks) {
      merged.set(chunk, offset);
      offset += chunk.byteLength;
    }
    const text = new TextDecoder().decode(merged);
    return dataExportBundleSchema.parse(JSON.parse(text));
  }
  importDataBundle(input: DataImportRequest) {
    return this.request(
      "/data/import",
      dataImportResultSchema,
      "POST",
      dataImportRequestSchema.parse(input),
    );
  }
  async importDataBundleWithProgress(
    input: DataImportRequest,
    options?: {
      gzip?: boolean;
      onProgress?: (info: {
        phase: "compressing" | "uploading" | "applying";
        loaded: number;
        total: number;
        rawBytes: number;
        wireBytes: number;
      }) => void;
    },
  ) {
    const validated = dataImportRequestSchema.parse(input);
    const jsonBytes = new TextEncoder().encode(JSON.stringify(validated));
    const rawBytes = jsonBytes.byteLength;
    let bodyBytes: Uint8Array = jsonBytes;
    let contentEncoding: string | undefined;

    if (options?.gzip !== false && typeof CompressionStream === "function") {
      options?.onProgress?.({
        phase: "compressing",
        loaded: 0,
        total: rawBytes,
        rawBytes,
        wireBytes: rawBytes,
      });
      const stream = new Blob([jsonBytes]).stream().pipeThrough(new CompressionStream("gzip"));
      const compressed = new Uint8Array(await new Response(stream).arrayBuffer());
      if (compressed.byteLength > 0 && compressed.byteLength < rawBytes) {
        bodyBytes = compressed;
        contentEncoding = "gzip";
      }
    }
    const wireBytes = bodyBytes.byteLength;
    const cfSafeBytes = 95 * 1024 * 1024;
    if (wireBytes > cfSafeBytes) {
      throw new ApiError(
        413,
        "PAYLOAD_TOO_LARGE",
        `压缩后体积仍达 ${(wireBytes / 1048576).toFixed(1)} MiB，超过 Cloudflare Tunnel 100 MB 硬上限；请取消勾选低价值域（如聊天执行记录）后重试。`,
      );
    }

    type XhrLike = {
      open(method: string, url: string, async: boolean): void;
      withCredentials: boolean;
      timeout: number;
      status: number;
      responseText: string;
      setRequestHeader(name: string, value: string): void;
      send(body: Blob): void;
      upload: {
        onprogress:
          ((event: { lengthComputable: boolean; loaded: number; total: number }) => void) | null;
        onload: (() => void) | null;
      };
      onerror: (() => void) | null;
      ontimeout: (() => void) | null;
      onload: (() => void) | null;
    };
    const XhrCtor = (globalThis as { XMLHttpRequest?: new () => XhrLike }).XMLHttpRequest;
    if (!XhrCtor) {
      options?.onProgress?.({
        phase: "applying",
        loaded: wireBytes,
        total: wireBytes,
        rawBytes,
        wireBytes,
      });
      return this.importDataBundle(validated);
    }

    return new Promise<z.infer<typeof dataImportResultSchema>>((resolve, reject) => {
      const xhr = new XhrCtor();
      xhr.open("POST", `${this.base}/data/import`, true);
      xhr.withCredentials = true;
      xhr.setRequestHeader("Content-Type", "application/json");
      if (contentEncoding) xhr.setRequestHeader("Content-Encoding", contentEncoding);
      if (this.token) xhr.setRequestHeader("Authorization", `Bearer ${this.token}`);
      xhr.upload.onprogress = (event) => {
        const total = event.lengthComputable ? event.total : wireBytes;
        const loaded = Math.min(event.loaded, total);
        options?.onProgress?.({
          phase: loaded >= total && total > 0 ? "applying" : "uploading",
          loaded,
          total,
          rawBytes,
          wireBytes,
        });
      };
      xhr.upload.onload = () => {
        options?.onProgress?.({
          phase: "applying",
          loaded: wireBytes,
          total: wireBytes,
          rawBytes,
          wireBytes,
        });
      };
      xhr.onerror = () => {
        reject(new ApiError(0, "NETWORK_ERROR", "网络中断，导入请求未送达服务端。"));
      };
      xhr.ontimeout = () => {
        reject(
          new ApiError(0, "TIMEOUT", "上传或应用超时，请尝试仅导出高价值域并开启 gzip 压缩。"),
        );
      };
      xhr.timeout = 180_000;
      xhr.onload = () => {
        let json: unknown;
        try {
          json = JSON.parse(xhr.responseText);
        } catch {
          json = undefined;
        }
        if (xhr.status >= 200 && xhr.status < 300) {
          const parsed = dataImportResultSchema.safeParse(json);
          if (parsed.success) resolve(parsed.data);
          else reject(new ApiError(xhr.status, "INVALID_RESPONSE", "服务端响应格式异常。"));
          return;
        }
        if (xhr.status === 401) this.onUnauthorized?.();
        const parsed = errorSchema.safeParse(json);
        const fallback =
          xhr.status === 413
            ? "数据包体积超出限制（413），请取消勾选低价值域（如执行记录）或开启 gzip 压缩后重试。"
            : xhr.status === 524
              ? "Cloudflare Tunnel 等待源站响应超时（524），请改用单域分批导入。"
              : `HTTP ${xhr.status}`;
        reject(
          new ApiError(
            xhr.status,
            parsed.success
              ? parsed.data.error.code
              : xhr.status === 413
                ? "PAYLOAD_TOO_LARGE"
                : "HTTP_ERROR",
            parsed.success ? parsed.data.error.message : fallback,
          ),
        );
      };
      const copy = new Uint8Array(bodyBytes.byteLength);
      copy.set(bodyBytes);
      xhr.send(new Blob([copy], { type: "application/json" }));
    });
  }
  optimizeData(input: DataOptimizeRequest) {
    return this.request(
      "/data/optimize",
      dataOptimizeResultSchema,
      "POST",
      dataOptimizeRequestSchema.parse(input),
    );
  }
  clearTableData(input: DataTableClearRequest) {
    return this.request(
      "/data/tables/clear",
      dataTableClearResultSchema,
      "POST",
      dataTableClearRequestSchema.parse(input),
    );
  }
  extensionsStatus() {
    return this.request("/extensions", extensionsOverviewSchema);
  }
  patchExtensionsSettings(input: ExtensionSettingsPatch) {
    return this.request(
      "/extensions/settings",
      extensionsOverviewSchema,
      "PATCH",
      extensionSettingsPatchSchema.parse(input),
    );
  }
  checkExtension(pack: ExtensionPack) {
    return this.request(`/extensions/${pack}/check`, extensionPackStatusSchema, "POST");
  }
  downloadExtension(pack: ExtensionPack) {
    return this.request(`/extensions/${pack}/download`, extensionPackStatusSchema, "POST");
  }
  applyExtension(pack: ExtensionPack) {
    return this.request(`/extensions/${pack}/apply`, extensionPackStatusSchema, "POST");
  }
  rollbackExtension(pack: ExtensionPack) {
    return this.request(`/extensions/${pack}/rollback`, extensionPackStatusSchema, "POST");
  }
  checkExtensionHealth(pack: ExtensionPack) {
    return this.request(`/extensions/${pack}/health`, extensionPackStatusSchema, "POST");
  }
  skillsCatalog() {
    return this.request("/skills", skillsCatalogSchema);
  }
  revealProviderKey(id: string) {
    return this.request(
      `/providers/${encodeURIComponent(id)}/reveal-key`,
      revealedSecretSchema,
      "POST",
      {},
    );
  }
  revealBuiltinSecret(mcpId: string, key: string) {
    return this.request(
      `/mcp/builtins/${encodeURIComponent(mcpId)}/reveal-secret`,
      revealedSecretSchema,
      "POST",
      builtinSecretRevealSchema.parse({ key }),
    );
  }
  restartPlatform() {
    return this.request("/system/restart", platformRestartResultSchema, "POST", {});
  }
  conversationIngestState(conversationId: string) {
    return this.request(
      `/conversations/${encodeURIComponent(conversationId)}/ingest-state`,
      ingestStateSchema,
    );
  }
  updateConversationIngestState(conversationId: string, input: IngestStatePatch) {
    return this.request(
      `/conversations/${encodeURIComponent(conversationId)}/ingest-state`,
      ingestStateSchema,
      "PUT",
      ingestStatePatchSchema.parse(input),
    );
  }
  conversationSubagents(conversationId: string) {
    return this.request(
      `/conversations/${encodeURIComponent(conversationId)}/subagents`,
      z.array(supervisedWorkerViewSchema),
    );
  }
  controlSubagent(workerId: string, input: SubagentControlActionInput) {
    return this.request(
      `/subagents/${encodeURIComponent(workerId)}/control`,
      subagentControlResultSchema,
      "POST",
      subagentControlActionSchema.parse(input),
    );
  }
  regressionReports() {
    return this.request("/regression/reports", z.array(regressionReportSummarySchema));
  }
  regressionReport(id: string) {
    return this.request(
      `/regression/reports/${encodeURIComponent(id)}`,
      regressionReportDetailSchema,
    );
  }
  regressionReportRuns(id: string) {
    return this.request(
      `/regression/reports/${encodeURIComponent(id)}/runs`,
      z.array(runViewSchema),
    );
  }
  regressionReportRun(id: string, runId: string) {
    return this.request(
      `/regression/reports/${encodeURIComponent(id)}/runs/${encodeURIComponent(runId)}`,
      runViewSchema,
    );
  }
  regressionReportRunExecution(id: string, runId: string) {
    return this.request(
      `/regression/reports/${encodeURIComponent(id)}/runs/${encodeURIComponent(runId)}/execution`,
      executionViewSchema,
    );
  }
  deleteRegressionReport(id: string) {
    return this.request(
      `/regression/reports/${encodeURIComponent(id)}`,
      z.object({ deleted: z.boolean(), id: z.string() }),
      "DELETE",
    );
  }
  regressionCatalog() {
    return this.request("/regression/catalog", regressionCatalogSchema);
  }
  regressionStatus() {
    return this.request("/regression/status", regressionRunStatusSchema);
  }
  startRegressionRun(input: RegressionRunRequest) {
    return this.request(
      "/regression/run",
      regressionRunStatusSchema,
      "POST",
      regressionRunRequestSchema.parse(input),
    );
  }
  stopRegressionRun() {
    return this.request("/regression/stop", regressionRunStatusSchema, "POST", {});
  }
}
