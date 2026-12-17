import { z } from "zod";
import {
  conversationUsageSchema,
  legacyCleanupRequestSchema,
  legacyCleanupResultSchema,
  legacyScanResultSchema,
  pricingCatalogMetaSchema,
  recentDiagnosticsSchema,
  usageDeleteRequestSchema,
  usageDeleteResultSchema,
  usageRangeSchema,
  usageSummarySchema,
} from "@agent-platform/api-contracts";
import { resolveContextBudget } from "@agent-platform/core";
import { messageText } from "@agent-platform/protocol";
import { HttpError } from "../../errors.js";
import { buildUsageSummary, deleteUsageData } from "../../usage-analytics.js";
import type { RouteContext } from "./shared.js";

export function registerUsageMaintenanceRoutes(ctx: RouteContext): void {
  const { route, id, enrichRuns, maintenance, deps } = ctx;
  const { store, configuration, regressionDir, pricing } = deps;

  route("GET", "/conversations/:id/usage", conversationUsageSchema, (request) => {
    const main = configuration.agent();
    const conversationId = id(request);
    const usage = store.executions.conversationUsage(conversationId, main.id);
    if (!usage) throw new HttpError(404, "NOT_FOUND", "会话不存在");
    const { modelId, contextWindow, ...counts } = usage;
    const activePrimaryId =
      configuration.agents().find((agent) => agent.id === main.id)?.binding.models[0] ?? null;
    const liveModels = configuration.models();
    const nativeWindow =
      liveModels.find((model) => model.id === activePrimaryId)?.contextWindow ??
      liveModels.find((model) => model.id === modelId)?.contextWindow ??
      contextWindow ??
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
    pricing?.ensureFreshInBackground();
    return buildUsageSummary(store, main.id, regressionDir, query.range ?? "all", {
      providers: configuration.providers(),
      models: configuration.models(),
      pricing,
    });
  });

  route("POST", "/usage/pricing/refresh", pricingCatalogMetaSchema, async () => {
    if (pricing) {
      await pricing.refresh(true);
      return pricing.meta();
    }
    return { source: "builtin (DeepSeek)", modelCount: 0, syncedAt: null };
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
      const result = deleteUsageData(store, regressionDir, input, {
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
}
