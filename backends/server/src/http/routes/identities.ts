import { z } from "zod";
import type { FastifyRequest } from "fastify";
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
} from "@agent-platform/api-contracts";
import { HttpError } from "../../errors.js";
import type { RouteContext } from "./shared.js";

export function registerIdentityRoutes(ctx: RouteContext): void {
  const { route, id, deps } = ctx;
  const { store, platform, broadcasts } = deps;

  const accountIdParam = (request: FastifyRequest) =>
    z.object({ accountId: z.string().min(1).max(1024) }).parse(request.params).accountId;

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
}
