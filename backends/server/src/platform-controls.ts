import { z } from "zod";
import type { BuildInfo, ConnectorView } from "@agent-platform/api-contracts";
import { actorContext, messageSource } from "@agent-platform/core";
import { chatAgent } from "@agent-platform/domains";
import { hasRole } from "@agent-platform/protocol";
import type { ArchivedMessage, PlatformStore, RunRecord } from "@agent-platform/store";
import { ToolPolicyError, type ToolCatalogEntry, type ToolContext } from "@agent-platform/tools";
import type { ConfigurationService } from "./configuration.js";
import type { UpdateControl } from "./updates.js";
import { ProposalManager } from "./controls/confirmations.js";
import {
  adjustContext,
  agentGetSettings,
  compactContext,
  configureAgent,
  contextStatus,
  diagnostics,
  directory,
  manageAdmin,
  usageSummary,
} from "./controls/agent-context-controls.js";
import {
  agentMcpAssign,
  agentMcpStatus,
  mcpStatus,
  mcpSwitch,
  runMcpCheck,
} from "./controls/mcp-controls.js";
import {
  broadcastHistory,
  checkUpdate,
  evaluateUpdate,
  proposeBroadcast,
  updateNoticeSubscription,
} from "./controls/update-broadcast-controls.js";
import {
  archiveChatInput,
  backupCreateInput,
  compactExecutionsInput,
  dataArchiveChat,
  dataBackupCreate,
  dataBreakdown,
  dataBreakdownInput,
  dataCompactExecutions,
  dataOverview,
  dataPruneAudit,
  dataVacuum,
  pruneAuditInput,
} from "./controls/data-controls.js";
import {
  adjustContextInput,
  agentConfigureInput,
  agentMcpAssignInput,
  agentMcpStatusInput,
  agentSettingsInput,
  broadcastHistoryInput,
  broadcastInput,
  compactInput,
  diagnosticsInput,
  directoryInput,
  emptyInput,
  evaluateUpdateInput,
  manageAdminInput,
  mcpCheckInput,
  mcpSwitchInput,
  noticeSubscriptionInput,
  usageSummaryInput,
  type ContextControl,
  type ControlRuntime,
  type PlatformControlServices,
  type Proposal,
} from "./controls/types.js";

export type { ContextControl, PlatformControlServices };

export class PlatformControls {
  private readonly proposals: ProposalManager;
  private readonly runtime: ControlRuntime;
  private catalog?: ToolCatalogEntry[];

  constructor(
    private readonly store: PlatformStore,
    private readonly config: ConfigurationService,
    private readonly connectors: () => ConnectorView[],
    private readonly build?: BuildInfo,
    private readonly updates?: UpdateControl,
    private readonly contextControl?: ContextControl,
    private readonly services?: PlatformControlServices,
  ) {
    this.proposals = new ProposalManager(store);
    this.runtime = {
      store,
      config,
      connectors,
      build,
      updates,
      contextControl,
      services,
      binding: (agentId = chatAgent.id) =>
        this.config.agents().find(({ id }) => id === agentId)!.binding,
      models: () => this.models(),
      modelLabel: (modelId) => this.modelLabel(modelId),
      sourceMessage: (ctx) => this.sourceMessage(ctx),
      propose: (ctx, summary, apply, requiredRole: Proposal["requiredRole"] = "admin") =>
        this.proposals.propose(ctx, summary, apply, requiredRole),
    };
  }

  private models() {
    const enabled = new Map(
      this.config
        .providers()
        .filter((p) => p.enabled)
        .map((p) => [p.id, p]),
    );
    return this.config.models().flatMap(({ id, name, connectionId, revision }) => {
      const provider = enabled.get(connectionId);
      return provider ? [{ id, name, revision, simulated: provider.adapter === "mock" }] : [];
    });
  }

  private modelLabel(modelId: string | null | undefined): string | null {
    if (!modelId) return null;
    const available = this.models().find((m) => m.id === modelId);
    if (available) return `${available.name}${available.simulated ? " (Mock)" : ""}`;
    return this.config.models().find((m) => m.id === modelId)?.name ?? null;
  }

  private sourceMessage(ctx: ToolContext) {
    const run = this.store.runs.get(ctx.runId);
    const source = run && this.store.archive.messageById(ctx.conversationId, run.messageId);
    if (!source || this.store.users.resolveMessageUserId(source) !== ctx.actorId)
      throw new ToolPolicyError("无法核实本次发言人");
    return source;
  }

  command(archived: ArchivedMessage, run: RunRecord): string | undefined {
    return this.proposals.command(archived, run);
  }

  tools(id: string): ToolCatalogEntry[] {
    if (id !== chatAgent.id) return [];
    return (this.catalog ??= this.createTools());
  }

  private createTools(): ToolCatalogEntry[] {
    const define = <S extends z.ZodType>(
      name: string,
      description: string,
      schema: S,
      access: "public" | "admin" | "admin_write" | "proposal" | "owner_proposal",
      handler: (input: z.infer<S>, context: ToolContext) => unknown,
      timeoutMs = 22_000,
    ): ToolCatalogEntry => {
      const { $schema: _, ...inputSchema } = z.toJSONSchema(schema);
      const write =
        access === "proposal" || access === "admin_write" || access === "owner_proposal";
      const conversationScoped = access === "public" || access === "admin_write";
      const contract: ToolCatalogEntry["contract"] = {
        name,
        description,
        requiredRole:
          access === "public" ? "member" : access === "owner_proposal" ? "owner" : "admin",
        scope: conversationScoped ? "conversation" : "global",
        risk: write ? "write" : "read",
        sideEffects: write,
        idempotent: !write,
        timeoutMs,
        category: "platform",
      };
      return {
        contract,
        inputSchema,
        assigned: true,
        bind: () => ({
          contract,
          inputSchema,
          parseInput: (input) => schema.parse(input),
          handler: async (input, context) => {
            if (!hasRole(this.store.settings.roleFor(context.actorId), contract.requiredRole))
              throw new ToolPolicyError("平台权限已变化");
            return handler(input as z.infer<S>, context);
          },
        }),
      };
    };

    const rt = this.runtime;
    return [
      define(
        "platform_whoami",
        "仅需重新核实时调用。返回当前发言人的最新平台角色和消息来源（simulator 为 Mock 工作台）；groupRole 只是群内身份，不授予平台权限。不能查询他人。",
        emptyInput,
        "public",
        (_, ctx) => {
          const source = this.sourceMessage(ctx);
          return {
            ...actorContext(source.message.sender, this.store.settings.roleFor(ctx.actorId), {
              userId: ctx.actorId,
              displayName: this.store.users.displayNameFor(ctx.actorId),
            }),
            messageSource: messageSource(source),
          };
        },
      ),
      define(
        "platform_manage_admin",
        "仅 owner 授予/撤销当前会话已识别用户的管理员角色（仅用精确 ID，需确认）。",
        manageAdminInput,
        "owner_proposal",
        (input, ctx) => manageAdmin(rt, input, ctx),
      ),
      define(
        "platform_version",
        "查询当前版本、构建时间与更新状态。",
        emptyInput,
        "public",
        async () => {
          void this.services?.broadcasts?.syncUpdateProgress();
          return {
            build: this.build ?? null,
            update: (await this.updates?.status()) ?? { state: "unmanaged" },
          };
        },
      ),
      define(
        "platform_check_update",
        "只读查询最新正式版本，不触发安装。",
        emptyInput,
        "public",
        (_, ctx) => checkUpdate(rt, ctx, false),
      ),
      define(
        "platform_context_status",
        "查询当前会话上下文 Token、预算占比、缓存命中与未压缩消息数。",
        emptyInput,
        "public",
        (_, ctx) => contextStatus(rt, ctx),
      ),
      define(
        "platform_compact_context",
        "压缩当前会话活跃历史为摘要（admin/owner 免确认，原文保留）。",
        compactInput,
        "admin_write",
        (input, ctx) => compactContext(rt, input, ctx),
        90_000,
      ),
      define(
        "platform_adjust_context",
        "提议调整主 Agent 上下文上限（admin/owner 需确认）。",
        adjustContextInput,
        "proposal",
        (input, ctx) => adjustContext(rt, input, ctx),
      ),
      define(
        "platform_status",
        "查看运行时长、连接器与更新状态。",
        emptyInput,
        "admin",
        async () => {
          void this.services?.broadcasts?.syncUpdateProgress();
          return {
            uptimeSeconds: Math.floor(process.uptime()),
            connectors: this.connectors().map(({ connectorId, connected }) => ({
              connectorId,
              connected,
            })),
            update: (await this.updates?.status()) ?? { state: "unmanaged" },
          };
        },
      ),
      define(
        "agent_get_settings",
        "查看主/子 Agent 模型、温度、思考强度、超时/输出/上下文预算与 revision。",
        agentSettingsInput,
        "admin",
        (input) => agentGetSettings(rt, input),
      ),
      define("agent_list_models", "列出已启用的可用模型 ID 与名称。", emptyInput, "admin", () =>
        this.models(),
      ),
      define(
        "agent_configure",
        "提议修改 Agent 模型、思考强度、温度、超时/输出/上下文预算或守卫开关（先查 revision，需确认）。",
        agentConfigureInput,
        "proposal",
        (input, ctx) => configureAgent(rt, input, ctx),
      ),
      define(
        "platform_update",
        "用户要求升级时调用一次：查新版并请求确认，无新版不重试。",
        emptyInput,
        "proposal",
        (_, ctx) => checkUpdate(rt, ctx, true),
      ),
      define(
        "platform_update_notices",
        "查询/订阅/取消当前群的更新广播（admin/owner 免确认）。",
        noticeSubscriptionInput,
        "admin_write",
        (input, ctx) => updateNoticeSubscription(rt, input, ctx),
      ),
      define(
        "platform_usage_summary",
        "查询平台全局 Token 统计、缓存命中、TTFT、速率与明细（admin/owner）。",
        usageSummaryInput,
        "admin",
        (input) => usageSummary(rt, input),
      ),
      define(
        "platform_mcp_status",
        "查看全部内置与外部 MCP 开关及工具集，不含密钥（admin/owner）。",
        emptyInput,
        "admin",
        () => mcpStatus(rt),
      ),
      define(
        "platform_mcp_switch",
        "提议开关 MCP 服务或调整 toolsets（需确认）。",
        mcpSwitchInput,
        "proposal",
        (input, ctx) => mcpSwitch(rt, input, ctx),
      ),
      define(
        "platform_mcp_check",
        "对指定 MCP 执行连通性自检或刷新工具（admin/owner）。",
        mcpCheckInput,
        "admin_write",
        (input, ctx) => runMcpCheck(rt, input.serverId, ctx.actorId),
        30_000,
      ),
      define(
        "platform_agent_mcp_status",
        "查看指定 Agent 已分配与可选的 MCP 工具（admin/owner）。",
        agentMcpStatusInput,
        "admin",
        (input) => agentMcpStatus(rt, input),
      ),
      define(
        "platform_agent_mcp_assign",
        "提议修改指定 Agent 的 MCP 工具分配（需确认）。",
        agentMcpAssignInput,
        "proposal",
        (input, ctx) => agentMcpAssign(rt, input, ctx),
      ),
      define(
        "platform_diagnostics",
        "查询近期失败 Run 与报错摘要，已脱敏（admin/owner）。",
        diagnosticsInput,
        "admin",
        (input, ctx) => diagnostics(rt, input, ctx),
      ),
      define(
        "platform_directory",
        "查询平台群聊与身份组目录，不含凭据（admin/owner）。",
        directoryInput,
        "admin",
        (input) => directory(rt, input),
      ),
      define(
        "platform_broadcast",
        "提议向群聊发送系统公告广播（需确认）。",
        broadcastInput,
        "proposal",
        (input, ctx) => proposeBroadcast(rt, input, ctx),
      ),
      define(
        "platform_broadcast_history",
        "查询近期系统广播与事件记录（admin/owner）。",
        broadcastHistoryInput,
        "admin",
        (input) => broadcastHistory(rt, input),
      ),
      define(
        "platform_evaluate_update",
        "检查新版并评估是否自动更新与广播（admin/owner）。",
        evaluateUpdateInput,
        "admin_write",
        (input, ctx) => evaluateUpdate(rt, input, ctx),
        45_000,
      ),
      define(
        "platform_data_overview",
        "查看数据库/WAL/空闲页/各数据域与分表真实字节占比、冷盘概览、迁移进度及清理建议（admin/owner）。",
        emptyInput,
        "admin",
        () => dataOverview(rt),
      ),
      define(
        "platform_data_breakdown",
        "下钻查看执行记录（按节点类型/Agent/字段与 Base64）、审计事件（按 kind）、配置键大小（不含任何密钥值）或聊天按天热冷分布（admin/owner）。",
        dataBreakdownInput,
        "admin",
        (input) => dataBreakdown(rt, input),
      ),
      define(
        "platform_data_compact_executions",
        "预览或瘦身旧执行记录 execution_nodes（剥离冗余 llm.request 与大 tool 输出，不影响聊天记录与记忆；owner 写操作需确认）。",
        compactExecutionsInput,
        "owner_proposal",
        (input, ctx) => dataCompactExecutions(rt, input, ctx),
        60_000,
      ),
      define(
        "platform_data_prune_audit",
        "预览或按天数与事件类型清理旧审计及接口请求日志（owner 写操作需确认）。",
        pruneAuditInput,
        "owner_proposal",
        (input, ctx) => dataPruneAudit(rt, input, ctx),
        60_000,
      ),
      define(
        "platform_data_archive_chat",
        "预览或将指定日期之前的聊天记录无损压缩至按天 .jsonl.br 冷盘（保留主键存根不断外键，owner 写操作需确认）。",
        archiveChatInput,
        "owner_proposal",
        (input, ctx) => dataArchiveChat(rt, input, ctx),
        60_000,
      ),
      define(
        "platform_data_backup",
        "提议创建在线一致性数据库快照（owner 需确认）。",
        backupCreateInput,
        "owner_proposal",
        (input, ctx) => dataBackupCreate(rt, input, ctx),
        60_000,
      ),
      define(
        "platform_data_vacuum",
        "提议执行 SQLite VACUUM 回收磁盘空闲页（owner 需确认）。",
        emptyInput,
        "owner_proposal",
        (_, ctx) => dataVacuum(rt, ctx),
        60_000,
      ),
    ];
  }
}
