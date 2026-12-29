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
  builtinSecretRevealSchema,
  revealedSecretSchema,
} from "@agent-platform/api-contracts";
import type { RouteContext } from "./shared.js";

export function registerMcpRoutes(ctx: RouteContext): void {
  const { route, id, deps } = ctx;
  const { mcp, builtinMcps, agentMcp, broadcasts } = deps;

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
  route("GET", "/agents/:id/mcp", agentMcpViewSchema, (request) => agentMcp.view(id(request)));
  route(
    "PUT",
    "/agents/:id/mcp",
    agentMcpViewSchema,
    (request) => {
      const agentId = id(request);
      const before = agentMcp.view(agentId);
      const res = agentMcp.save(agentId, agentMcpSelectionSchema.parse(request.body));
      broadcasts.notifyContext(
        "mcp.changed",
        `Agent「${agentId}」工具分配已更新`,
        `Agent「${agentId}」的可用 MCP 工具已由 ${before.toolIds.length} 个更新为 ${res.toolIds.length} 个。`,
        { scope: "all_groups" },
        { agentId, beforeCount: before.toolIds.length, afterCount: res.toolIds.length },
      );
      return res;
    },
    agentMcpSelectionSchema,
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
  route("POST", "/mcp/builtins/:id/check", builtinMcpViewSchema, async (request) => {
    const serverId = id(request);
    const before = builtinMcps.list().find((item) => item.id === serverId);
    const beforeCount = before?.tools.length ?? 0;
    const res = await builtinMcps.check(serverId);
    const afterCount = res.tools.length;
    broadcasts.notifyContext(
      "mcp.changed",
      `内置 MCP「${res.navLabel}」已完成同步检查`,
      beforeCount !== afterCount
        ? `内置 MCP「${res.navLabel}（${serverId}）」工具数已由 ${beforeCount} 个同步更新为 ${afterCount} 个（状态：${res.status}${res.statusSummary ? `，${res.statusSummary}` : ""}）。`
        : `内置 MCP「${res.navLabel}（${serverId}）」已完成连接检查，当前共 ${afterCount} 个工具（状态：${res.status}${res.statusSummary ? `，${res.statusSummary}` : ""}）。`,
      { scope: "all_groups" },
      { serverId, kind: "builtin", beforeCount, afterCount, status: res.status },
    );
    return res;
  });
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
  route("POST", "/mcp/:id/refresh", mcpCatalogSchema, async (request) => {
    const serverId = id(request);
    const catalog = await mcp.refresh(serverId);
    const server = catalog.servers.find((s) => s.id === serverId);
    broadcasts.notifyContext(
      "mcp.changed",
      `外部 MCP「${serverId}」工具目录已刷新`,
      `外部 MCP「${serverId}」已重新同步工具列表，当前共发现 ${server?.tools.length ?? 0} 个工具。`,
      { scope: "all_groups" },
      { serverId, kind: "external", totalToolCount: server?.tools.length ?? 0 },
    );
    return catalog;
  });
  route(
    "PUT",
    "/mcp/tools/:id",
    mcpCatalogSchema,
    (request) => {
      const toolId = id(request);
      const parsed = mcpReviewSchema.parse(request.body);
      const res = mcp.review(toolId, parsed);
      const approved = Boolean(parsed.approval);
      broadcasts.notifyContext(
        "mcp.changed",
        `外部 MCP 工具审核状态已更新`,
        `外部工具「${toolId}」审核状态已更新（${approved ? "已批准" : "已撤销"}）。`,
        { scope: "all_groups" },
        { toolId, approved },
      );
      return res;
    },
    mcpReviewSchema,
  );
}
