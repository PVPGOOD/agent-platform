import { z } from "zod";
import {
  workspaceRequestSchema,
  workspaceResponseSchema,
  agentMcpSelectionSchema,
  agentMcpViewSchema,
  builtinMcpPatchSchema,
  builtinMcpViewSchema,
  mcpCatalogSchema,
  mcpReviewSchema,
  mcpSwitchSchema,
  mcpUiRequestSchema,
  mcpUiResponseSchema,
  searchMcpCheckSchema,
  searchMcpPatchSchema,
  searchMcpSchema,
  builtinSecretRevealSchema,
  revealedSecretSchema,
  searchKeyRevealSchema,
} from "@agent-platform/api-contracts";
import type { RouteContext } from "./shared.js";

export function registerMcpRoutes(ctx: RouteContext): void {
  const { route, id, deps } = ctx;
  const { mcp, searchMcp, builtinMcps, agentMcp, broadcasts } = deps;

  route(
    "POST",
    "/mcp/sandbox/workspace",
    workspaceResponseSchema,
    async (request) => {
      const local = ["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(request.ip);
      const origin = request.headers.origin;
      const browser =
        origin &&
        ["127.0.0.1", "localhost", "[::1]"].includes(new URL(origin).hostname) &&
        request.headers["sec-fetch-site"] === "same-origin";
      const input = workspaceRequestSchema.parse(request.body);
      const result = await deps.sandbox.workspace(
        input,
        deps.apiAuthenticated,
        Boolean(local && browser),
      );
      if (input.action === "upload" || input.action === "delete") {
        const operation = input.action === "upload" ? "上传" : "移入回收目录";
        broadcasts.notifyContext(
          "workspace.changed",
          "沙箱文件变更",
          "调试台已执行文件操作（" + operation + "）。需要时重新读取工作区。",
          {
            scope: "groups",
            conversationKeys: input.conversationKey ? [input.conversationKey] : [],
          },
          { action: input.action, mode: input.mode, path: input.path },
        );
      }
      return result;
    },
    workspaceRequestSchema,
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
  route(
    "POST",
    "/mcp/web-search/reveal-key",
    revealedSecretSchema,
    (request) => {
      const input = searchKeyRevealSchema.parse(request.body);
      return searchMcp.revealKey(input.provider, input.credentialId);
    },
    searchKeyRevealSchema,
  );
  route(
    "POST",
    "/mcp/builtins/:id/reveal-secret",
    revealedSecretSchema,
    (request) => {
      const input = builtinSecretRevealSchema.parse(request.body);
      return builtinMcps.revealSecret(id(request), input.key);
    },
    builtinSecretRevealSchema,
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
  route(
    "POST",
    "/mcp/builtins/:id/ui/:viewId",
    mcpUiResponseSchema,
    (request) => {
      const params = z
        .object({ id: z.string().min(1), viewId: z.string().min(1) })
        .parse(request.params);
      return builtinMcps.renderUiView(
        params.id,
        params.viewId,
        mcpUiRequestSchema.parse(request.body ?? {}),
      );
    },
    mcpUiRequestSchema,
  );
  route(
    "POST",
    "/mcp/builtins/:id/action/:actionId",
    z.object({ ok: z.literal(true), data: z.unknown() }),
    async (request) => {
      const params = z
        .object({
          id: z.string().min(1).max(64),
          actionId: z.string().regex(/^[a-z][a-z0-9_.:-]{0,63}$/),
        })
        .parse(request.params);
      const data = await builtinMcps.invokeAction(params.id, params.actionId, request.body ?? {});
      return { ok: true as const, data };
    },
    z.unknown(),
  );
  route("POST", "/mcp/:id/refresh", mcpCatalogSchema, (request) => mcp.refresh(id(request)));
  route(
    "PUT",
    "/mcp/tools/:id",
    mcpCatalogSchema,
    (request) => mcp.review(id(request), mcpReviewSchema.parse(request.body)),
    mcpReviewSchema,
  );
}
