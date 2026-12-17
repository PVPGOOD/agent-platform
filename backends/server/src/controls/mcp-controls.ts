import type { z } from "zod";
import type { ToolContext } from "@agent-platform/tools";
import type {
  agentMcpAssignInput,
  agentMcpStatusInput,
  ControlRuntime,
  mcpSwitchInput,
} from "./types.js";

export function mcpStatus(rt: ControlRuntime) {
  const servers: Record<string, unknown>[] = [];
  if (rt.services?.searchMcp) {
    const view = rt.services.searchMcp.view();
    servers.push({
      id: "web-search",
      kind: "search",
      name: "Exa + Tavily 联网搜索",
      enabled: view.enabled,
      revision: view.revision,
      configuredProviders: Object.entries(view.providers).map(([provider, info]) => ({
        provider,
        keyCount: info.credentials.length,
      })),
      toolCount: 1,
    });
  }
  if (rt.services?.builtinMcps) {
    for (const view of rt.services.builtinMcps.list()) {
      servers.push({
        id: view.id,
        kind: "builtin",
        name: view.navLabel,
        enabled: view.enabled,
        revision: view.revision,
        toolsets: view.toolsets.map(({ id, label, enabled }) => ({ id, label, enabled })),
        toolCount: view.tools.length,
      });
    }
  }
  if (rt.services?.mcp) {
    for (const server of rt.services.mcp.catalog().servers) {
      servers.push({
        id: server.id,
        kind: "external",
        name: server.id,
        enabled: server.enabled,
        status: server.status,
        revision: server.revision,
        approvedToolCount: server.tools.filter((t) => t.supported && Boolean(t.approval)).length,
        totalToolCount: server.tools.length,
      });
    }
  }
  return { servers };
}

export async function runMcpCheck(rt: ControlRuntime, serverId: string, actorId?: string) {
  const id = serverId.trim();
  const steps: {
    stage: string;
    status: "running" | "done" | "failed" | "skipped";
    detail: string;
  }[] = [{ stage: "start_check", status: "done", detail: `开始检查/刷新 MCP 服务「${id}」` }];
  try {
    if ((id === "web-search" || id === "search") && rt.services?.searchMcp) {
      const view = await rt.services.searchMcp.check({});
      const providers = Object.entries(view.providers).map(([provider, info]) => ({
        provider,
        keys: info.credentials.map(({ id: keyId, status, checkedAt }) => ({
          id: keyId,
          status,
          checkedAt,
        })),
      }));
      steps.push({
        stage: "check_providers",
        status: "done",
        detail: "已完成 Exa / Tavily 连通性检查",
      });
      const result = { serverId: "web-search", kind: "search", enabled: view.enabled, providers };
      rt.services.broadcasts?.recordOperationResult({
        kind: "mcp.changed",
        title: "MCP 连通性检查完成（web-search）",
        summary: `已完成联网搜索（web-search）连通性自检，当前状态：${view.enabled ? "已开启" : "未开启"}。`,
        target: { scope: "all_groups" },
        outcome: "ok",
        steps,
        result,
        actorId,
      });
      return { ok: true, steps, result };
    }

    const builtin = rt.services?.builtinMcps?.list().find((entry) => entry.id === id);
    if (builtin && rt.services?.builtinMcps) {
      const view = await rt.services.builtinMcps.check(id);
      const healthy = view.status === "ok" || view.status === "unchecked";
      steps.push({
        stage: "check_builtin",
        status: healthy ? "done" : "failed",
        detail: `内置 MCP「${view.navLabel}」状态：${view.status}${view.statusSummary ? `（${view.statusSummary}）` : ""}`,
      });
      const result = {
        serverId: id,
        kind: "builtin",
        name: view.navLabel,
        enabled: view.enabled,
        status: view.status,
        statusSummary: view.statusSummary,
        checkedAt: view.checkedAt,
        toolCount: view.tools.length,
      };
      rt.services.broadcasts?.recordOperationResult({
        kind: "mcp.changed",
        title: `内置 MCP 自检完成（${id}）`,
        summary: `内置 MCP「${view.navLabel}」自检结果：${view.status}${view.statusSummary ? ` - ${view.statusSummary}` : ""}。`,
        target: { scope: "all_groups" },
        outcome: healthy ? "ok" : "failed",
        steps,
        result,
        actorId,
      });
      return { ok: healthy, steps, result };
    }

    const external = rt.services?.mcp?.catalog().servers.find((entry) => entry.id === id);
    if (external && rt.services?.mcp) {
      const catalog = await rt.services.mcp.refresh(id);
      const refreshed = catalog.servers.find((s) => s.id === id);
      steps.push({
        stage: "refresh_external",
        status: "done",
        detail: `外部 MCP「${id}」刷新完成，发现 ${refreshed?.tools.length ?? 0} 个工具`,
      });
      const result = {
        serverId: id,
        kind: "external",
        enabled: refreshed?.enabled ?? false,
        status: refreshed?.status ?? "unchecked",
        totalToolCount: refreshed?.tools.length ?? 0,
        approvedToolCount:
          refreshed?.tools.filter((t) => t.supported && Boolean(t.approval)).length ?? 0,
      };
      rt.services.broadcasts?.recordOperationResult({
        kind: "mcp.changed",
        title: `外部 MCP 刷新完成（${id}）`,
        summary: `外部 MCP「${id}」工具发现完成，共 ${result.totalToolCount} 个工具（已审核 ${result.approvedToolCount} 个）。`,
        target: { scope: "all_groups" },
        outcome: "ok",
        steps,
        result,
        actorId,
      });
      return { ok: true, steps, result };
    }

    return {
      ok: false,
      error: `未找到支持检查或刷新的 MCP 服务「${id}」，请先用 platform_mcp_status 查询`,
    };
  } catch (error) {
    const reason = error instanceof Error ? error.message.slice(0, 180) : "检查失败";
    steps.push({ stage: "check_failed", status: "failed", detail: reason });
    rt.services?.broadcasts?.recordOperationResult({
      kind: "mcp.changed",
      title: `MCP 自检失败（${id}）`,
      summary: `检查 MCP 服务「${id}」失败：${reason}`,
      target: { scope: "all_groups" },
      outcome: "failed",
      steps,
      result: { serverId: id, error: reason },
      actorId,
    });
    return { ok: false, serverId: id, steps, error: reason };
  }
}

export function mcpSwitch(
  rt: ControlRuntime,
  input: z.infer<typeof mcpSwitchInput>,
  ctx: ToolContext,
) {
  const serverId = input.serverId.trim();
  const actionLabel = input.enabled ? "开启" : "关闭";

  if ((serverId === "web-search" || serverId === "search") && rt.services?.searchMcp) {
    const searchMcp = rt.services.searchMcp;
    const current = searchMcp.view();
    if (current.enabled === input.enabled) {
      return {
        changed: false,
        serverId: "web-search",
        reason: `联网搜索已经是${actionLabel}状态`,
      };
    }
    if (
      input.enabled &&
      !Object.values(current.providers).some((provider) => provider.credentials.length > 0)
    ) {
      return {
        changed: false,
        serverId: "web-search",
        reason: "启用联网搜索前需要先在控制台配置至少一个 Exa 或 Tavily API Key",
      };
    }
    const revision = current.revision;
    return rt.propose(
      ctx,
      `要${actionLabel} MCP 服务「Exa + Tavily 联网搜索（web-search）」吗？所有会话都会生效哦。`,
      () => {
        const updated = searchMcp.patch({ revision, enabled: input.enabled });
        const activeToolCount = updated.enabled ? 1 : 0;
        const steps = [
          {
            stage: "validate_revision",
            status: "done" as const,
            detail: `校验配置版本 v${revision}`,
          },
          {
            stage: "apply_switch",
            status: "done" as const,
            detail: `状态 ${current.enabled ? "开启" : "关闭"} → ${updated.enabled ? "开启" : "关闭"}（新版本 v${updated.revision}）`,
          },
          {
            stage: "effective_tools",
            status: "done" as const,
            detail: `当前可用搜索工具数：${activeToolCount}`,
          },
        ];
        rt.services?.broadcasts?.recordOperationResult({
          kind: "mcp.changed",
          title: `MCP 服务已${actionLabel}（web-search）`,
          summary: `联网搜索（web-search）已${actionLabel}，生效工具数 ${activeToolCount}。`,
          target: { scope: "all_groups" },
          outcome: "ok",
          steps,
          result: {
            serverId: "web-search",
            kind: "search",
            before: { enabled: current.enabled, revision },
            after: { enabled: updated.enabled, revision: updated.revision },
            activeToolCount,
          },
          actorId: ctx.actorId,
        });
        if (input.enabled && input.verify) {
          void runMcpCheck(rt, "web-search", ctx.actorId).catch(() => {});
        }
        return [
          `已${actionLabel} MCP 服务「Exa + Tavily 联网搜索（web-search）」，立即生效～`,
          `进度与结果：v${revision} → v${updated.revision}｜当前可用工具数 ${activeToolCount}${input.enabled && input.verify ? "｜已触发后台连通性校验" : ""}`,
        ].join("\n");
      },
    );
  }

  const builtin = rt.services?.builtinMcps?.list().find((entry) => entry.id === serverId);
  if (builtin && rt.services?.builtinMcps) {
    const builtinMcps = rt.services.builtinMcps;
    const currentToolsets = builtin.toolsets.filter((t) => t.enabled).map((t) => t.id);
    const nextToolsets = input.toolsets;
    const toolsetsChanged =
      nextToolsets !== undefined &&
      JSON.stringify([...new Set(nextToolsets)].sort()) !==
        JSON.stringify([...new Set(currentToolsets)].sort());
    if (builtin.enabled === input.enabled && !toolsetsChanged) {
      return {
        changed: false,
        serverId,
        reason: `内置 MCP「${builtin.navLabel}」已经是目标状态`,
      };
    }
    const revision = builtin.revision;
    const detail =
      nextToolsets !== undefined
        ? `（启用工具集：${nextToolsets.length ? nextToolsets.join(", ") : "无"}）`
        : "";
    return rt.propose(
      ctx,
      `要${actionLabel}内置 MCP 服务「${builtin.navLabel}（${serverId}）」${detail}吗？所有会话都会生效哦。`,
      () => {
        const updated = builtinMcps.patch(serverId, {
          revision,
          enabled: input.enabled,
          ...(nextToolsets !== undefined ? { toolsets: nextToolsets } : {}),
        });
        const enabledToolsetIds = updated.toolsets.filter((t) => t.enabled).map((t) => t.id);
        const enabledSet = new Set(enabledToolsetIds);
        const activeTools = updated.enabled
          ? updated.tools
              .filter((t) => !t.toolset || !updated.toolsets.length || enabledSet.has(t.toolset))
              .map((t) => t.name)
          : [];
        const steps = [
          {
            stage: "validate_revision",
            status: "done" as const,
            detail: `校验配置版本 v${revision}`,
          },
          {
            stage: "apply_switch",
            status: "done" as const,
            detail: `状态 ${builtin.enabled ? "开启" : "关闭"} → ${updated.enabled ? "开启" : "关闭"}（新版本 v${updated.revision}）`,
          },
          {
            stage: "effective_tools",
            status: "done" as const,
            detail: `生效工具数 ${activeTools.length}${enabledToolsetIds.length ? `（工具集：${enabledToolsetIds.join(", ")}）` : ""}`,
          },
        ];
        rt.services?.broadcasts?.recordOperationResult({
          kind: "mcp.changed",
          title: `内置 MCP 已${actionLabel}（${serverId}）`,
          summary: `内置 MCP「${updated.navLabel}（${serverId}）」已${actionLabel}${detail}，当前生效工具 ${activeTools.length} 个。`,
          target: { scope: "all_groups" },
          outcome: "ok",
          steps,
          result: {
            serverId,
            kind: "builtin",
            before: { enabled: builtin.enabled, toolsets: currentToolsets, revision },
            after: {
              enabled: updated.enabled,
              toolsets: enabledToolsetIds,
              revision: updated.revision,
            },
            activeToolCount: activeTools.length,
            activeTools: activeTools.slice(0, 20),
          },
          actorId: ctx.actorId,
        });
        if (input.enabled && input.verify) {
          void runMcpCheck(rt, serverId, ctx.actorId).catch(() => {});
        }
        return [
          `已${actionLabel}内置 MCP 服务「${updated.navLabel}（${serverId}）」${detail}，立即生效～`,
          `进度与结果：v${revision} → v${updated.revision}｜当前生效工具 ${activeTools.length} 个${input.enabled && input.verify ? "｜已触发后台连通性校验" : ""}`,
        ].join("\n");
      },
    );
  }

  const external = rt.services?.mcp?.catalog().servers.find((entry) => entry.id === serverId);
  if (external && rt.services?.mcp) {
    const mcp = rt.services.mcp;
    if (external.enabled === input.enabled) {
      return {
        changed: false,
        serverId,
        reason: `外部 MCP「${serverId}」已经是${actionLabel}状态`,
      };
    }
    const revision = external.revision;
    return rt.propose(
      ctx,
      `要${actionLabel}外部 MCP 服务「${serverId}」吗？所有会话都会生效哦。`,
      () => {
        const catalog = mcp.setEnabled(serverId, { revision, enabled: input.enabled });
        const after = catalog.servers.find((s) => s.id === serverId);
        const approvedCount = after
          ? after.tools.filter((t) => t.supported && Boolean(t.approval)).length
          : 0;
        const activeToolCount = after?.enabled ? approvedCount : 0;
        rt.services?.broadcasts?.recordOperationResult({
          kind: "mcp.changed",
          title: `外部 MCP 已${actionLabel}（${serverId}）`,
          summary: `外部 MCP「${serverId}」已${actionLabel}，当前已审核生效工具 ${activeToolCount} 个。`,
          target: { scope: "all_groups" },
          outcome: "ok",
          steps: [
            { stage: "validate_revision", status: "done", detail: `校验配置版本 v${revision}` },
            {
              stage: "apply_switch",
              status: "done",
              detail: `状态 ${external.enabled ? "开启" : "关闭"} → ${input.enabled ? "开启" : "关闭"}（新版本 v${after?.revision ?? revision + 1}）`,
            },
            {
              stage: "effective_tools",
              status: "done",
              detail: `已审核生效工具 ${activeToolCount} 个`,
            },
          ],
          result: {
            serverId,
            kind: "external",
            before: { enabled: external.enabled, revision },
            after: { enabled: input.enabled, revision: after?.revision ?? revision + 1 },
            activeToolCount,
          },
          actorId: ctx.actorId,
        });
        if (input.enabled && input.verify) {
          void runMcpCheck(rt, serverId, ctx.actorId).catch(() => {});
        }
        return [
          `已${actionLabel}外部 MCP 服务「${serverId}」，立即生效～`,
          `进度与结果：v${revision} → v${after?.revision ?? revision + 1}｜已审核生效工具 ${activeToolCount} 个${input.enabled && input.verify ? "｜已触发后台工具刷新" : ""}`,
        ].join("\n");
      },
    );
  }

  return {
    changed: false,
    error: `未找到 MCP 服务「${serverId}」，请先调用 platform_mcp_status 查看可用服务 ID`,
  };
}

export function agentMcpStatus(rt: ControlRuntime, input: z.infer<typeof agentMcpStatusInput>) {
  const agentMcp = rt.services?.agentMcp;
  if (!agentMcp) return { error: "Agent MCP 分配服务未启用" };
  const view = agentMcp.view(input.agentId);
  return {
    agentId: input.agentId,
    revision: view.revision,
    usesDefault: view.usesDefault ?? false,
    assignedToolIds: view.toolIds,
    availableTools: view.tools
      .filter((tool) => tool.available)
      .map(({ id, name, server }) => ({ id, name, server })),
    unavailableCount: view.tools.filter((tool) => !tool.available).length,
  };
}

export function agentMcpAssign(
  rt: ControlRuntime,
  input: z.infer<typeof agentMcpAssignInput>,
  ctx: ToolContext,
) {
  const agentMcp = rt.services?.agentMcp;
  if (!agentMcp) return { error: "Agent MCP 分配服务未启用" };
  const current = agentMcp.view(input.agentId);
  const nextIds = [...new Set(input.toolIds)];
  const invalid = nextIds.filter(
    (id) => !current.toolIds.includes(id) && !current.tools.some((t) => t.id === id && t.available),
  );
  if (invalid.length) {
    return {
      changed: false,
      error: `以下工具当前不可用或未通过审核：${invalid.join(", ")}`,
    };
  }
  const added = nextIds.filter((id) => !current.toolIds.includes(id));
  const removed = current.toolIds.filter((id) => !nextIds.includes(id));
  if (!added.length && !removed.length) {
    return { changed: false, reason: `${input.agentId} 的 MCP 工具分配已经是目标列表` };
  }
  const revision = current.revision;
  const summaryParts = [
    ...(added.length ? [`新增：${added.join(", ")}`] : []),
    ...(removed.length ? [`移除：${removed.join(", ")}`] : []),
  ];
  return rt.propose(
    ctx,
    `要调整 ${input.agentId} 的 MCP 工具分配吗？所有会话都会生效哦：\n${summaryParts.join("\n")}`,
    () => {
      const saved = agentMcp.save(input.agentId, { revision, toolIds: nextIds });
      rt.services?.broadcasts?.recordOperationResult({
        kind: "mcp.changed",
        title: `已调整 ${input.agentId} 工具分配`,
        summary: `${input.agentId} MCP 工具分配已更新（${summaryParts.join("；")}），当前共 ${saved.toolIds.length} 个工具。`,
        target: { scope: "all_groups" },
        outcome: "ok",
        steps: [
          {
            stage: "validate_tools",
            status: "done",
            detail: `校验 ${nextIds.length} 个目标工具`,
          },
          {
            stage: "save_assignment",
            status: "done",
            detail: `v${revision} → v${saved.revision}（${summaryParts.join("；")}）`,
          },
        ],
        result: {
          agentId: input.agentId,
          added,
          removed,
          assignedToolCount: saved.toolIds.length,
          usesDefault: saved.usesDefault ?? false,
        },
        actorId: ctx.actorId,
      });
      return [
        `已更新 ${input.agentId} 的 MCP 工具分配，立即生效～`,
        `进度与结果：v${revision} → v${saved.revision}｜${summaryParts.join("；")}｜当前共 ${saved.toolIds.length} 个工具`,
      ].join("\n");
    },
  );
}
