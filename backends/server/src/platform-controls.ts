import { randomBytes } from "node:crypto";
import { z } from "zod";
import {
  agentBindingSchema,
  systemEventKindSchema,
  usageRangeSchema,
  type BuildInfo,
  type ConnectorView,
  type UsageMetrics,
} from "@agent-platform/api-contracts";
import {
  AUTO_COMPACT_RATIO,
  actorContext,
  formatLocalTime,
  messageSource,
  resolveContextBudget,
  type ManualCompactResult,
} from "@agent-platform/core";
import { chatAgent, memoryAgent } from "@agent-platform/domains";
import { hasRole } from "@agent-platform/protocol";
import type { ArchivedMessage, PlatformStore, RunRecord } from "@agent-platform/store";
import {
  ToolReply,
  ToolPolicyError,
  type ToolCatalogEntry,
  type ToolContext,
} from "@agent-platform/tools";
import type { AgentMcp } from "./agent-mcp.js";
import type { BuiltinMcpRegistry } from "./builtin-mcp.js";
import type { ConfigurationService } from "./configuration.js";
import type { McpExtensions } from "./mcp.js";
import type { SearchMcpConfiguration } from "./search-mcp.js";
import type { SystemBroadcastService } from "./system-broadcast.js";
import type { UpdateControl } from "./updates.js";
import { buildUsageSummary } from "./usage-analytics.js";
import { HttpError } from "./errors.js";

const empty = z.strictObject({});
const manageAdminInput = z.strictObject({
  userId: z.string().trim().min(1).max(128).describe("本会话中已上报的目标用户精确 ID，不接受昵称"),
  action: z.enum(["grant", "revoke"]).describe("grant 授予平台管理员；revoke 撤销平台管理员"),
});
const compactInput = z.strictObject({
  mode: z
    .enum(["all", "research_only"])
    .optional()
    .describe(
      "可选压缩模式：research_only（仅压缩联网调研产生的外部污染回合，保留全部正常对话）或 all（默认，清理联网污染回合并压缩活跃历史窗口）。",
    ),
  keepRecent: z
    .number()
    .int()
    .min(0)
    .max(10)
    .optional()
    .describe("可选（mode=all 时生效）：压缩后在活跃窗口中保留最近几条历史消息（0–10，默认 0）。"),
});
const adjustContextInput = z.strictObject({
  revision: agentBindingSchema.shape.revision
    .optional()
    .describe("可选配置 revision；不传时使用当前主 Agent 配置 revision。"),
  maxContextTokens: z
    .number()
    .int()
    .min(1024)
    .max(10_000_000)
    .nullable()
    .describe(
      "目标工作上下文上限（token 数，1024–10,000,000），传 null 恢复默认 256k / 模型原生窗口。",
    ),
});
const noticeSubscriptionInput = z.strictObject({
  action: z
    .enum(["status", "subscribe", "unsubscribe"])
    .describe(
      "status 查询当前群是否已订阅更新通知；subscribe 订阅当前群；unsubscribe 取消当前群订阅。",
    ),
});
const configurableAgentIdSchema = z.enum([
  "chat.main",
  "research.agent",
  "coding.specialist",
  "system.memory",
  "system.guard",
]);
const mcpAssignableAgentIdSchema = z.enum(["chat.main", "research.agent", "coding.specialist"]);
const agentSettingsInput = z.strictObject({
  agentId: configurableAgentIdSchema
    .optional()
    .describe(
      "可选目标 Agent ID（默认 chat.main；也可查 research.agent / coding.specialist / system.memory / system.guard）",
    ),
});
const change = z.strictObject({
  agentId: configurableAgentIdSchema
    .optional()
    .describe(
      "可选目标 Agent ID（默认 chat.main；也可配置 research.agent / coding.specialist / system.memory / system.guard）",
    ),
  revision: agentBindingSchema.shape.revision,
  models: agentBindingSchema.shape.models
    .optional()
    .describe("有序模型 ID，首项主用，其余回退。只在用户要求切换时传入。"),
  temperature: agentBindingSchema.shape.temperature.optional().describe("0–2，null 恢复自动"),
  reasoningEffort: agentBindingSchema.shape.reasoningEffort.optional().describe("null 恢复自动"),
  guardEnabled: z
    .boolean()
    .optional()
    .describe("仅 agentId=system.guard 时可用：true 开启工具守卫模型，false 关闭"),
  maxContextTokens: z
    .number()
    .int()
    .min(1024)
    .max(10_000_000)
    .nullable()
    .optional()
    .describe("可选工作上下文上限（token 数，null 恢复默认）"),
});
const mcpCheckInput = z.strictObject({
  serverId: z
    .string()
    .trim()
    .min(1)
    .max(80)
    .describe(
      "要自检/刷新的 MCP 服务 ID（如 web-search、github、web-fetch、sandbox、info-feeds 或外部 MCP ID）",
    ),
});
const agentMcpStatusInput = z.strictObject({
  agentId: mcpAssignableAgentIdSchema
    .optional()
    .default("research.agent")
    .describe("目标 Agent ID：chat.main / research.agent / coding.specialist"),
});
const agentMcpAssignInput = z.strictObject({
  agentId: mcpAssignableAgentIdSchema.describe(
    "目标 Agent ID：chat.main / research.agent / coding.specialist",
  ),
  toolIds: z
    .array(z.string().trim().min(1).max(128))
    .max(80)
    .describe("完整的目标工具 ID 列表（来自 platform_agent_mcp_status 中的 available 工具）"),
});
const diagnosticsInput = z.strictObject({
  limit: z.number().int().min(1).max(20).optional().default(8),
  currentConversationOnly: z
    .boolean()
    .optional()
    .default(false)
    .describe("true 仅查当前会话的近期失败；false 查全平台近期失败 Run"),
});
const directoryInput = z.strictObject({
  scope: z
    .enum(["all", "groups", "users"])
    .optional()
    .default("all")
    .describe("查询范围：all（群与用户）/ groups（平台群）/ users（平台身份组）"),
});

const usageSummaryInput = z.strictObject({
  range: usageRangeSchema
    .optional()
    .default("7d")
    .describe("统计时间范围：24h / 7d（默认）/ 30d / all"),
  includeConversations: z
    .boolean()
    .optional()
    .default(true)
    .describe("是否包含按会话拆分的 Top 10 Token 消耗列表"),
});
const mcpSwitchInput = z.strictObject({
  serverId: z
    .string()
    .trim()
    .min(1)
    .max(80)
    .describe(
      "MCP 服务 ID（来自 platform_mcp_status，如 web-search、github、web-fetch、sandbox、info-feeds 或外部 MCP ID）",
    ),
  enabled: z.boolean().describe("true 开启服务；false 关闭服务"),
  toolsets: z
    .array(z.string().trim().min(1).max(64))
    .max(20)
    .optional()
    .describe("可选（仅部分内置 MCP 支持）：同时指定启用的工具集 ID 列表"),
  verify: z
    .boolean()
    .optional()
    .default(false)
    .describe("可选：开启服务后自动异步跑一次连通性检查并把最终结果回流到系统事件"),
});
const broadcastInput = z.strictObject({
  title: z.string().trim().min(1).max(120).describe("公告标题，如「服务维护通知」"),
  content: z.string().trim().min(1).max(1500).describe("要向群聊广播的核心公告内容"),
  target: z
    .enum(["subscribed", "all_groups", "current_group"])
    .optional()
    .default("subscribed")
    .describe(
      "广播范围：subscribed（默认，已订阅通知群）/ all_groups（全部平台群）/ current_group（仅当前群）",
    ),
  mode: z
    .enum(["agent_activate", "direct_send"])
    .optional()
    .default("agent_activate")
    .describe("投递模式：agent_activate（由我用自然口吻转达，默认）或 direct_send（原文直发）"),
});
const broadcastHistoryInput = z.strictObject({
  limit: z.number().int().min(1).max(20).optional().default(10),
  kind: systemEventKindSchema.optional().describe("可选按系统事件类型筛选"),
});
const evaluateUpdateInput = z.strictObject({
  autoApply: z
    .boolean()
    .optional()
    .default(true)
    .describe("评估认为需要更新时是否自动提交更新检查（跨大版本默认执行）"),
  allowBroadcast: z
    .boolean()
    .optional()
    .default(true)
    .describe("是否允许在决定更新时向订阅群广播预告"),
});

interface Proposal {
  code: string;
  runId: string;
  expires: number;
  requiredRole: "admin" | "owner";
  apply(): string;
}

export interface ContextControl {
  isCompacting(conversationKey: string): boolean;
  compact(
    conversationKey: string,
    currentMessageId: string,
    signal: AbortSignal,
    options?: { keepRecent?: number | undefined; mode?: "all" | "research_only" | undefined },
  ): Promise<ManualCompactResult>;
}

export interface PlatformControlServices {
  mcp?: McpExtensions | undefined;
  searchMcp?: SearchMcpConfiguration | undefined;
  builtinMcps?: BuiltinMcpRegistry | undefined;
  agentMcp?: AgentMcp | undefined;
  broadcasts?: SystemBroadcastService | undefined;
  regressionDir?: string | undefined;
}

export class PlatformControls {
  private readonly pending = new Map<string, Proposal>();
  private catalog?: ToolCatalogEntry[];

  constructor(
    private readonly store: PlatformStore,
    private readonly config: ConfigurationService,
    private readonly connectors: () => ConnectorView[],
    private readonly build?: BuildInfo,
    private readonly updates?: UpdateControl,
    private readonly contextControl?: ContextControl,
    private readonly services?: PlatformControlServices,
  ) {}

  private binding(agentId = chatAgent.id) {
    return this.config.agents().find(({ id }) => id === agentId)!.binding;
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

  private propose(
    ctx: ToolContext,
    summary: string,
    apply: () => string,
    requiredRole: Proposal["requiredRole"] = "admin",
  ) {
    const now = Date.now();
    for (const [key, item] of this.pending) if (item.expires <= now) this.pending.delete(key);
    const key = JSON.stringify([ctx.conversationId, ctx.actorId]);
    if (this.pending.get(key)?.runId === ctx.runId) return { error: "每轮只允许一份提案" };
    const code = randomBytes(4).toString("hex").toUpperCase();
    this.pending.set(key, { code, runId: ctx.runId, expires: now + 120_000, requiredRole, apply });
    this.store.settings.audit("platform.proposed", {
      runId: ctx.runId,
      actorId: ctx.actorId,
      summary,
    });
    return new ToolReply(
      "confirmation",
      `${summary}\n我还没动手哦。请你本人在这里用「确认 ${code}」或「取消 ${code}」回复我，2 分钟内有效。`,
    );
  }

  // Only literal text from a new connector event can consume a proposal. No model tool can confirm it.
  command(archived: ArchivedMessage, run: RunRecord): string | undefined {
    const { segments } = archived.message;
    if (
      archived.self ||
      archived.replay ||
      segments.some(
        (s) =>
          s.type !== "text" &&
          s.type !== "quote" &&
          !(s.type === "mention" && s.user.userId === "bot"),
      )
    )
      return;
    const text = segments
      .flatMap((s) => (s.type === "text" ? [s.text] : []))
      .join("")
      .trim();
    const match = /^(确认|取消)\s+([0-9a-f]{8})$/i.exec(text);
    if (!match) return;
    const key = JSON.stringify([archived.conversationKey, run.actorId]);
    const proposal = this.pending.get(key);
    const finish = (outcome: string, message: string) => {
      this.store.settings.audit("platform.confirmation", {
        runId: run.id,
        actorId: run.actorId,
        proposalRunId: proposal?.runId,
        outcome,
      });
      return message;
    };
    if (!proposal || proposal.code !== match[2]!.toUpperCase())
      return finish("invalid", "这个确认码和你在这里发起的操作对不上哦。");
    this.pending.delete(key);
    if (proposal.expires <= Date.now())
      return finish("expired", "确认码过期啦，需要的话再跟我说一次吧。");
    if (!hasRole(this.store.settings.role(archived.message), proposal.requiredRole))
      return finish("denied", "你现在没有管理权限，我先取消这次操作了。");
    if (match[1] === "取消") return finish("cancelled", "好呀，已经取消啦。");
    try {
      return finish("applied", proposal.apply());
    } catch (error) {
      if (error instanceof HttpError) {
        if (error.code === "REVISION_CONFLICT")
          return finish("conflict", "配置已变化，我没有覆盖新设置。要改的话再跟我说一次吧。");
        if (error.code === "MODEL_CHANGED" || error.code === "MODEL_UNAVAILABLE")
          return finish("failed", "可用模型变了，我没改设置。我们重新选一下吧。");
        if (error.code === "UPDATE_UNAVAILABLE")
          return finish("failed", "我暂时连不上更新器，这次没能发起更新。");
        if (error.code === "OWNER_REQUIRED")
          return finish("denied", "只有平台所有者可以授予或撤销管理员角色，这次没有修改。");
        if (error.code === "SEARCH_KEY_REQUIRED")
          return finish(
            "failed",
            "启用联网搜索前需要先在控制台配置至少一个 API Key，这次没有修改。",
          );
      }
      return finish("failed", "这次我没能确认操作结果，先看看现在的状态吧。");
    }
  }

  private sourceMessage(ctx: ToolContext) {
    const run = this.store.runs.get(ctx.runId);
    const source = run && this.store.archive.messageById(ctx.conversationId, run.messageId);
    if (!source || this.store.users.resolveMessageUserId(source) !== ctx.actorId)
      throw new ToolPolicyError("无法核实本次发言人");
    return source;
  }

  private manageAdmin({ userId, action }: z.infer<typeof manageAdminInput>, ctx: ToolContext) {
    this.sourceMessage(ctx);
    const target = this.store.users.resolveInConversation(ctx.conversationId, userId);
    if (!target)
      return { changed: false, reason: "当前会话没有这个已识别的用户，请确认精确用户 ID。" };
    if (target.role === "owner")
      return { changed: false, reason: "此操作不能修改平台所有者的角色。" };
    const role = action === "grant" ? "admin" : "member";
    const roleLabel = role === "admin" ? "管理员" : "成员";
    if (target.role === role)
      return { changed: false, reason: `目标已是平台${roleLabel}，角色未修改。` };
    const label = `${target.displayName}（${target.id}）`;
    return this.propose(
      ctx,
      `要将 ${label} 设为平台${roleLabel}吗？该平台用户的所有绑定账号都会生效。`,
      () => {
        if (!this.store.users.hasMemberInConversation(ctx.conversationId, target.id))
          throw new HttpError(409, "REVISION_CONFLICT", "目标已不在可核实的会话归档中");
        const result = this.store.users.changeAdmin(
          ctx.actorId,
          target.id,
          target.revision,
          action,
        );
        if (result === "denied") throw new HttpError(403, "OWNER_REQUIRED", "需要平台 owner");
        if (result === "conflict") throw new HttpError(409, "REVISION_CONFLICT", "目标身份已变化");
        this.services?.broadcasts?.notifyContext(
          "identity.role_changed",
          "成员平台角色变动",
          `成员 ${target.displayName} 的平台角色已由 ${target.role} 调整为 ${role}。`,
          { scope: "user_groups", userId: target.id },
          {
            userId: target.id,
            displayName: target.displayName,
            previousRole: target.role,
            newRole: role,
          },
          ctx.actorId,
        );
        return `已确认 ${label} 的平台角色为${roleLabel}（${role}），已生效。`;
      },
      "owner",
    );
  }

  private configure(input: z.infer<typeof change>, ctx: ToolContext) {
    const targetAgentId = input.agentId ?? chatAgent.id;
    const targetView = this.config.agents().find(({ id }) => id === targetAgentId);
    if (!targetView) return { error: `找不到目标 Agent：${targetAgentId}` };
    const current = targetView.binding;
    if (input.revision !== current.revision) return { error: "配置已变化，请重新读取后再提议" };
    if (targetAgentId !== "system.guard" && input.guardEnabled !== undefined) {
      return { error: "仅 system.guard 支持 guardEnabled 开关" };
    }
    const { agentId: _agentId, maxContextTokens, ...rest } = input;
    const nextBudget = { ...current.budget };
    if (maxContextTokens !== undefined) {
      if (maxContextTokens === null) delete nextBudget.maxContextTokens;
      else nextBudget.maxContextTokens = maxContextTokens;
    }
    const next = agentBindingSchema.safeParse({
      ...current,
      ...rest,
      budget: nextBudget,
    });
    if (!next.success) return { error: "模型列表无效，请选择 1–5 个不重复的可用模型" };
    const available = this.models();
    const selected = next.data.models.flatMap((id) => available.filter((m) => m.id === id));
    if (selected.length !== next.data.models.length)
      return { error: "模型不可用，请重新查询模型目录" };
    const changes: string[] = [];
    if (JSON.stringify(current.models) !== JSON.stringify(next.data.models)) {
      const labels = selected.map((model) => {
        const name = model.name.replace(/\s+/g, " ");
        const duplicate = available.some(
          (m) => m.id !== model.id && m.name.replace(/\s+/g, " ") === name,
        );
        return `${name}${model.simulated ? " (Mock)" : ""}${duplicate ? ` [${model.id.slice(0, 8)}]` : ""}`;
      });
      changes.push(`模型顺序：${labels.join(" → ")}`);
    }
    if (current.reasoningEffort !== next.data.reasoningEffort)
      changes.push(
        `思考强度：${current.reasoningEffort ?? "自动"} → ${next.data.reasoningEffort ?? "自动"}`,
      );
    if (current.temperature !== next.data.temperature)
      changes.push(`温度：${current.temperature ?? "自动"} → ${next.data.temperature ?? "自动"}`);
    if (current.budget.maxContextTokens !== next.data.budget.maxContextTokens) {
      const prevCap = current.budget.maxContextTokens ?? "默认";
      const nextCap = next.data.budget.maxContextTokens ?? "默认";
      changes.push(`工作上下文上限：${prevCap} → ${nextCap}`);
    }
    if (targetAgentId === "system.guard" && current.guardEnabled !== next.data.guardEnabled) {
      changes.push(
        `工具守卫审核：${current.guardEnabled ? "开启" : "关闭"} → ${next.data.guardEnabled ? "开启" : "关闭"}`,
      );
    }
    if (!changes.length) return { changed: false, reason: "配置已经是目标值" };
    const targetLabel =
      targetAgentId === chatAgent.id ? "" : `（目标 Agent：${targetView.name} / ${targetAgentId}）`;
    return this.propose(
      ctx,
      `要我这样改吗${targetLabel}？所有会话都会生效哦：\n${changes.join("\n")}`,
      () => {
        const models = this.models();
        if (
          selected.some(
            (m) => !models.some((item) => item.id === m.id && item.revision === m.revision),
          )
        )
          throw new HttpError(409, "MODEL_CHANGED", "模型已变化，请重新发起。");
        this.config.bind(targetAgentId, next.data);
        return `我改好啦${targetLabel}，下一轮就会生效～\n${changes.join("\n")}`;
      },
    );
  }

  private adjustContext(input: z.infer<typeof adjustContextInput>, ctx: ToolContext) {
    const current = this.binding();
    if (input.revision !== undefined && input.revision !== current.revision)
      return { error: "配置已变化，请重新读取后再提议" };
    const nextBudget = { ...current.budget };
    if (input.maxContextTokens === null) delete nextBudget.maxContextTokens;
    else nextBudget.maxContextTokens = input.maxContextTokens;
    const next = agentBindingSchema.safeParse({ ...current, budget: nextBudget });
    if (!next.success) return { error: "上下文预算参数无效，需为 1024–10,000,000 的整数或 null" };
    if (current.budget.maxContextTokens === next.data.budget.maxContextTokens) {
      return {
        changed: false,
        reason: "工作上下文上限已经是目标值",
        maxContextTokens: current.budget.maxContextTokens ?? null,
      };
    }
    const primaryId = current.models[0];
    const nativeWindow = primaryId
      ? (this.config.models().find((m) => m.id === primaryId)?.contextWindow ?? null)
      : null;
    const prevEffective = resolveContextBudget(nativeWindow, current.budget.maxContextTokens);
    const nextEffective = resolveContextBudget(nativeWindow, next.data.budget.maxContextTokens);
    const prevLabel = current.budget.maxContextTokens?.toLocaleString("en-US") ?? "默认 (256,000)";
    const nextLabel =
      next.data.budget.maxContextTokens?.toLocaleString("en-US") ?? "默认 (256,000)";
    const capNote =
      nativeWindow != null &&
      next.data.budget.maxContextTokens != null &&
      next.data.budget.maxContextTokens > nativeWindow
        ? `\n注意：当前主模型原生窗口为 ${nativeWindow.toLocaleString("en-US")} tokens，实际生效预算将受限于 ${nextEffective.toLocaleString("en-US")} tokens。`
        : `\n实际生效预算：${prevEffective.toLocaleString("en-US")} → ${nextEffective.toLocaleString("en-US")} tokens`;
    return this.propose(
      ctx,
      `要调整主 Agent 的工作上下文上限吗？所有会话都会生效哦：\n工作上下文上限：${prevLabel} → ${nextLabel}${capNote}`,
      () => {
        this.config.bind(chatAgent.id, next.data);
        return `我已经把工作上下文上限调整好啦，下一轮就会生效～\n工作上下文上限：${prevLabel} → ${nextLabel}`;
      },
    );
  }

  private async checkUpdate(ctx: ToolContext, propose: boolean) {
    const updates = this.updates;
    if (!updates)
      return {
        state: "unmanaged",
        build: this.build ?? null,
        reason: "尚未连接自动更新通道，暂时无法在线检查新版本",
      };
    const latest = await updates.inspect?.(ctx.signal).catch(() => null);
    const status = await updates.status();
    ctx.signal.throwIfAborted();
    void this.services?.broadcasts?.syncUpdateProgress();
    const result = { status, latest: latest ?? null, queued: false };
    if (status.paused) return { ...result, reason: "自动更新已暂停，请先在控制台恢复更新" };
    if (["downloading", "waiting", "installing"].includes(status.state))
      return { ...result, reason: "自动更新已在进行，不需要重复操作" };
    if (!latest) return { ...result, reason: "本次未能核实最新正式版，不能断言已是最新" };
    if (!latest.newer) {
      const reason =
        latest.version === status.version ? "已经是最新正式版" : "没有更高的正式版可更新";
      if (propose && status.version)
        return new ToolReply(
          "brief",
          `我现在用的是 ${status.version}，${reason}啦。`,
          status.version,
        );
      return { ...result, reason };
    }
    if (
      latest.blocked === "failed" ||
      (latest.blocked === undefined &&
        status.state === "rolled_back" &&
        status.targetVersion === latest.version)
    )
      return { ...result, reason: "该制品安装失败并已回滚，等待新的发布构建" };
    if (latest.blocked) return { ...result, reason: "该构建已取消或回退，可在控制台手动重新检查" };
    if (!propose) return { ...result, reason: "有新正式版" };
    if (!hasRole(this.store.settings.roleFor(ctx.actorId), "admin"))
      throw new ToolPolicyError("平台权限已变化");
    return this.propose(
      ctx,
      `有新版本 ${latest.version} 啦！要我更新到最新正式版吗？安装时我会短暂离线。`,
      () => {
        if (!updates.requestCheck())
          throw new HttpError(409, "UPDATE_UNAVAILABLE", "更新器未连接，未提交请求。");
        this.services?.broadcasts?.recordOperationResult({
          kind: "platform.update",
          title: `已提交版本更新请求（${latest.version}）`,
          summary: `管理员已确认从 ${status.version ?? "当前版本"} 更新至 ${latest.version}，更新器正在后台拉取并等待空闲安装。`,
          target: { scope: "subscribed" },
          outcome: "ok",
          steps: [
            { stage: "check_version", status: "done", detail: `检测到新版本 ${latest.version}` },
            { stage: "user_confirm", status: "done", detail: "发起人已确认升级提案" },
            { stage: "queue_update", status: "running", detail: "已提交更新器下载与等待安装" },
          ],
          result: { currentVersion: status.version, targetVersion: latest.version, queued: true },
          actorId: ctx.actorId,
        });
        return `我已经发起更新检查啦（目标版本 ${latest.version}），后台正在拉取更新包，等手头的事忙完就会安装～`;
      },
    );
  }

  private modelLabel(modelId: string | null | undefined): string | null {
    if (!modelId) return null;
    const available = this.models().find((m) => m.id === modelId);
    if (available) return `${available.name}${available.simulated ? " (Mock)" : ""}`;
    return this.config.models().find((m) => m.id === modelId)?.name ?? null;
  }

  private contextStatus(ctx: ToolContext) {
    const run = this.store.runs.get(ctx.runId);
    const source = run
      ? this.store.archive.messageById(ctx.conversationId, run.messageId)
      : undefined;
    const main = this.config.agent();
    const usage = this.store.executions.conversationUsage(ctx.conversationId, main.id);
    const primaryModelId = usage?.modelId ?? this.binding().models[0] ?? null;
    const modelRecord = primaryModelId
      ? this.config.models().find((model) => model.id === primaryModelId)
      : undefined;
    const nativeWindow = usage?.contextWindow ?? modelRecord?.contextWindow ?? null;
    const contextBudget = resolveContextBudget(nativeWindow, main.budget.maxContextTokens);
    const autoCompactThresholdPercent = Math.round(AUTO_COMPACT_RATIO * 100);
    const autoCompactThresholdTokens = Math.floor(contextBudget * AUTO_COMPACT_RATIO);
    const contextTokens = usage?.contextTokens ?? null;
    const usagePercent =
      contextTokens != null && contextBudget > 0
        ? Number(((contextTokens / contextBudget) * 100).toFixed(1))
        : null;
    const cacheHitRatePercent =
      usage?.cachedInputTokens != null &&
      usage.cacheReportedInputTokens != null &&
      usage.cacheReportedInputTokens > 0
        ? Number(((usage.cachedInputTokens / usage.cacheReportedInputTokens) * 100).toFixed(1))
        : null;
    const compactedThroughId = this.store.memory.compactedThrough(ctx.conversationId);
    const compactedThroughMsg = compactedThroughId
      ? this.store.archive.messageById(ctx.conversationId, compactedThroughId)
      : undefined;
    const stats = this.store.archive.uncompactedStats(
      ctx.conversationId,
      compactedThroughId,
      source?.id,
    );
    const idleMinutesSincePrevious =
      stats.previousSentAt && stats.newestSentAt
        ? Math.max(
            0,
            Math.round(
              (Date.parse(stats.newestSentAt) - Date.parse(stats.previousSentAt)) / 60_000,
            ),
          )
        : null;
    const summaries = this.store.memory
      .list(ctx.conversationId)
      .filter(
        (item) => item.status === "active" && item.subject === "group" && item.kind === "summary",
      );
    const availableModelIds = new Set(this.models().map((model) => model.id));
    const memoryBinding = this.config.agents().find(({ id }) => id === memoryAgent.id)?.binding;
    const memoryModelBound = Boolean(memoryBinding?.models.some((id) => availableModelIds.has(id)));
    const mainModelBound = this.binding().models.some((id) => availableModelIds.has(id));
    const taintedTurns = this.store.research.listTaintedTurns(ctx.conversationId, false);
    const pollutedResearchTurns = taintedTurns.filter((t) => !t.compactedAt).length;
    const compactedResearchTurns = taintedTurns.length - pollutedResearchTurns;
    return {
      revision: this.binding().revision,
      modelName: this.modelLabel(primaryModelId),
      contextTokens,
      contextEstimated: usage?.contextEstimated ?? false,
      contextWindow: nativeWindow,
      maxContextTokens: main.budget.maxContextTokens ?? null,
      contextBudget,
      usagePercent,
      totalTokens: usage?.totalTokens ?? null,
      totalInputTokens: usage?.totalInputTokens ?? null,
      totalOutputTokens: usage?.totalOutputTokens ?? null,
      cachedInputTokens: usage?.cachedInputTokens ?? null,
      cacheHitRatePercent,
      activeWindow: {
        uncompactedMessages: stats.count,
        estimatedActiveTokens: stats.estimatedTokens,
        autoCompactThresholdPercent,
        autoCompactThresholdTokens,
        pollutedResearchTurns,
        compactedResearchTurns,
        oldestActiveMessageAt: stats.oldestSentAt ? formatLocalTime(stats.oldestSentAt) : null,
        newestActiveMessageAt: stats.newestSentAt ? formatLocalTime(stats.newestSentAt) : null,
        idleMinutesSincePrevious,
      },
      compaction: {
        hasCompacted: Boolean(compactedThroughId),
        compactedThroughAt: compactedThroughMsg
          ? formatLocalTime(compactedThroughMsg.message.sentAt)
          : null,
        summaryCount: summaries.length,
        summarySlots: summaries.slice(0, 6).map((item) => item.slot),
        memoryModelBound,
        canCompact: Boolean(this.contextControl) && (memoryModelBound || mainModelBound),
        inProgress: this.contextControl?.isCompacting(ctx.conversationId) ?? false,
      },
    };
  }

  private async compactContext(input: z.infer<typeof compactInput>, ctx: ToolContext) {
    if (!this.contextControl) {
      return {
        compacted: false,
        reason: "当前实例未启用上下文压缩控制器",
        compactedMessages: 0,
        remainingMessages: 0,
        compactedThroughAt: null,
        summaries: [],
      };
    }
    const run = this.store.runs.get(ctx.runId);
    if (!run) throw new ToolPolicyError("无法定位本次会话运行记录");
    const { modelId, ...result } = await this.contextControl.compact(
      ctx.conversationId,
      run.messageId,
      ctx.signal,
      input,
    );
    const summaryCount = this.store.memory
      .list(ctx.conversationId)
      .filter(
        (item) => item.status === "active" && item.subject === "group" && item.kind === "summary",
      ).length;
    const modelName = this.modelLabel(modelId);
    return {
      ...result,
      summaryCount,
      ...(modelName ? { modelName } : {}),
    };
  }

  private updateNoticeSubscription(
    input: z.infer<typeof noticeSubscriptionInput>,
    ctx: ToolContext,
  ) {
    const run = this.store.runs.get(ctx.runId);
    const source = run && this.store.archive.messageById(ctx.conversationId, run.messageId);
    if (!source) throw new ToolPolicyError("无法定位本次会话运行记录");
    if (source.message.conversation.kind === "private") {
      return {
        ok: false,
        subscribed: false,
        reason: "仅支持群聊订阅更新通知，私聊不支持订阅。",
      };
    }
    const group = this.store.groups.get(ctx.conversationId);
    if (!group) throw new ToolPolicyError("无法定位当前平台群记录");
    if (input.action === "status") {
      return {
        ok: true,
        action: "status",
        subscribed: group.updateNotices,
        group: { id: group.conversationKey, name: group.name },
        totalSubscribedGroups: this.store.groups.updateNoticeTargets().length,
      };
    }
    const enabled = input.action === "subscribe";
    const result = this.store.groups.setUpdateNotice(ctx.conversationId, enabled, ctx.actorId);
    if (result === "missing" || result === "private") {
      return {
        ok: false,
        subscribed: false,
        reason: "仅支持群聊订阅更新通知，私聊不支持订阅。",
      };
    }
    return {
      ok: true,
      action: input.action,
      changed: result.changed,
      subscribed: result.group.updateNotices,
      group: { id: result.group.conversationKey, name: result.group.name },
      totalSubscribedGroups: result.totalSubscribedGroups,
    };
  }

  private formatUsageMetrics(metrics: UsageMetrics) {
    const cacheHitRatePercent =
      metrics.cachedInputTokens != null &&
      metrics.cacheReportedInputTokens != null &&
      metrics.cacheReportedInputTokens > 0
        ? Number(((metrics.cachedInputTokens / metrics.cacheReportedInputTokens) * 100).toFixed(1))
        : null;
    return {
      callCount: metrics.callCount,
      totalTokens: metrics.totalTokens,
      inputTokens: metrics.inputTokens,
      outputTokens: metrics.outputTokens,
      cachedInputTokens: metrics.cachedInputTokens,
      cacheHitRatePercent,
      avgTtftMs: metrics.avgTtftMs,
      tokensPerSec: metrics.tokensPerSec,
      estimated: metrics.estimated,
    };
  }

  private usageSummary(input: z.infer<typeof usageSummaryInput>) {
    const summary = buildUsageSummary(
      this.store,
      chatAgent.id,
      this.services?.regressionDir,
      input.range,
      {
        providers: this.config.providers(),
        models: this.config.models(),
      },
    );
    return {
      range: summary.range,
      generatedAt: summary.generatedAt,
      overall: this.formatUsageMetrics(summary.overall),
      production: this.formatUsageMetrics(summary.production),
      mockConversations: this.formatUsageMetrics(summary.mockConversations),
      regression: {
        reportCount: summary.regression.reportCount,
        scenarioCount: summary.regression.scenarioCount,
        passedCount: summary.regression.passedCount,
        ...this.formatUsageMetrics(summary.regression),
      },
      byAgent: summary.byAgent.slice(0, 12).map((item) => ({
        agentId: item.agentId,
        productionTokens: item.productionTokens,
        testTokens: item.testTokens,
        ...this.formatUsageMetrics(item),
      })),
      byModel: summary.byModel.slice(0, 12).map((item) => ({
        providerName: item.providerName,
        modelName: item.modelName,
        remoteModelId: item.remoteModelId,
        simulated: item.simulated,
        productionTokens: item.productionTokens,
        testTokens: item.testTokens,
        ...this.formatUsageMetrics(item),
      })),
      ...(input.includeConversations
        ? {
            byConversation: summary.byConversation.slice(0, 10).map((item) => ({
              name: item.name,
              platform: item.platform,
              isTest: item.isTest,
              mainTokens: item.mainTokens,
              subagentTokens: item.subagentTokens,
              latestAt: item.latestAt ? formatLocalTime(item.latestAt) : null,
              ...this.formatUsageMetrics(item),
            })),
          }
        : {}),
    };
  }

  private mcpStatus() {
    const servers: Record<string, unknown>[] = [];
    if (this.services?.searchMcp) {
      const view = this.services.searchMcp.view();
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
    if (this.services?.builtinMcps) {
      for (const view of this.services.builtinMcps.list()) {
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
    if (this.services?.mcp) {
      for (const server of this.services.mcp.catalog().servers) {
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

  private mcpSwitch(input: z.infer<typeof mcpSwitchInput>, ctx: ToolContext) {
    const serverId = input.serverId.trim();
    const actionLabel = input.enabled ? "开启" : "关闭";

    if ((serverId === "web-search" || serverId === "search") && this.services?.searchMcp) {
      const searchMcp = this.services.searchMcp;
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
      return this.propose(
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
          this.services?.broadcasts?.recordOperationResult({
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
            void this.runMcpCheck("web-search", ctx.actorId).catch(() => {});
          }
          return [
            `已${actionLabel} MCP 服务「Exa + Tavily 联网搜索（web-search）」，立即生效～`,
            `进度与结果：v${revision} → v${updated.revision}｜当前可用工具数 ${activeToolCount}${input.enabled && input.verify ? "｜已触发后台连通性校验" : ""}`,
          ].join("\n");
        },
      );
    }

    const builtin = this.services?.builtinMcps?.list().find((entry) => entry.id === serverId);
    if (builtin && this.services?.builtinMcps) {
      const builtinMcps = this.services.builtinMcps;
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
      return this.propose(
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
          this.services?.broadcasts?.recordOperationResult({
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
            void this.runMcpCheck(serverId, ctx.actorId).catch(() => {});
          }
          return [
            `已${actionLabel}内置 MCP 服务「${updated.navLabel}（${serverId}）」${detail}，立即生效～`,
            `进度与结果：v${revision} → v${updated.revision}｜当前生效工具 ${activeTools.length} 个${input.enabled && input.verify ? "｜已触发后台连通性校验" : ""}`,
          ].join("\n");
        },
      );
    }

    const external = this.services?.mcp?.catalog().servers.find((entry) => entry.id === serverId);
    if (external && this.services?.mcp) {
      const mcp = this.services.mcp;
      if (external.enabled === input.enabled) {
        return {
          changed: false,
          serverId,
          reason: `外部 MCP「${serverId}」已经是${actionLabel}状态`,
        };
      }
      const revision = external.revision;
      return this.propose(
        ctx,
        `要${actionLabel}外部 MCP 服务「${serverId}」吗？所有会话都会生效哦。`,
        () => {
          const catalog = mcp.setEnabled(serverId, { revision, enabled: input.enabled });
          const after = catalog.servers.find((s) => s.id === serverId);
          const approvedCount = after
            ? after.tools.filter((t) => t.supported && Boolean(t.approval)).length
            : 0;
          const activeToolCount = after?.enabled ? approvedCount : 0;
          this.services?.broadcasts?.recordOperationResult({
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
            void this.runMcpCheck(serverId, ctx.actorId).catch(() => {});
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

  private proposeBroadcast(input: z.infer<typeof broadcastInput>, ctx: ToolContext) {
    const broadcasts = this.services?.broadcasts;
    if (!broadcasts) {
      return { ok: false, error: "系统广播服务未启用" };
    }
    const target =
      input.target === "current_group"
        ? { scope: "groups" as const, conversationKeys: [ctx.conversationId] }
        : { scope: input.target };
    const groups = broadcasts.resolveTargets(target);
    if (!groups.length) {
      return {
        ok: false,
        reason:
          input.target === "subscribed"
            ? "当前还没有已订阅通知的群聊，可以先用 platform_update_notices 订阅或改选 all_groups / current_group"
            : "找不到可投递的目标群聊（私聊不支持群公告广播）",
      };
    }
    const previewNames = groups
      .slice(0, 6)
      .map((g) => g.name)
      .join("、");
    const suffix =
      groups.length > 6 ? ` 等共 ${groups.length} 个群` : `（共 ${groups.length} 个群）`;
    const modeLabel = input.mode === "direct_send" ? "原文直发" : "由我自然转达";
    return this.propose(
      ctx,
      `要向 ${previewNames}${suffix} 广播系统公告吗？\n标题：${input.title}\n模式：${modeLabel}\n内容：${input.content}`,
      () => {
        broadcasts.dispatchAsync({
          kind: "platform.announcement",
          mode: input.mode,
          title: input.title,
          content: input.content,
          target,
          actorId: ctx.actorId,
        });
        return `已确认提交系统公告「${input.title}」，正在向 ${previewNames}${suffix} 投递～`;
      },
    );
  }

  private broadcastHistory(input: z.infer<typeof broadcastHistoryInput>) {
    const broadcasts = this.services?.broadcasts;
    const subscribed = this.store.groups.updateNoticeTargets();
    return {
      subscribedGroups: subscribed.map((g) => ({
        conversationKey: g.conversationKey,
        name: g.name,
        platform: g.platform,
      })),
      records: broadcasts ? broadcasts.list({ limit: input.limit, kind: input.kind }) : [],
    };
  }

  private async runMcpCheck(serverId: string, actorId?: string) {
    const id = serverId.trim();
    const steps: {
      stage: string;
      status: "running" | "done" | "failed" | "skipped";
      detail: string;
    }[] = [{ stage: "start_check", status: "done", detail: `开始检查/刷新 MCP 服务「${id}」` }];
    try {
      if ((id === "web-search" || id === "search") && this.services?.searchMcp) {
        const view = await this.services.searchMcp.check({});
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
        this.services.broadcasts?.recordOperationResult({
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

      const builtin = this.services?.builtinMcps?.list().find((entry) => entry.id === id);
      if (builtin && this.services?.builtinMcps) {
        const view = await this.services.builtinMcps.check(id);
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
        this.services.broadcasts?.recordOperationResult({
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

      const external = this.services?.mcp?.catalog().servers.find((entry) => entry.id === id);
      if (external && this.services?.mcp) {
        const catalog = await this.services.mcp.refresh(id);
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
        this.services.broadcasts?.recordOperationResult({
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
      this.services?.broadcasts?.recordOperationResult({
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

  private agentMcpStatus(input: z.infer<typeof agentMcpStatusInput>) {
    const agentMcp = this.services?.agentMcp;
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

  private agentMcpAssign(input: z.infer<typeof agentMcpAssignInput>, ctx: ToolContext) {
    const agentMcp = this.services?.agentMcp;
    if (!agentMcp) return { error: "Agent MCP 分配服务未启用" };
    const current = agentMcp.view(input.agentId);
    const nextIds = [...new Set(input.toolIds)];
    const invalid = nextIds.filter(
      (id) =>
        !current.toolIds.includes(id) && !current.tools.some((t) => t.id === id && t.available),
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
    return this.propose(
      ctx,
      `要调整 ${input.agentId} 的 MCP 工具分配吗？所有会话都会生效哦：\n${summaryParts.join("\n")}`,
      () => {
        const saved = agentMcp.save(input.agentId, { revision, toolIds: nextIds });
        this.services?.broadcasts?.recordOperationResult({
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

  private diagnostics(input: z.infer<typeof diagnosticsInput>, ctx: ToolContext) {
    const runs = this.store.runs
      .list(120)
      .filter(
        (run) => !input.currentConversationOnly || run.conversationKey === ctx.conversationId,
      );
    const failedRuns: Record<string, unknown>[] = [];
    for (const run of runs) {
      const nodes = this.store.executions.list(run.id);
      const failedNodes = nodes.filter((node) => node.state === "failed");
      if (run.state !== "failed" && failedNodes.length === 0) continue;
      failedRuns.push({
        runId: run.id,
        state: run.state,
        at: formatLocalTime(run.createdAt),
        modelId: run.modelId ?? null,
        error: run.error?.slice(0, 200) ?? null,
        failedNodes: failedNodes.slice(0, 6).map((node) => ({
          kind: node.kind,
          agentId: node.agentId,
          name: node.name,
          durationMs: node.durationMs ?? null,
          error: node.error?.slice(0, 200) ?? null,
        })),
      });
      if (failedRuns.length >= input.limit) break;
    }
    return {
      scope: input.currentConversationOnly ? "current_conversation" : "all",
      checkedRuns: runs.length,
      failedCount: failedRuns.length,
      failedRuns,
    };
  }

  private directory(input: z.infer<typeof directoryInput>) {
    const out: Record<string, unknown> = {};
    if (input.scope === "all" || input.scope === "groups") {
      out.groups = this.store.groups.list("group").map((g) => ({
        conversationKey: g.conversationKey,
        name: g.name,
        platform: g.platform,
        updateNotices: g.updateNotices,
        memberCount: g.memberCount,
        lastActiveAt: formatLocalTime(g.lastActiveAt),
      }));
    }
    if (input.scope === "all" || input.scope === "users") {
      out.users = this.store.users.list().map((u) => ({
        id: u.id,
        displayName: u.displayName,
        role: u.role,
        accountCount: u.accounts.length,
        activeMemoryCount: u.activeMemoryCount,
      }));
    }
    return out;
  }

  private async evaluateUpdate(input: z.infer<typeof evaluateUpdateInput>, ctx: ToolContext) {
    const broadcasts = this.services?.broadcasts;
    if (!broadcasts) {
      return { error: "系统广播与更新评估服务未启用" };
    }
    return broadcasts.evaluateUpdate({
      autoApply: input.autoApply,
      allowBroadcast: input.allowBroadcast,
      actorId: ctx.actorId,
      signal: ctx.signal,
    });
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
    return [
      define(
        "platform_whoami",
        "仅需重新核实时调用。返回当前发言人的最新平台角色和消息来源（simulator 为 Mock 工作台）；groupRole 只是群内身份，不授予平台权限。不能查询他人。",
        empty,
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
        "仅平台 owner 明确要求给当前会话中已识别的用户授予或撤销平台管理员时调用。用消息或观察成员中的精确用户 ID，不能猜，不能按同名用户匹配；只创建确认提案，需原发起人确认，服务端确认成功前不得说已修改。",
        manageAdminInput,
        "owner_proposal",
        (input, ctx) => this.manageAdmin(input, ctx),
      ),
      define(
        "platform_version",
        "查询本实例当前版本、提交、构建时间及更新状态。",
        empty,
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
        "只读查询最新正式版本，不触发下载或安装。注意查询时间，无法核实时不要猜测。",
        empty,
        "public",
        (_, ctx) => this.checkUpdate(ctx, false),
      ),
      define(
        "platform_context_status",
        "只读查询当前会话的上下文窗口状态：最近主模型输入 Token、上下文预算与占用百分比、缓存命中率、活跃未压缩消息数与空闲时长、最近压缩时间、现有群短记忆摘要及是否支持立即压缩。严格限定当前会话。",
        empty,
        "public",
        (_, ctx) => this.contextStatus(ctx),
      ),
      define(
        "platform_compact_context",
        "直接压缩当前会话的活跃历史窗口：将当前触发消息之前的未压缩消息整理为群短记忆摘要并推进压缩游标，原文永久保留在归档中可随时回查。仅 admin/owner 可用，免确认码；可按需传入 keepRecent（0–10）保留最近几条旧消息。",
        compactInput,
        "admin_write",
        (input, ctx) => this.compactContext(input, ctx),
        60_000,
      ),
      define(
        "platform_adjust_context",
        "提议调整主 Agent 的全局工作上下文窗口上限（maxContextTokens，1024–10,000,000 或 null 恢复默认 256k/模型原生窗口）。仅 admin/owner 可用，需发起人确认。",
        adjustContextInput,
        "proposal",
        (input, ctx) => this.adjustContext(input, ctx),
      ),
      define(
        "platform_status",
        "查看服务运行时长、连接器在线情况与更新状态。",
        empty,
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
        "查看主 Agent 或指定子 Agent（research.agent / coding.specialist / system.memory / system.guard）的模型顺序、温度、思考强度、工作上下文上限、守卫开关和配置 revision。modelNames 与 models 顺序对应，null 表示自动或默认。",
        agentSettingsInput,
        "admin",
        (input) => {
          const targetId = input.agentId ?? chatAgent.id;
          const allAgents = this.config.agents();
          const target = allAgents.find((item) => item.id === targetId) ?? allAgents[0]!;
          const { revision, models, temperature, reasoningEffort, budget, guardEnabled } =
            target.binding;
          const available = this.models();
          const formatNames = (ids: readonly string[]) =>
            ids.map((id) => {
              const model = available.find((item) => item.id === id);
              return model ? `${model.name}${model.simulated ? " (Mock)" : ""}` : "不可用";
            });
          const modelNames = formatNames(models);
          const primaryId = models[0];
          const primaryModelContextWindow = primaryId
            ? (this.config.models().find((item) => item.id === primaryId)?.contextWindow ?? null)
            : null;
          return {
            agentId: target.id,
            agentName: target.name,
            inheritsModels: target.inheritsModels ?? false,
            revision,
            models,
            modelNames,
            temperature,
            reasoningEffort,
            ...(guardEnabled !== undefined ? { guardEnabled } : {}),
            maxContextTokens: budget.maxContextTokens ?? null,
            primaryModelContextWindow,
            effectiveContextBudget: resolveContextBudget(
              primaryModelContextWindow,
              budget.maxContextTokens,
            ),
            ...(!input.agentId
              ? {
                  otherAgents: allAgents
                    .filter((item) => item.id !== target.id)
                    .map((item) => ({
                      id: item.id,
                      name: item.name,
                      inheritsModels: item.inheritsModels ?? false,
                      revision: item.binding.revision,
                      modelNames: formatNames(item.binding.models),
                      temperature: item.binding.temperature,
                      reasoningEffort: item.binding.reasoningEffort ?? null,
                      ...(item.binding.guardEnabled !== undefined
                        ? { guardEnabled: item.binding.guardEnabled }
                        : {}),
                    })),
                }
              : {}),
          };
        },
      ),
      define(
        "agent_list_models",
        "列出已启用供应商的模型 ID、名称及是否为 Mock。",
        empty,
        "admin",
        () => this.models(),
      ),
      define(
        "agent_configure",
        "提议修改主 Agent 或指定子 Agent（research.agent / coding.specialist / system.memory / system.guard）的模型顺序、思考强度、温度或守卫开关。先用 agent_get_settings 获取 revision，仅传要求修改的字段。需发起人确认。",
        change,
        "proposal",
        (input, ctx) => this.configure(input, ctx),
      ),
      define(
        "platform_update",
        "用户明确要求升级时调用一次。自动先查版本，仅有新版时请求发起人确认。无新版时直接告知结果，不重复调用。",
        empty,
        "proposal",
        (_, ctx) => this.checkUpdate(ctx, true),
      ),
      define(
        "platform_update_notices",
        "查询、订阅或取消当前群聊的平台系统通知与更新广播。仅 admin/owner 在群聊内可用，免确认码。",
        noticeSubscriptionInput,
        "admin_write",
        (input, ctx) => this.updateNoticeSubscription(input, ctx),
      ),
      define(
        "platform_usage_summary",
        "只读查询平台全局 Token 使用情况与性能统计（支持按 24h / 7d / 30d / all 筛选，返回生产/测试/回归汇总、缓存命中率、平均首字延迟 TTFT、输出速率 tok/s，以及按 Agent、按模型和按会话的明细）。仅 admin/owner 可用。",
        usageSummaryInput,
        "admin",
        (input) => this.usageSummary(input),
      ),
      define(
        "platform_mcp_status",
        "只读查看平台全部 MCP 服务（联网搜索、GitHub / WebFetch / Sandbox / InfoFeeds 等内置 MCP 及外部 MCP）的开关状态、可用工具集与配置版本，不返回任何密钥。仅 admin/owner 可用。",
        empty,
        "admin",
        () => this.mcpStatus(),
      ),
      define(
        "platform_mcp_switch",
        "提议开启或关闭指定 MCP 服务（内置 MCP 可同步调整 toolsets 工具集，可选 verify=true 在开启后异步做连通性检查）。变更后会把阶段进度与最终生效工具结果回流给 Agent。先用 platform_mcp_status 核对 serverId，需发起人确认。",
        mcpSwitchInput,
        "proposal",
        (input, ctx) => this.mcpSwitch(input, ctx),
      ),
      define(
        "platform_mcp_check",
        "对指定 MCP 服务执行连通性自检或工具刷新（web-search 检 Key 状态、内置 MCP 检健康与额度、外部 MCP 刷新发现工具），实时返回阶段进度与最终结果并回流系统事件。仅 admin/owner 可用。",
        mcpCheckInput,
        "admin_write",
        (input, ctx) => this.runMcpCheck(input.serverId, ctx.actorId),
        30_000,
      ),
      define(
        "platform_agent_mcp_status",
        "只读查看指定 Agent（chat.main / research.agent / coding.specialist）当前已分配的 MCP 工具及可选工具目录。仅 admin/owner 可用。",
        agentMcpStatusInput,
        "admin",
        (input) => this.agentMcpStatus(input),
      ),
      define(
        "platform_agent_mcp_assign",
        "提议修改指定 Agent 的 MCP 工具分配列表，生效后回流进度与变更结果。先用 platform_agent_mcp_status 查看可用工具 ID，需发起人确认。",
        agentMcpAssignInput,
        "proposal",
        (input, ctx) => this.agentMcpAssign(input, ctx),
      ),
      define(
        "platform_diagnostics",
        "只读查询近期失败的 Run、模型错误与工具报错摘要（已脱敏，不含密钥），用于自查故障原因。仅 admin/owner 可用。",
        diagnosticsInput,
        "admin",
        (input, ctx) => this.diagnostics(input, ctx),
      ),
      define(
        "platform_directory",
        "只读查询平台已知群聊（名称、订阅状态、成员数）与平台身份组（展示名、角色、关联账号数），不含凭据。仅 admin/owner 可用。",
        directoryInput,
        "admin",
        (input) => this.directory(input),
      ),
      define(
        "platform_broadcast",
        "提议向订阅群、全部平台群或当前群发送系统公告广播（支持由我自然转达或原文直发）。仅 admin/owner 可用，需发起人确认。",
        broadcastInput,
        "proposal",
        (input, ctx) => this.proposeBroadcast(input, ctx),
      ),
      define(
        "platform_broadcast_history",
        "只读查询近期系统广播与系统事件记录（公告、更新评估、身份组变动、MCP 变更）以及当前已订阅通知的群聊列表。仅 admin/owner 可用。",
        broadcastHistoryInput,
        "admin",
        (input) => this.broadcastHistory(input),
      ),
      define(
        "platform_evaluate_update",
        "自主检查最新正式版本并评估是否需要更新及是否向订阅群广播：跨大版本（major）强制建议/执行更新并通知，小补丁（patch）可自主选择跳过或静默不打扰群友。仅 admin/owner 可用。",
        evaluateUpdateInput,
        "admin_write",
        (input, ctx) => this.evaluateUpdate(input, ctx),
        45_000,
      ),
    ];
  }
}
