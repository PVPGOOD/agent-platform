import { randomBytes } from "node:crypto";
import { z } from "zod";
import {
  agentBindingSchema,
  type BuildInfo,
  type ConnectorView,
  type UpdateNoticeGroup,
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
import { hasRole, identityKey } from "@agent-platform/protocol";
import type { ArchivedMessage, PlatformStore, RunRecord } from "@agent-platform/store";
import {
  ToolReply,
  ToolPolicyError,
  type ToolCatalogEntry,
  type ToolContext,
} from "@agent-platform/tools";
import type { ConfigurationService } from "./configuration.js";
import type { UpdateControl } from "./updates.js";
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
const change = z.strictObject({
  revision: agentBindingSchema.shape.revision,
  models: agentBindingSchema.shape.models
    .optional()
    .describe("有序模型 ID，首项主用，其余回退。只在用户要求切换时传入。"),
  temperature: agentBindingSchema.shape.temperature.optional().describe("0–2，null 恢复自动"),
  reasoningEffort: agentBindingSchema.shape.reasoningEffort.describe("null 恢复自动"),
  maxContextTokens: z
    .number()
    .int()
    .min(1024)
    .max(10_000_000)
    .nullable()
    .optional()
    .describe("可选工作上下文上限（token 数，null 恢复默认）"),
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
    private readonly defaultNoticeGroups: UpdateNoticeGroup[] = [],
  ) {}

  private binding() {
    return this.config.agents().find(({ id }) => id === chatAgent.id)!.binding;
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
      }
      return finish("failed", "这次我没能确认操作结果，先看看现在的状态吧。");
    }
  }

  private sourceMessage(ctx: ToolContext) {
    const run = this.store.runs.get(ctx.runId);
    const source = run && this.store.archive.messageById(ctx.conversationId, run.messageId);
    if (!source || identityKey(source.message.sender) !== ctx.actorId)
      throw new ToolPolicyError("无法核实本次发言人");
    return source;
  }

  private manageAdmin({ userId, action }: z.infer<typeof manageAdminInput>, ctx: ToolContext) {
    const { message } = this.sourceMessage(ctx);
    const { platform } = message.sender;
    const target = this.store.settings.identity(identityKey({ platform, userId }));
    if (!target || !this.store.archive.hasSpeaker(ctx.conversationId, platform, userId))
      return { changed: false, reason: "当前会话没有这个已识别的用户，请确认精确用户 ID。" };
    if (target.role === "owner")
      return { changed: false, reason: "此操作不能修改平台所有者的角色。" };
    const role = action === "grant" ? "admin" : "member";
    const roleLabel = role === "admin" ? "管理员" : "成员";
    if (target.role === role)
      return { changed: false, reason: `目标已是平台${roleLabel}，角色未修改。` };
    const label = `${target.platform}:${target.userId}`;
    return this.propose(
      ctx,
      `要将 ${label} 设为平台${roleLabel}吗？该用户的关联身份也会变为${roleLabel}。`,
      () => {
        if (!this.store.archive.hasSpeaker(ctx.conversationId, platform, userId))
          throw new HttpError(409, "REVISION_CONFLICT", "目标已不在可核实的会话归档中");
        const result = this.store.settings.changeAdmin(
          ctx.actorId,
          target.id,
          target.revision,
          action,
        );
        if (result === "denied") throw new HttpError(403, "OWNER_REQUIRED", "需要平台 owner");
        if (result === "conflict") throw new HttpError(409, "REVISION_CONFLICT", "目标身份已变化");
        return `已确认 ${label} 的平台角色为${roleLabel}（${role}），已生效。`;
      },
      "owner",
    );
  }

  private configure(input: z.infer<typeof change>, ctx: ToolContext) {
    const current = this.binding();
    if (input.revision !== current.revision) return { error: "配置已变化，请重新读取后再提议" };
    const { maxContextTokens, ...rest } = input;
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
    if (!changes.length) return { changed: false, reason: "配置已经是目标值" };
    return this.propose(ctx, `要我这样改吗？所有会话都会生效哦：\n${changes.join("\n")}`, () => {
      const models = this.models();
      if (
        selected.some(
          (m) => !models.some((item) => item.id === m.id && item.revision === m.revision),
        )
      )
        throw new HttpError(409, "MODEL_CHANGED", "模型已变化，请重新发起。");
      this.config.bind(chatAgent.id, next.data);
      return `我改好啦，下一轮就会生效～\n${changes.join("\n")}`;
    });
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
    const result = { status, latest: latest ?? null, queued: false };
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
    if (status.state === "rolled_back" && status.targetVersion === latest.version)
      return { ...result, reason: "该版本安装失败并已回滚，等待更高版本" };
    if (!propose) return { ...result, reason: "有新正式版" };
    if (!hasRole(this.store.settings.roleFor(ctx.actorId), "admin"))
      throw new ToolPolicyError("平台权限已变化");
    return this.propose(
      ctx,
      `有新版本 ${latest.version} 啦！要我更新到最新正式版吗？安装时我会短暂离线。`,
      () => {
        if (!updates.requestCheck())
          throw new HttpError(409, "UPDATE_UNAVAILABLE", "更新器未连接，未提交请求。");
        return "我已经发起更新检查啦，有新版就等手头的事忙完再安装～";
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
    const target: UpdateNoticeGroup = {
      connectorId: source.connectorId,
      platform: source.message.conversation.platform,
      conversationId: source.message.conversation.conversationId,
    };
    const keyOf = (group: UpdateNoticeGroup) =>
      JSON.stringify([group.connectorId, group.platform, group.conversationId]);
    const targetKey = keyOf(target);
    const current =
      this.store.settings.get<UpdateNoticeGroup[]>("update_notice_groups") ??
      this.defaultNoticeGroups;
    const exists = current.some((group) => keyOf(group) === targetKey);
    if (input.action === "status") {
      return {
        ok: true,
        action: "status",
        subscribed: exists,
        group: target,
        totalSubscribedGroups: current.length,
      };
    }
    if (input.action === "subscribe") {
      if (exists) {
        return {
          ok: true,
          action: "subscribe",
          changed: false,
          subscribed: true,
          group: target,
          totalSubscribedGroups: current.length,
        };
      }
      const next = [...current, target];
      this.store.settings.set("update_notice_groups", next);
      this.store.settings.audit("update.notice_groups.updated", {
        count: next.length,
        actorId: ctx.actorId,
        action: "subscribe",
      });
      return {
        ok: true,
        action: "subscribe",
        changed: true,
        subscribed: true,
        group: target,
        totalSubscribedGroups: next.length,
      };
    }
    if (!exists) {
      return {
        ok: true,
        action: "unsubscribe",
        changed: false,
        subscribed: false,
        group: target,
        totalSubscribedGroups: current.length,
      };
    }
    const next = current.filter((group) => keyOf(group) !== targetKey);
    this.store.settings.set("update_notice_groups", next);
    this.store.settings.audit("update.notice_groups.updated", {
      count: next.length,
      actorId: ctx.actorId,
      action: "unsubscribe",
    });
    return {
      ok: true,
      action: "unsubscribe",
      changed: true,
      subscribed: false,
      group: target,
      totalSubscribedGroups: next.length,
    };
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
            ...actorContext(source.message.sender, this.store.settings.roleFor(ctx.actorId)),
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
        async () => ({
          build: this.build ?? null,
          update: (await this.updates?.status()) ?? { state: "unmanaged" },
        }),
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
        async () => ({
          uptimeSeconds: Math.floor(process.uptime()),
          connectors: this.connectors().map(({ connectorId, connected }) => ({
            connectorId,
            connected,
          })),
          update: (await this.updates?.status()) ?? { state: "unmanaged" },
        }),
      ),
      define(
        "agent_get_settings",
        "查看主 Agent 当前模型顺序、温度、思考强度、工作上下文上限和配置 revision。modelNames 与 models 中的 ID 顺序对应。null 表示自动或默认。",
        empty,
        "admin",
        () => {
          const { revision, models, temperature, reasoningEffort, budget } = this.binding();
          const available = this.models();
          const modelNames = models.map((id) => {
            const model = available.find((item) => item.id === id);
            return model ? `${model.name}${model.simulated ? " (Mock)" : ""}` : "不可用";
          });
          const primaryId = models[0];
          const primaryModelContextWindow = primaryId
            ? (this.config.models().find((item) => item.id === primaryId)?.contextWindow ?? null)
            : null;
          return {
            revision,
            models,
            modelNames,
            temperature,
            reasoningEffort,
            maxContextTokens: budget.maxContextTokens ?? null,
            primaryModelContextWindow,
            effectiveContextBudget: resolveContextBudget(
              primaryModelContextWindow,
              budget.maxContextTokens,
            ),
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
        "提议修改全局主 Agent 的模型顺序、思考强度或温度。先查设置获取 revision，仅传要求修改的字段。需发起人确认。",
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
        "查询、订阅或取消当前群聊的平台自动更新通知（更新前预告离线、更新后恢复上线）。仅 admin/owner 在群聊内可用，免确认码。",
        noticeSubscriptionInput,
        "admin_write",
        (input, ctx) => this.updateNoticeSubscription(input, ctx),
      ),
    ];
  }
}
