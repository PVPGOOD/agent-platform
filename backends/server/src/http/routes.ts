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
  usageRangeSchema,
  usageSummarySchema,
  legacyScanResultSchema,
  legacyCleanupRequestSchema,
  legacyCleanupResultSchema,
  recentDiagnosticsSchema,
  identityRolePatchSchema,
  identityUpsertSchema,
  identityPatchSchema,
  identityDeleteResultSchema,
  identityViewSchema,
  deliveryViewSchema,
  errorSchema,
  healthSchema,
  type BuildInfo,
  updateCheckSchema,
  updateNoticeGroupsSchema,
  updateStatusSchema,
  type UpdateNoticeGroup,
  messageViewSchema,
  memoryCreateSchema,
  memoryBatchDeleteResultSchema,
  memoryBatchDeleteSchema,
  memoryDeleteResultSchema,
  memoryParticipantSchema,
  memoryPatchSchema,
  memoryVersionSchema,
  memoryViewSchema,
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
} from "@agent-platform/api-contracts";
import { messageText } from "@agent-platform/protocol";
import { resolveContextBudget, type agentToolCatalog } from "@agent-platform/core";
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
import { buildUsageSummary } from "../usage-analytics.js";
import { LegacyMaintenanceService } from "../maintenance.js";

export function registerRoutes(
  app: FastifyInstance,
  dependencies: {
    store: PlatformStore;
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
    defaultUpdateNoticeGroups?: UpdateNoticeGroup[] | undefined;
    regressionDir?: string | undefined;
  },
): void {
  const {
    store,
    configuration,
    connector,
    tools,
    mcp,
    searchMcp,
    builtinMcps,
    infoFeedsMcp,
    agentMcp,
    updates,
    defaultUpdateNoticeGroups,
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
  route("POST", "/updates/check", updateCheckSchema, () => {
    if (!updates?.requestCheck())
      throw new HttpError(409, "UPDATE_UNAVAILABLE", "当前服务未连接到更新器");
    return { queued: true };
  });
  route(
    "GET",
    "/updates/notice-groups",
    updateNoticeGroupsSchema,
    () =>
      store.settings.get<UpdateNoticeGroup[]>("update_notice_groups") ??
      defaultUpdateNoticeGroups ??
      [],
  );
  route(
    "PUT",
    "/updates/notice-groups",
    updateNoticeGroupsSchema,
    (request) => {
      const parsed = updateNoticeGroupsSchema.parse(request.body);
      const seen = new Set<string>();
      const deduped: UpdateNoticeGroup[] = [];
      for (const item of parsed) {
        const key = JSON.stringify([item.connectorId, item.platform, item.conversationId]);
        if (seen.has(key)) continue;
        seen.add(key);
        deduped.push(item);
      }
      store.settings.set("update_notice_groups", deduped);
      store.settings.audit("update.notice_groups.updated", { count: deduped.length });
      return deduped;
    },
    updateNoticeGroupsSchema,
  );
  route("GET", "/health", healthSchema, () => ({
    ok: true,
    build: dependencies.build,
    connector: connector.status(),
    connectors: connector.statuses(),
  }));
  route("GET", "/identities", z.array(identityViewSchema), () => store.settings.identities());
  route(
    "POST",
    "/identities",
    identityViewSchema,
    (request) => {
      const { platform, userId, nickname, role } = identityUpsertSchema.parse(request.body);
      return store.settings.upsertIdentity(platform, userId, nickname, role);
    },
    identityUpsertSchema,
  );
  route(
    "PATCH",
    "/identities/:id",
    identityViewSchema,
    (request) => {
      const { revision, ...patch } = identityPatchSchema.parse(request.body);
      const result = store.settings.updateIdentity(id(request), revision, patch);
      if (result === "missing") throw new HttpError(404, "NOT_FOUND", "连接器尚未上报这个用户");
      if (result === "conflict") throw new HttpError(409, "REVISION_CONFLICT", "身份信息已变化");
      if (result === "invalid_link")
        throw new HttpError(
          400,
          "INVALID_IDENTITY_LINK",
          "请选择同平台的独立身份；若该记录已有其他身份关联，请先解除这些关联",
        );
      return result;
    },
    identityPatchSchema,
  );
  route("DELETE", "/identities/:id", identityDeleteResultSchema, (request) => {
    if (!store.settings.deleteIdentity(id(request)))
      throw new HttpError(404, "NOT_FOUND", "身份记录不存在");
    return { deleted: true as const };
  });
  route(
    "PUT",
    "/identities/:id/role",
    identityViewSchema,
    (request) => {
      const { revision, role } = identityRolePatchSchema.parse(request.body);
      const result = store.settings.updateIdentityRole(id(request), revision, role);
      if (result === "missing") throw new HttpError(404, "NOT_FOUND", "连接器尚未上报这个用户");
      if (result === "conflict") throw new HttpError(409, "REVISION_CONFLICT", "身份角色已变化");
      if (result === "invalid_link")
        throw new HttpError(400, "INVALID_IDENTITY_LINK", "身份关联无效");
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
  route("GET", "/conversations/:id/memory", z.array(memoryViewSchema), (request) =>
    store.memory.list(id(request)),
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
        ...version,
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
      return memoryResult(
        store.memory.create(
          id(request),
          { subject, kind: input.kind, slot: input.slot },
          input.content,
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
      const { revision, content, status } = memoryPatchSchema.parse(request.body);
      return memoryResult(
        store.memory.revise(id(request), memoryId(request), revision, content, status),
      );
    },
    memoryPatchSchema,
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
  route("GET", "/mcp/builtins", z.array(builtinMcpViewSchema), () => builtinMcps.list());
  route(
    "PATCH",
    "/mcp/builtins/:id",
    builtinMcpViewSchema,
    (request) => builtinMcps.patch(id(request), builtinMcpPatchSchema.parse(request.body)),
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
