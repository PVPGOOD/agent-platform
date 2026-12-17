import { z } from "zod";
import type { FastifyInstance, FastifyRequest, HTTPMethods } from "fastify";
import {
  agentBindingSchema,
  agentViewSchema,
  resetDefaultsRequestSchema,
  resetDefaultsResultSchema,
  conversationViewSchema,
  conversationPatchSchema,
  conversationUsageSchema,
  conversationDeleteResultSchema,
  conversationBatchDeleteSchema,
  conversationBatchDeleteResultSchema,
  usageDeleteRequestSchema,
  usageDeleteResultSchema,
  usageRangeSchema,
  usageSummarySchema,
  legacyScanResultSchema,
  legacyCleanupRequestSchema,
  legacyCleanupResultSchema,
  recentDiagnosticsSchema,
  deliveryViewSchema,
  errorSchema,
  healthSchema,
  type BuildInfo,
  updateCheckSchema,
  updateNoticeGroupsSchema,
  updateStatusSchema,
  updateActionSchema,
  messageViewSchema,
  memoryCreateSchema,
  memoryBatchDeleteResultSchema,
  memoryBatchDeleteSchema,
  memoryDeleteResultSchema,
  memoryMigrateResultSchema,
  memoryMigrationStatusSchema,
  memoryParticipantSchema,
  memoryPatchSchema,
  memorySubjectSummarySchema,
  memoryVersionSchema,
  memoryViewSchema,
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
  simulatorResultSchema,
  executionViewSchema,
  toolViewSchema,
  mcpCatalogSchema,
  mcpSwitchSchema,
  searchMcpSchema,
  searchMcpPatchSchema,
  searchMcpCheckSchema,
  builtinMcpViewSchema,
  builtinMcpPatchSchema,
  infoFeedsPreviewSchema,
  agentMcpSelectionSchema,
  agentMcpViewSchema,
  mcpReviewSchema,
  systemBroadcastCreateSchema,
  systemBroadcastRecordSchema,
  systemContextEventSchema,
  systemEventKindSchema,
  updateEvaluateRequestSchema,
  updateEvaluateResultSchema,
} from "@agent-platform/api-contracts";
import { messageText } from "@agent-platform/protocol";
import {
  resolveContextBudget,
  type AgentPlatform,
  type agentToolCatalog,
} from "@agent-platform/core";
import type { PlatformStore } from "@agent-platform/store";
import type { ConfigurationService } from "../configuration.js";
import {
  BUILTIN_MOCK_CONNECTOR_ID,
  connectorHttpUrl,
  type ConnectorManager,
} from "../connectors/manager.js";
import { HttpError } from "../errors.js";
import type { McpExtensions } from "../mcp.js";
import type { SearchMcpConfiguration } from "../search-mcp.js";
import type { BuiltinMcpRegistry } from "../builtin-mcp.js";
import type { InfoFeedsMcpConfiguration } from "../info-feeds-mcp.js";
import type { AgentMcp } from "../agent-mcp.js";
import type { UpdateControl } from "../updates.js";
import type { SystemBroadcastService } from "../system-broadcast.js";
import { buildUsageSummary, deleteUsageData } from "../usage-analytics.js";
import { LegacyMaintenanceService } from "../maintenance.js";

export function registerRoutes(
  app: FastifyInstance,
  dependencies: {
    store: PlatformStore;
    platform: AgentPlatform;
    build: BuildInfo | undefined;
    configuration: ConfigurationService;
    connector: ConnectorManager;
    tools: typeof agentToolCatalog;
    mcp: McpExtensions;
    searchMcp: SearchMcpConfiguration;
    builtinMcps: BuiltinMcpRegistry;
    infoFeedsMcp: InfoFeedsMcpConfiguration;
    agentMcp: AgentMcp;
    updates: UpdateControl | undefined;
    broadcasts: SystemBroadcastService;
    regressionDir?: string | undefined;
  },
): void {
  const {
    store,
    platform,
    configuration,
    connector,
    tools,
    mcp,
    searchMcp,
    builtinMcps,
    infoFeedsMcp,
    agentMcp,
    updates,
    broadcasts,
  } = dependencies;
  const maintenance = new LegacyMaintenanceService(
    store,
    configuration,
    agentMcp,
    dependencies.regressionDir,
  );
  const enrichRuns = <T extends ReturnType<typeof store.runs.page>["items"][number]>(
    runs: readonly T[],
  ) => {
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
        provider?.name ??
        (providerId === "mock" ? "本地 Mock" : providerId ? providerId : undefined);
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
  };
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
  route(
    "GET",
    "/updates",
    updateStatusSchema,
    async () =>
      updates?.status() ?? {
        version: null,
        targetVersion: null,
        checkedAt: null,
        state: "unmanaged",
      },
  );
  for (const action of ["check", ...updateActionSchema.options] as const) {
    route("POST", `/updates/${action}`, updateCheckSchema, async () => {
      const accepted = updates?.control
        ? await updates.control(action)
        : action === "check" && updates?.requestCheck();
      if (!accepted)
        throw new HttpError(409, "UPDATE_UNAVAILABLE", "当前更新状态不支持此操作，或更新器未连接");
      return { queued: true };
    });
  }
  route("GET", "/updates/notice-groups", updateNoticeGroupsSchema, () =>
    store.groups.updateNoticeTargets().map((g) => g.conversationKey),
  );
  route(
    "PUT",
    "/updates/notice-groups",
    updateNoticeGroupsSchema,
    (request) => {
      const parsed = updateNoticeGroupsSchema.parse(request.body);
      return store.groups.setUpdateNoticeGroups(parsed).map((g) => g.conversationKey);
    },
    updateNoticeGroupsSchema,
  );
  route("GET", "/system/broadcasts", z.array(systemBroadcastRecordSchema), (request) => {
    const q = z
      .object({
        limit: z.coerce.number().int().min(1).max(100).optional(),
        kind: systemEventKindSchema.optional(),
      })
      .parse(request.query);
    return broadcasts.list({ limit: q.limit, kind: q.kind });
  });
  route(
    "POST",
    "/system/broadcasts",
    systemBroadcastRecordSchema,
    (request) => {
      const input = systemBroadcastCreateSchema.parse(request.body);
      return broadcasts.emit({
        kind: input.kind,
        mode: input.mode,
        title: input.title,
        content: input.content,
        target: input.target,
        ...(input.payload ? { payload: input.payload } : {}),
        ...(input.dedupKey ? { dedupKey: input.dedupKey } : {}),
      });
    },
    systemBroadcastCreateSchema,
  );
  route("GET", "/conversations/:id/system-events", z.array(systemContextEventSchema), (request) =>
    broadcasts.contextEventsFor(id(request)),
  );
  route(
    "POST",
    "/system/updates/evaluate",
    updateEvaluateResultSchema,
    (request) => {
      const input = updateEvaluateRequestSchema.parse(request.body ?? {});
      return broadcasts.evaluateUpdate({
        autoApply: input.autoApply,
        allowBroadcast: input.allowBroadcast,
      });
    },
    updateEvaluateRequestSchema,
  );
  route("GET", "/health", healthSchema, () => ({
    ok: true,
    build: dependencies.build,
    connector: connector.status(),
    connectors: connector.statuses(),
  }));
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
  route("POST", "/providers/:id/check-key", providerProbeResultSchema, (request) =>
    configuration.checkProviderKey(id(request)),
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
  route(
    "POST",
    "/configuration/reset-defaults",
    resetDefaultsResultSchema,
    (request) => {
      const { scope } = resetDefaultsRequestSchema.parse(request.body);
      if (scope === "persona") {
        return { scope, agents: configuration.resetDefaults("persona") };
      }
      if (scope === "agents") {
        return { scope, agents: configuration.resetDefaults("agents") };
      }
      if (scope === "mcp") {
        agentMcp.resetDefaults();
        builtinMcps.resetDefaults();
        return { scope, agents: configuration.agents() };
      }
      const agents = configuration.resetDefaults("all");
      agentMcp.resetDefaults();
      builtinMcps.resetDefaults();
      return { scope, agents };
    },
    resetDefaultsRequestSchema,
  );
  route("GET", "/conversations", z.array(conversationViewSchema), () =>
    store.archive.conversations(),
  );
  const memoryId = (request: FastifyRequest) =>
    z.object({ memoryId: z.uuid() }).parse(request.params).memoryId;
  const memoryResult = <T>(result: T | "missing" | "conflict"): T => {
    if (result === "missing") throw new HttpError(404, "NOT_FOUND", "找不到会话或记忆");
    if (result === "conflict")
      throw new HttpError(409, "REVISION_CONFLICT", "记忆已更新或已存在，请刷新后再试");
    return result;
  };
  const enrichMemory = <T extends Parameters<typeof platform.memory.scoreEntry>[0]>(entry: T) => ({
    ...entry,
    ...platform.memory.scoreEntry(entry),
  });
  const includeRetiredQuery = (request: FastifyRequest) =>
    z.object({ includeRetired: z.enum(["true", "false"]).optional() }).parse(request.query)
      .includeRetired === "true";
  const subjectParam = (request: FastifyRequest) =>
    z.object({ subject: z.string().min(1).max(1024) }).parse(request.params).subject;
  const accountIdParam = (request: FastifyRequest) =>
    z.object({ accountId: z.string().min(1).max(1024) }).parse(request.params).accountId;

  // ── Canonical Platform Users & Groups management ──
  route("GET", "/users", z.array(platformUserSchema), () => store.users.list());
  route(
    "POST",
    "/users",
    platformUserSchema,
    (request) => {
      const input = platformUserCreateSchema.parse(request.body);
      const created = store.users.create({
        displayName: input.displayName,
        ...(input.role ? { role: input.role } : {}),
        ...(input.notes !== undefined ? { notes: input.notes } : {}),
      });
      if (created === "duplicate_name") {
        throw new HttpError(
          409,
          "DUPLICATE_USER_NAME",
          "已存在同名平台身份，请使用唯一名称或直接合并账号",
        );
      }
      return created;
    },
    platformUserCreateSchema,
  );
  route(
    "PATCH",
    "/users/:id",
    platformUserSchema,
    (request) => {
      const userId = id(request);
      const before = store.users.get(userId);
      const { revision, displayName, role, notes } = platformUserPatchSchema.parse(request.body);
      const updated = store.users.update(userId, revision, { displayName, role, notes });
      if (updated === "missing") throw new HttpError(404, "NOT_FOUND", "找不到平台用户");
      if (updated === "conflict")
        throw new HttpError(409, "REVISION_CONFLICT", "用户记录已变化，请刷新后再试");
      if (updated === "duplicate_name") {
        throw new HttpError(
          409,
          "DUPLICATE_USER_NAME",
          "已存在同名平台身份，请使用唯一名称或直接合并账号",
        );
      }
      if (before && before.role !== updated.role) {
        broadcasts.notifyContext(
          "identity.role_changed",
          "成员平台角色变动",
          `成员 ${updated.displayName} 的平台角色已由 ${before.role} 变更为 ${updated.role}。`,
          { scope: "user_groups", userId: updated.id },
          {
            userId: updated.id,
            displayName: updated.displayName,
            previousRole: before.role,
            newRole: updated.role,
          },
        );
      }
      return updated;
    },
    platformUserPatchSchema,
  );
  route("DELETE", "/users/:id", platformUserDeleteResultSchema, (request) => {
    if (!store.users.remove(id(request))) throw new HttpError(404, "NOT_FOUND", "找不到平台用户");
    return { deleted: true };
  });
  route("GET", "/users/merges", z.array(userMergeRecordSchema), () => store.users.recentMerges());
  route("POST", "/users/merges/:mergeId/undo", userMergeUndoResultSchema, (request) => {
    const { mergeId } = z.object({ mergeId: z.string().min(1) }).parse(request.params);
    const undone = store.users.undoMerge(mergeId);
    if (undone === "missing") throw new HttpError(404, "NOT_FOUND", "找不到该合并记录");
    if (undone === "already_undone")
      throw new HttpError(409, "MERGE_ALREADY_UNDONE", "该合并记录已经撤回");
    broadcasts.notifyContext(
      "identity.merge_undone",
      "成员身份合并已撤回",
      `成员 ${undone.restoredUser.displayName} 的跨账号合并已被撤回，已恢复原独立身份与记忆。`,
      { scope: "user_groups", userId: undone.restoredUser.id },
      {
        mergeId,
        restoredUserId: undone.restoredUser.id,
        restoredMemoryCount: undone.restoredMemoryCount,
      },
    );
    return undone;
  });
  route(
    "POST",
    "/users/:id/accounts",
    platformUserBindResultSchema,
    async (request) => {
      const { accountId, consolidateMemory } = platformUserBindAccountSchema.parse(request.body);
      const targetId = id(request);
      const bound = store.users.bindAccount(targetId, accountId);
      if (bound === "missing_user") throw new HttpError(404, "NOT_FOUND", "找不到目标平台用户");
      if (bound === "missing_account")
        throw new HttpError(404, "NOT_FOUND", "找不到待绑定的连接器账号");
      let consolidation = null;
      if (consolidateMemory !== false && bound.needsConsolidation) {
        try {
          consolidation = await platform.consolidateUserMemories(
            targetId,
            undefined,
            bound.mergeId,
          );
        } catch {
          consolidation = null;
        }
      }
      const finalUser = store.users.get(targetId) ?? bound.user;
      if (bound.previousUserId) {
        broadcasts.notifyContext(
          "identity.merged",
          "成员身份组已合并",
          `成员 ${finalUser.displayName} 已合并关联账号（迁移记忆 ${bound.migratedMemoryCount} 条），现统一使用该平台身份与权限。`,
          { scope: "user_groups", userId: targetId },
          {
            userId: targetId,
            displayName: finalUser.displayName,
            previousUserId: bound.previousUserId,
            migratedMemoryCount: bound.migratedMemoryCount,
          },
        );
      }
      return {
        mergeId: bound.mergeId,
        user: finalUser,
        previousUserId: bound.previousUserId,
        migratedMemoryCount: bound.migratedMemoryCount,
        consolidation,
      };
    },
    platformUserBindAccountSchema,
  );
  route("DELETE", "/users/accounts/:accountId", platformUserSchema, (request) => {
    const res = store.users.unbindAccount(accountIdParam(request));
    if (res === "missing") throw new HttpError(404, "NOT_FOUND", "找不到连接器账号");
    if (res === "last_account")
      throw new HttpError(409, "LAST_ACCOUNT", "该用户仅剩一个绑定账号，无法继续解绑");
    return res;
  });
  route("POST", "/users/:id/consolidate-memory", userConsolidationResultSchema, async (request) => {
    const userId = id(request);
    if (!store.users.get(userId)) throw new HttpError(404, "NOT_FOUND", "找不到平台用户");
    return await platform.consolidateUserMemories(userId);
  });
  route("GET", "/groups", z.array(platformGroupSchema), (request) => {
    const kind = z
      .object({ kind: z.enum(["group", "private"]).optional() })
      .parse(request.query).kind;
    return store.groups.list(kind);
  });
  route(
    "PATCH",
    "/groups/:id",
    platformGroupSchema,
    (request) => {
      const { revision, name, notes, updateNotices } = platformGroupPatchSchema.parse(request.body);
      const updated = store.groups.update(id(request), revision, { name, notes, updateNotices });
      if (updated === "missing") throw new HttpError(404, "NOT_FOUND", "找不到群聊或会话");
      if (updated === "conflict")
        throw new HttpError(409, "REVISION_CONFLICT", "群信息已变化，请刷新后再试");
      return updated;
    },
    platformGroupPatchSchema,
  );

  // ── Consolidated Memory API (enriched with server-side MemoryService time weights) ──
  route("GET", "/memory/subjects", z.array(memorySubjectSummarySchema), () =>
    store.memory.listSubjects(),
  );
  route("GET", "/memory/subjects/:subject", z.array(memoryViewSchema), (request) =>
    platform.memory.enrichViews(
      store.memory.listBySubject(subjectParam(request), includeRetiredQuery(request)),
    ),
  );
  route("GET", "/memory/migration-status", memoryMigrationStatusSchema, () => ({
    legacyCount: store.memory.legacyCount(),
  }));
  route("POST", "/memory/migrate", memoryMigrateResultSchema, () => store.memory.migrateLegacy());
  route("GET", "/conversations/:id/memory", z.array(memoryViewSchema), (request) =>
    platform.memory.enrichViews(store.memory.list(id(request), includeRetiredQuery(request))),
  );
  route(
    "GET",
    "/conversations/:id/memory/participants",
    z.array(memoryParticipantSchema),
    (request) => store.memory.participants(id(request)),
  );
  route("GET", "/conversations/:id/memory/:memoryId", z.array(memoryVersionSchema), (request) => {
    const conversation = id(request);
    const versions = store.memory.history(conversation, memoryId(request));
    if (!versions.length) throw new HttpError(404, "NOT_FOUND", "找不到记忆");
    return versions.map((version) => {
      const evidenceIds = store.memory.evidence(conversation, version.id, version.revision);
      if (!evidenceIds.length && version.evidenceId) evidenceIds.push(version.evidenceId);
      return {
        ...enrichMemory(version),
        evidence: evidenceIds.flatMap((id) => {
          const archived = store.archive.messageById(conversation, id);
          if (!archived) return [];
          const text = Array.from(messageText(archived.message));
          return [
            {
              id,
              sentAt: archived.message.sentAt,
              excerpt: text.slice(0, 500).join(""),
              truncated: text.length > 500,
            },
          ];
        }),
      };
    });
  });
  route(
    "POST",
    "/conversations/:id/memory",
    memoryViewSchema,
    (request) => {
      const input = memoryCreateSchema.parse(request.body);
      const subject = input.scope === "member" ? input.subject : "group";
      const meta = {
        ...(input.horizon ? { horizon: input.horizon } : {}),
        ...(input.activation ? { activation: input.activation } : {}),
        ...(input.scope === "member" && input.scopeMode ? { scopeMode: input.scopeMode } : {}),
        ...(input.tags ? { tags: input.tags } : {}),
      };
      return enrichMemory(
        memoryResult(
          store.memory.create(
            id(request),
            { subject, kind: input.kind, slot: input.slot },
            input.content,
            meta,
          ),
        ),
      );
    },
    memoryCreateSchema,
  );
  route(
    "PATCH",
    "/conversations/:id/memory/:memoryId",
    memoryViewSchema,
    (request) => {
      const { revision, content, status, horizon, activation, scopeMode, tags } =
        memoryPatchSchema.parse(request.body);
      const meta = {
        ...(horizon ? { horizon } : {}),
        ...(activation ? { activation } : {}),
        ...(scopeMode ? { scopeMode } : {}),
        ...(tags !== undefined ? { tags } : {}),
      };
      return enrichMemory(
        memoryResult(
          store.memory.revise(id(request), memoryId(request), revision, content, status, meta),
        ),
      );
    },
    memoryPatchSchema,
  );
  route("POST", "/conversations/:id/memory/:memoryId/restore", memoryViewSchema, (request) =>
    enrichMemory(memoryResult(store.memory.restore(id(request), memoryId(request)))),
  );
  route("DELETE", "/conversations/:id/memory/:memoryId", memoryDeleteResultSchema, (request) => {
    if (!store.memory.remove(id(request), memoryId(request)))
      throw new HttpError(404, "NOT_FOUND", "找不到记忆");
    return { deleted: true };
  });
  route(
    "POST",
    "/conversations/:id/memory/batch-delete",
    memoryBatchDeleteResultSchema,
    (request) => {
      const { ids } = memoryBatchDeleteSchema.parse(request.body);
      return { deletedCount: store.memory.removeMany(id(request), ids) };
    },
    memoryBatchDeleteSchema,
  );
  route("DELETE", "/conversations/:id/memory", memoryBatchDeleteResultSchema, (request) => ({
    deletedCount: store.memory.removeAll(id(request)),
  }));
  route("GET", "/conversations/:id/usage", conversationUsageSchema, (request) => {
    const main = configuration.agent();
    const conversationId = id(request);
    const usage = store.executions.conversationUsage(conversationId, main.id);
    if (!usage) throw new HttpError(404, "NOT_FOUND", "会话不存在");
    const { modelId, contextWindow, ...counts } = usage;
    const nativeWindow =
      contextWindow ??
      configuration.models().find((model) => model.id === modelId)?.contextWindow ??
      null;
    const compactedThroughId = store.memory.compactedThrough(conversationId);
    const active = store.archive.uncompactedStats(conversationId, compactedThroughId);
    const tainted = store.research.listTaintedTurns(conversationId, true);
    return {
      ...counts,
      contextWindow: nativeWindow,
      contextBudget: resolveContextBudget(nativeWindow, main.budget.maxContextTokens),
      uncompactedMessages: active.count,
      pollutedResearchTurns: tainted.length,
    };
  });
  route("GET", "/usage/summary", usageSummarySchema, (request) => {
    const query = z.object({ range: usageRangeSchema.optional() }).parse(request.query);
    const main = configuration.agent();
    return buildUsageSummary(store, main.id, dependencies.regressionDir, query.range ?? "all", {
      providers: configuration.providers(),
      models: configuration.models(),
    });
  });
  route(
    "POST",
    "/usage/delete",
    usageDeleteResultSchema,
    (request) => {
      const input = usageDeleteRequestSchema.parse(request.body);
      if (input.scope === "agent" && !input.agentId) {
        throw new HttpError(400, "INVALID_REQUEST", "按 Agent 删除必须提供 agentId");
      }
      if (input.scope === "model" && (!input.providerId || !input.remoteModelId)) {
        throw new HttpError(
          400,
          "INVALID_REQUEST",
          "按模型删除必须提供 providerId 与 remoteModelId",
        );
      }
      if (input.scope === "conversation" && !input.conversationId) {
        throw new HttpError(400, "INVALID_REQUEST", "按会话删除必须提供 conversationId");
      }
      const result = deleteUsageData(store, dependencies.regressionDir, input, {
        providers: configuration.providers(),
        models: configuration.models(),
      });
      store.settings.audit("usage.deleted", { ...input, ...result });
      return result;
    },
    usageDeleteRequestSchema,
  );
  route("GET", "/maintenance/legacy", legacyScanResultSchema, () => maintenance.scan());
  route(
    "POST",
    "/maintenance/legacy/cleanup",
    legacyCleanupResultSchema,
    (request) => maintenance.cleanup(legacyCleanupRequestSchema.parse(request.body)),
    legacyCleanupRequestSchema,
  );
  route("GET", "/diagnostics/recent", recentDiagnosticsSchema, (request) => {
    const q = z
      .object({
        limit: z.coerce.number().int().min(1).max(50).optional(),
        connectorId: z.string().trim().min(1).optional(),
        conversationId: z.string().trim().min(1).optional(),
        includeRaw: z.string().optional(),
      })
      .parse(request.query);
    const limit = q.limit ?? 15;
    const includeRaw = q.includeRaw !== "0" && q.includeRaw !== "false";

    const rawRuns = store.runs.list(200);
    const enrichedRuns = enrichRuns(rawRuns).filter((run) => {
      if (q.connectorId && run.connectorId !== q.connectorId) return false;
      if (q.conversationId && run.conversationKey !== q.conversationId) return false;
      return true;
    });

    const projectNode = (node: ReturnType<typeof store.executions.list>[number]) =>
      includeRaw
        ? node
        : (() => {
            const { request: _req, output: _out, ...rest } = node;
            return rest;
          })();

    const buildDiagRun = (run: (typeof enrichedRuns)[number]) => {
      const nodes = store.executions.list(run.id).map(projectNode);
      const failedNodes = nodes.filter((node) => node.state === "failed");
      return { run, failedNodes, nodes };
    };

    const failedRuns = enrichedRuns
      .map(buildDiagRun)
      .filter((entry) => entry.run.state === "failed" || entry.failedNodes.length > 0)
      .slice(0, limit);

    // Recent conversations ordered by latest run or archive activity
    const convById = new Map(store.archive.conversations().map((c) => [c.id, c] as const));
    const orderedConvIds: string[] = [];
    const seenConv = new Set<string>();
    for (const run of enrichedRuns) {
      if (seenConv.has(run.conversationKey)) continue;
      if (!convById.has(run.conversationKey)) continue;
      seenConv.add(run.conversationKey);
      orderedConvIds.push(run.conversationKey);
      if (orderedConvIds.length >= Math.min(limit, 10)) break;
    }
    if (q.conversationId && convById.has(q.conversationId) && !seenConv.has(q.conversationId)) {
      orderedConvIds.unshift(q.conversationId);
    }

    const recentConversations = orderedConvIds.map((convId) => {
      const conv = convById.get(convId)!;
      const msgs = store.archive
        .messages(convId)
        .slice(-20)
        .map((item) => {
          const runId = item.self
            ? store.deliveries.runForMessage(
                item.connectorId,
                item.message.conversation.platform,
                item.message.conversation.conversationId,
                item.message.messageId,
              )
            : store.runs.forMessage(item.id)?.id;
          return {
            id: item.id,
            sender: item.message.sender.nickname ?? item.message.sender.userId,
            self: item.self,
            sentAt: item.message.sentAt,
            text: messageText(item.message),
            ...(runId ? { runId } : {}),
          };
        });
      const convRuns = enrichedRuns
        .filter(
          (run) =>
            run.conversationKey === convId &&
            ((run.llmCalls ?? 0) > 0 || run.state === "failed" || Boolean(run.output)),
        )
        .slice(0, 6)
        .map(buildDiagRun);
      return {
        id: conv.id,
        name: conv.name,
        platform: conv.platform,
        connectorId: conv.connectorId,
        messages: msgs,
        runs: convRuns,
      };
    });

    return {
      generatedAt: new Date().toISOString(),
      failedRuns,
      recentConversations,
    };
  });
  route(
    "PATCH",
    "/conversations/:id",
    conversationViewSchema,
    (request) => {
      const { name } = conversationPatchSchema.parse(request.body);
      const updated = store.archive.renameConversation(id(request), name);
      if (!updated) throw new HttpError(404, "NOT_FOUND", "会话不存在");
      return updated;
    },
    conversationPatchSchema,
  );
  route(
    "POST",
    "/conversations/batch-delete",
    conversationBatchDeleteResultSchema,
    (request) => {
      const { ids } = conversationBatchDeleteSchema.parse(request.body);
      const deletedIds: string[] = [];
      const skippedIds: { id: string; reason: "missing" | "busy" }[] = [];
      for (const targetId of [...new Set(ids)]) {
        const result = store.archive.deleteConversation(targetId);
        if (result === "deleted") deletedIds.push(targetId);
        else skippedIds.push({ id: targetId, reason: result });
      }
      return { deletedIds, skippedIds };
    },
    conversationBatchDeleteSchema,
  );
  route("DELETE", "/conversations/:id", conversationDeleteResultSchema, (request) => {
    switch (store.archive.deleteConversation(id(request))) {
      case "missing":
        throw new HttpError(404, "NOT_FOUND", "会话不存在");
      case "busy":
        throw new HttpError(409, "CONVERSATION_BUSY", "会话仍在处理或等待回显，请稍后再删除。");
      case "deleted":
        return { deleted: true };
    }
  });
  route("GET", "/conversations/:id/messages", pageSchema(messageViewSchema), (request) => {
    const page = store.archive.page(id(request), cursor(request));
    const humanMessageIds = page.items.filter((item) => !item.self).map((item) => item.id);
    const captureMap = store.memory.captureSummaryForMessages(humanMessageIds);
    return {
      ...page,
      items: page.items.map((item) => ({
        id: item.id,
        externalId: item.message.messageId,
        conversationId: item.conversationKey,
        sender: item.message.sender.nickname ?? item.message.sender.userId,
        text: item.self
          ? item.message.segments
              .flatMap((seg) => {
                if (seg.type === "text") return [seg.text];
                if (seg.type === "mention")
                  return [`@${seg.user.nickname?.trim() || seg.user.userId}`];
                return [];
              })
              .join("") || messageText(item.message)
          : messageText(item.message),
        self: item.self,
        sentAt: item.message.sentAt,
        ...(() => {
          const attachments = item.message.segments
            .filter((seg) => seg.type === "media")
            .map((seg) => ({
              kind: seg.kind,
              ...(seg.mediaId ? { mediaId: seg.mediaId } : {}),
              ...(seg.fileName ? { fileName: seg.fileName } : {}),
              ...(seg.mimeType ? { mimeType: seg.mimeType } : {}),
              ...(seg.size !== undefined ? { size: seg.size } : {}),
              ...(seg.summary ? { summary: seg.summary } : {}),
              ...(seg.transcript ? { transcript: seg.transcript } : {}),
              ...(seg.mediaId
                ? {
                    downloadUrl: `/api/v1/media/${encodeURIComponent(item.connectorId)}/${encodeURIComponent(seg.mediaId)}`,
                  }
                : seg.sourceUrl || seg.url
                  ? { downloadUrl: seg.sourceUrl ?? seg.url }
                  : {}),
            }));
          return attachments.length ? { attachments } : {};
        })(),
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
        ...(() => {
          if (item.self) return {};
          if (platform.isOrganizingMemory(item.id)) {
            return {
              memoryCapture: {
                status: "organizing" as const,
                accepted: 0,
                items: [],
              },
            };
          }
          const summary = captureMap.get(item.id);
          if (!summary) return {};
          return {
            memoryCapture: {
              status: summary.status,
              accepted: summary.accepted,
              ...(summary.durationMs !== undefined ? { durationMs: summary.durationMs } : {}),
              ...(summary.error ? { error: summary.error } : {}),
              items: summary.items.map((mem) => ({
                id: mem.id,
                kind: mem.kind,
                slot: mem.slot,
                content: mem.content,
                activation: mem.activation,
                horizon: mem.horizon,
                subjectName: mem.subjectName,
              })),
            },
          };
        })(),
      })),
    };
  });
  route("GET", "/runs", pageSchema(runViewSchema), (request) => {
    const page = store.runs.page(cursor(request));
    return {
      ...page,
      items: enrichRuns(page.items),
    };
  });
  for (const path of ["/api/v1/media/:mediaId", "/api/v1/media/:connectorId/:mediaId"]) {
    app.get(path, async (request, reply) => {
      const { connectorId, mediaId } = z
        .object({
          connectorId: z.string().optional(),
          mediaId: z.string().regex(/^[a-f0-9]{16,40}$/),
        })
        .parse(request.params);
      const endpoint = connector.endpoint(connectorId);
      if (!endpoint) throw new HttpError(404, "CONNECTOR_NOT_FOUND", "连接器不存在");
      const targetUrl = `${connectorHttpUrl(endpoint).href.replace(/\/+$/, "")}/media/${mediaId}`;
      const upstream = await fetch(targetUrl, {
        headers: { authorization: `Bearer ${endpoint.token}` },
        signal: AbortSignal.timeout(20_000),
        redirect: "error",
      });
      if (!upstream.ok) {
        throw new HttpError(
          upstream.status === 404 ? 404 : 502,
          upstream.status === 404 ? "MEDIA_NOT_FOUND" : "MEDIA_FETCH_FAILED",
          upstream.status === 404 ? "媒体文件不存在或已过期" : "无法从连接器拉取媒体文件",
        );
      }
      const contentType = upstream.headers.get("content-type") ?? "application/octet-stream";
      const disposition = upstream.headers.get("content-disposition");
      reply.header("Content-Type", contentType);
      if (disposition) reply.header("Content-Disposition", disposition);
      reply.header("Cache-Control", "private, max-age=3600");
      return Buffer.from(await upstream.arrayBuffer());
    });
  }
  route("GET", "/runs/:id", runViewSchema, (request) => {
    const run = store.runs.get(id(request));
    if (!run) throw new HttpError(404, "NOT_FOUND", "Run 不存在");
    return enrichRuns([run])[0]!;
  });
  route("GET", "/runs/:id/execution", executionViewSchema, (request) => {
    const runId = id(request);
    const run = store.runs.get(runId);
    if (!run) throw new HttpError(404, "NOT_FOUND", "Run 不存在");
    const routeTrace = run.trace.find(({ stage }) => stage === "sampling.route");
    const tierMatch = routeTrace ? /\btier=(casual|lookup|deep)\b/.exec(routeTrace.detail) : null;
    const samplingTier = tierMatch ? (tierMatch[1] as "casual" | "lookup" | "deep") : undefined;
    return {
      runId,
      nodes: store.executions.list(runId),
      ...(samplingTier ? { samplingTier } : {}),
    };
  });
  route("GET", "/tools", z.array(toolViewSchema), () =>
    tools(configuration.agent().id).map((tool) => ({
      name: tool.contract.name,
      description: tool.contract.description,
      requiredRole: tool.contract.requiredRole,
      risk: tool.contract.risk,
      inputSchema: tool.inputSchema,
    })),
  );
  route("GET", "/mcp", mcpCatalogSchema, () => mcp.catalog());
  route(
    "PATCH",
    "/mcp/:id",
    mcpCatalogSchema,
    (request) => {
      const serverId = id(request);
      const parsed = mcpSwitchSchema.parse(request.body);
      const res = mcp.setEnabled(serverId, parsed);
      broadcasts.notifyContext(
        "mcp.changed",
        `外部 MCP 服务已${parsed.enabled ? "开启" : "关闭"}`,
        `外部 MCP 服务「${serverId}」已${parsed.enabled ? "开启" : "关闭"}。`,
        { scope: "all_groups" },
        { serverId, kind: "external", enabled: parsed.enabled },
      );
      return res;
    },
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
    (request) => {
      const before = searchMcp.view();
      const parsed = searchMcpPatchSchema.parse(request.body);
      const res = searchMcp.patch(parsed);
      if (before.enabled !== res.enabled) {
        broadcasts.notifyContext(
          "mcp.changed",
          `联网搜索 MCP 已${res.enabled ? "开启" : "关闭"}`,
          `联网搜索（web-search）已${res.enabled ? "开启" : "关闭"}。`,
          { scope: "all_groups" },
          { serverId: "web-search", kind: "search", enabled: res.enabled },
        );
      }
      return res;
    },
    searchMcpPatchSchema,
  );
  route(
    "POST",
    "/mcp/web-search/check",
    searchMcpSchema,
    (request) => searchMcp.check(searchMcpCheckSchema.parse(request.body)),
    searchMcpCheckSchema,
  );
  route("GET", "/mcp/builtins", z.array(builtinMcpViewSchema), () => builtinMcps.list());
  route(
    "PATCH",
    "/mcp/builtins/:id",
    builtinMcpViewSchema,
    (request) => {
      const serverId = id(request);
      const parsed = builtinMcpPatchSchema.parse(request.body);
      const res = builtinMcps.patch(serverId, parsed);
      broadcasts.notifyContext(
        "mcp.changed",
        `内置 MCP「${res.navLabel}」状态已更新`,
        `内置 MCP「${res.navLabel}（${serverId}）」当前已${res.enabled ? "开启" : "关闭"}。`,
        { scope: "all_groups" },
        { serverId, kind: "builtin", enabled: res.enabled },
      );
      return res;
    },
    builtinMcpPatchSchema,
  );
  route("POST", "/mcp/builtins/:id/check", builtinMcpViewSchema, (request) =>
    builtinMcps.check(id(request)),
  );
  route("GET", "/info-feeds/preview", infoFeedsPreviewSchema, (request) => {
    const q = request.query as { category?: string; timeRange?: string; refresh?: string };
    const category =
      q.category === "daily_digests" ||
      q.category === "ai" ||
      q.category === "engineering" ||
      q.category === "papers" ||
      q.category === "official_blogs" ||
      q.category === "security" ||
      q.category === "world"
        ? q.category
        : "all";
    const timeRange = q.timeRange === "24h" || q.timeRange === "30d" ? q.timeRange : "7d";
    return infoFeedsMcp.preview({
      category,
      timeRange,
      refresh: q.refresh === "1" || q.refresh === "true",
    });
  });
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
    simulatorResultSchema,
    async (request) => {
      const { connectorId, ...body } = simulatorMessageSchema.parse(request.body);
      if (
        connector.hasBuiltinMock() &&
        (connectorId === BUILTIN_MOCK_CONNECTOR_ID ||
          (!connectorId && !connector.status().connectorId?.startsWith("mock-")))
      ) {
        return connector.simulateBuiltinMock(body);
      }
      const targetId = connectorId ?? connector.status().connectorId;
      const endpoint = connector.endpoint(connectorId);
      if (!targetId || !endpoint || !connector.ready(targetId))
        throw new HttpError(503, "CONNECTOR_OFFLINE", "连接器尚未连接，请先启动 mock 连接器");
      // This endpoint is explicitly mock-only; never sends HTTP requests to a real connector.
      if (!targetId.startsWith("mock-"))
        throw new HttpError(400, "NOT_MOCK_CONNECTOR", "当前连接器不支持模拟消息");
      const url = connectorHttpUrl(endpoint);
      url.pathname = "/messages";
      const response = await fetch(url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${endpoint.token}`,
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
