import { z } from "zod";
import type { FastifyRequest } from "fastify";
import {
  memoryBatchDeleteResultSchema,
  memoryBatchDeleteSchema,
  memoryCreateSchema,
  memoryDeleteResultSchema,
  memoryParticipantSchema,
  memoryPatchSchema,
  memorySubjectSummarySchema,
  memoryVersionSchema,
  memoryViewSchema,
  sessionDigestViewSchema,
} from "@agent-platform/api-contracts";
import { messageText } from "@agent-platform/protocol";
import { HttpError } from "../../errors.js";
import type { RouteContext } from "./shared.js";

export function registerMemoryRoutes(ctx: RouteContext): void {
  const { route, id, deps } = ctx;
  const { store, platform } = deps;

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

  route("GET", "/memory/subjects", z.array(memorySubjectSummarySchema), () =>
    store.memory.listSubjects(),
  );
  route("GET", "/memory/subjects/:subject", z.array(memoryViewSchema), (request) =>
    platform.memory.enrichViews(
      store.memory.listBySubject(subjectParam(request), includeRetiredQuery(request)),
    ),
  );
  route("GET", "/conversations/:id/memory", z.array(memoryViewSchema), (request) =>
    platform.memory.enrichViews(store.memory.list(id(request), includeRetiredQuery(request))),
  );
  route("GET", "/conversations/:id/digests", z.array(sessionDigestViewSchema), (request) => {
    const limitRaw = z
      .object({ limit: z.coerce.number().int().min(1).max(50).optional() })
      .parse(request.query).limit;
    return store.memory.listDigests(id(request), limitRaw ?? 12);
  });
  route("DELETE", "/conversations/:id/digests/:digestId", memoryDeleteResultSchema, (request) => {
    const digestId = z
      .object({ digestId: z.string().min(1).max(128) })
      .parse(request.params).digestId;
    if (!store.memory.removeDigest(id(request), digestId)) {
      throw new HttpError(404, "NOT_FOUND", "找不到滚动摘要");
    }
    return { deleted: true };
  });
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
        evidence: evidenceIds.flatMap((eid) => {
          const archived = store.archive.messageById(conversation, eid);
          if (!archived) return [];
          const text = Array.from(messageText(archived.message));
          return [
            {
              id: eid,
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
}
