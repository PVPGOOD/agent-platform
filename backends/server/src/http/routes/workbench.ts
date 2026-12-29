import { z } from "zod";
import {
  conversationBatchDeleteResultSchema,
  conversationBatchDeleteSchema,
  conversationDeleteResultSchema,
  conversationPatchSchema,
  conversationViewSchema,
  deliveryViewSchema,
  executionViewSchema,
  ingestStatePatchSchema,
  ingestStateSchema,
  messageViewSchema,
  pageSchema,
  runViewSchema,
  simulatorMessageSchema,
  simulatorResultSchema,
  subagentControlActionSchema,
  subagentControlResultSchema,
  supervisedWorkerViewSchema,
  toolViewSchema,
} from "@agent-platform/api-contracts";
import { chatAgent } from "@agent-platform/domains";
import { messageText } from "@agent-platform/protocol";
import { BUILTIN_MOCK_CONNECTOR_ID, connectorHttpUrl } from "../../connectors/manager.js";
import { HttpError } from "../../errors.js";
import type { RouteContext } from "./shared.js";

export function registerWorkbenchRoutes(ctx: RouteContext): void {
  const { app, route, id, cursor, enrichRuns, deps } = ctx;
  const { store, platform, configuration, connector, tools } = deps;

  route("GET", "/conversations", z.array(conversationViewSchema), () =>
    store.archive.conversations(),
  );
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
  route("GET", "/conversations/:id/subagents", z.array(supervisedWorkerViewSchema), (request) => {
    const conversationKey = id(request);
    return store.subagents.listTasks(conversationKey, { limit: 12 }).map((rec) => ({
      workerId: rec.workerId,
      conversationKey: rec.conversationKey,
      runId: rec.runId,
      tier: rec.tier,
      mode: rec.mode,
      status: rec.status,
      task: rec.task,
      toolGroups: rec.toolGroups,
      skills: rec.skills,
      milestones: rec.milestones.filter((m) => !m.summary.startsWith("stage_check:")),
      error: rec.error ?? null,
      startedAt: rec.startedAt,
      updatedAt: rec.updatedAt,
      endedAt: rec.endedAt ?? null,
    }));
  });
  route(
    "POST",
    "/subagents/:id/control",
    subagentControlResultSchema,
    (request) => {
      const workerId = id(request);
      const body = subagentControlActionSchema.parse(request.body);
      const task = store.subagents.getTask(workerId);
      if (!task) throw new HttpError(404, "NOT_FOUND", "子任务不存在");
      const run = store.runs.get(task.runId);
      const origin =
        (run ? store.archive.messageById(task.conversationKey, run.messageId) : undefined) ??
        store.archive.messages(task.conversationKey).at(-1);
      if (!origin) throw new HttpError(404, "NOT_FOUND", "找不到对应会话消息");
      const res = platform.supervisor.control(
        {
          action: body.action,
          workerId,
          ...(body.message ? { message: body.message } : {}),
        },
        {
          archived: origin,
          actorId: "console",
          role: "owner",
          parentAgent: configuration.agent(chatAgent),
          runId: task.runId,
        },
      );
      const detail =
        "gap" in res && typeof res.gap === "string"
          ? res.gap
          : "message" in res && typeof res.message === "string"
            ? res.message
            : undefined;
      return {
        status: String(res.status ?? "ok"),
        workerId,
        ...(detail ? { detail } : {}),
      };
    },
    subagentControlActionSchema,
  );
  route("GET", "/conversations/:id/ingest-state", ingestStateSchema, (request) => {
    const conversationKey = id(request);
    const conv = store.archive.conversations().find((item) => item.id === conversationKey);
    if (!conv) throw new HttpError(404, "NOT_FOUND", "会话不存在");
    const paused = store.settings.get<{ conversations?: string[]; connectors?: string[] }>(
      "ingest.paused",
    ) ?? { conversations: [], connectors: [] };
    return {
      conversationKey,
      connectorId: conv.connectorId,
      conversationPaused: Boolean(paused.conversations?.includes(conversationKey)),
      connectorPaused: Boolean(paused.connectors?.includes(conv.connectorId)),
    };
  });
  route(
    "PUT",
    "/conversations/:id/ingest-state",
    ingestStateSchema,
    (request) => {
      const conversationKey = id(request);
      const conv = store.archive.conversations().find((item) => item.id === conversationKey);
      if (!conv) throw new HttpError(404, "NOT_FOUND", "会话不存在");
      const patch = ingestStatePatchSchema.parse(request.body);
      const current = store.settings.get<{ conversations?: string[]; connectors?: string[] }>(
        "ingest.paused",
      ) ?? { conversations: [], connectors: [] };
      const conversations = new Set(current.conversations ?? []);
      const connectors = new Set(current.connectors ?? []);
      if (patch.conversationPaused !== undefined) {
        if (patch.conversationPaused) conversations.add(conversationKey);
        else conversations.delete(conversationKey);
      }
      if (patch.connectorPaused !== undefined) {
        if (patch.connectorPaused) connectors.add(conv.connectorId);
        else connectors.delete(conv.connectorId);
      }
      const next = {
        conversations: [...conversations],
        connectors: [...connectors],
      };
      store.settings.set("ingest.paused", next);
      const result = {
        conversationKey,
        connectorId: conv.connectorId,
        conversationPaused: conversations.has(conversationKey),
        connectorPaused: connectors.has(conv.connectorId),
      };
      store.settings.audit("ingest.state.updated", result);
      return result;
    },
    ingestStatePatchSchema,
  );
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
      const local = connectorId ? await deps.inboundMedia.local(connectorId, mediaId) : undefined;
      if (local) {
        reply.header("X-Content-Type-Options", "nosniff");
        if (!local.mimeType.startsWith("image/")) reply.header("Content-Disposition", "attachment");
        return reply.type(local.mimeType).send(local.bytes);
      }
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
  route("GET", "/deliveries", z.array(deliveryViewSchema), () => store.deliveries.list());
  route(
    "POST",
    "/simulator/messages",
    simulatorResultSchema,
    async (request) => {
      const { connectorId, uploads, ...body } = simulatorMessageSchema.parse(request.body);
      if (
        connector.hasBuiltinMock() &&
        (connectorId === BUILTIN_MOCK_CONNECTOR_ID ||
          (!connectorId && !connector.status().connectorId?.startsWith("mock-")))
      ) {
        return connector.simulateBuiltinMock({
          ...body,
          ...(await deps.inboundMedia.upload(BUILTIN_MOCK_CONNECTOR_ID, uploads)),
        });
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
        body: JSON.stringify({ ...body, ...(await deps.inboundMedia.upload(targetId, uploads)) }),
        signal: AbortSignal.timeout(5000),
        redirect: "error",
      });
      if (!response.ok) throw new HttpError(502, "SIMULATOR_FAILED", "mock 连接器拒绝了模拟消息");
      return response.json();
    },
    simulatorMessageSchema,
  );
}
