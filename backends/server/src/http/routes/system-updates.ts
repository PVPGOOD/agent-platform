import { z } from "zod";
import {
  healthSchema,
  systemBroadcastCreateSchema,
  systemBroadcastRecordSchema,
  systemContextEventSchema,
  systemEventKindSchema,
  updateActionSchema,
  updateCheckSchema,
  updateEvaluateRequestSchema,
  updateEvaluateResultSchema,
  updateNoticeGroupsSchema,
  updateStatusSchema,
  platformRestartResultSchema,
  networkProxySettingsSchema,
  networkProxySettingsPatchSchema,
} from "@agent-platform/api-contracts";
import { HttpError } from "../../errors.js";
import type { RouteContext } from "./shared.js";

export function registerSystemUpdateRoutes(ctx: RouteContext): void {
  const { route, id, deps } = ctx;
  const { store, connector, updates, broadcasts, build } = deps;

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
  route("GET", "/health", healthSchema, (request) => {
    if (!request.authPrincipal) return { ok: true };
    return {
      ok: true,
      build,
      connector: connector.status(),
      connectors: connector.statuses(),
    };
  });
  route("POST", "/system/restart", platformRestartResultSchema, () => {
    if (!deps.requestRestart) {
      throw new HttpError(409, "RESTART_UNAVAILABLE", "当前运行环境不支持重启");
    }
    const mode = deps.requestRestart();
    store.settings.audit("system.restart.requested", { mode });
    return { accepted: true as const, mode };
  });
  route("GET", "/system/network-proxy", networkProxySettingsSchema, () => {
    if (!deps.hostProxy) {
      return {
        revision: 1,
        proxyUrl: "",
        noProxy: "",
        effectiveProxyUrl: null,
        effectiveSource: "none" as const,
        envProxyUrl: null,
      };
    }
    return deps.hostProxy.view();
  });
  route(
    "PUT",
    "/system/network-proxy",
    networkProxySettingsSchema,
    (request) => {
      if (!deps.hostProxy) {
        throw new HttpError(503, "PROXY_UNAVAILABLE", "网络代理服务不可用");
      }
      const input = networkProxySettingsPatchSchema.parse(request.body);
      return deps.hostProxy.update(input);
    },
    networkProxySettingsPatchSchema,
  );
}
