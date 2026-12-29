import type { z } from "zod";
import { agentBindingSchema, type UsageMetrics } from "@agent-platform/api-contracts";
import { AUTO_COMPACT_RATIO, formatLocalTime, resolveContextBudget } from "@agent-platform/core";
import { chatAgent, memoryAgent } from "@agent-platform/domains";
import { ToolPolicyError, type ToolContext } from "@agent-platform/tools";
import { HttpError } from "../errors.js";
import { buildUsageSummary } from "../usage-analytics.js";
import type {
  adjustContextInput,
  agentConfigureInput,
  agentSettingsInput,
  compactInput,
  ControlRuntime,
  diagnosticsInput,
  directoryInput,
  manageAdminInput,
  usageSummaryInput,
} from "./types.js";

export function manageAdmin(
  rt: ControlRuntime,
  { userId, action }: z.infer<typeof manageAdminInput>,
  ctx: ToolContext,
) {
  rt.sourceMessage(ctx);
  const target = rt.store.users.resolveInConversation(ctx.conversationId, userId);
  if (!target)
    return { changed: false, reason: "当前会话没有这个已识别的用户，请确认精确用户 ID。" };
  if (target.role === "owner")
    return { changed: false, reason: "此操作不能修改平台所有者的角色。" };
  const role = action === "grant" ? "admin" : "member";
  const roleLabel = role === "admin" ? "管理员" : "成员";
  if (target.role === role)
    return { changed: false, reason: `目标已是平台${roleLabel}，角色未修改。` };
  const label = `${target.displayName}（${target.id}）`;
  return rt.propose(
    ctx,
    `要将 ${label} 设为平台${roleLabel}吗？该平台用户的所有绑定账号都会生效。`,
    () => {
      if (!rt.store.users.hasMemberInConversation(ctx.conversationId, target.id))
        throw new HttpError(409, "REVISION_CONFLICT", "目标已不在可核实的会话归档中");
      const result = rt.store.users.changeAdmin(ctx.actorId, target.id, target.revision, action);
      if (result === "denied") throw new HttpError(403, "OWNER_REQUIRED", "需要平台 owner");
      if (result === "conflict") throw new HttpError(409, "REVISION_CONFLICT", "目标身份已变化");
      rt.services?.broadcasts?.notifyContext(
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

export function agentGetSettings(rt: ControlRuntime, input: z.infer<typeof agentSettingsInput>) {
  const targetId = input.agentId ?? chatAgent.id;
  const allAgents = rt.config.agents();
  const target = allAgents.find((item) => item.id === targetId) ?? allAgents[0]!;
  const { revision, models, temperature, reasoningEffort, budget, guardEnabled } = target.binding;
  const available = rt.models();
  const formatNames = (ids: readonly string[]) =>
    ids.map((id) => {
      const model = available.find((item) => item.id === id);
      return model ? `${model.name}${model.simulated ? " (Mock)" : ""}` : "不可用";
    });
  const modelNames = formatNames(models);
  const primaryId = models[0];
  const primaryModelContextWindow = primaryId
    ? (rt.config.models().find((item) => item.id === primaryId)?.contextWindow ?? null)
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
    wallMs: budget.wallMs,
    maxOutputTokens: budget.maxOutputTokens ?? null,
    ...(target.id === chatAgent.id
      ? {
          maxContextTokens: budget.maxContextTokens ?? null,
          primaryModelContextWindow,
          effectiveContextBudget: resolveContextBudget(
            primaryModelContextWindow,
            budget.maxContextTokens,
          ),
        }
      : {
          primaryModelContextWindow,
        }),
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
              wallMs: item.binding.budget.wallMs,
              maxOutputTokens: item.binding.budget.maxOutputTokens ?? null,
              ...(item.binding.guardEnabled !== undefined
                ? { guardEnabled: item.binding.guardEnabled }
                : {}),
            })),
        }
      : {}),
  };
}

export function configureAgent(
  rt: ControlRuntime,
  input: z.infer<typeof agentConfigureInput>,
  ctx: ToolContext,
) {
  const targetAgentId = input.agentId ?? chatAgent.id;
  const targetView = rt.config.agents().find(({ id }) => id === targetAgentId);
  if (!targetView) return { error: `找不到目标 Agent：${targetAgentId}` };
  const current = targetView.binding;
  if (input.revision !== current.revision) return { error: "配置已变化，请重新读取后再提议" };
  if (targetAgentId !== "system.guard" && input.guardEnabled !== undefined) {
    return { error: "仅 system.guard 支持 guardEnabled 开关" };
  }
  if (targetAgentId !== chatAgent.id && input.maxContextTokens !== undefined) {
    return { error: "仅 chat.main 支持工作上下文上限（maxContextTokens）" };
  }
  const { agentId: _agentId, wallMs, maxOutputTokens, maxContextTokens, ...rest } = input;
  const nextBudget = { ...current.budget };
  if (wallMs !== undefined) nextBudget.wallMs = wallMs;
  if (maxOutputTokens !== undefined) {
    if (maxOutputTokens === null) delete nextBudget.maxOutputTokens;
    else nextBudget.maxOutputTokens = maxOutputTokens;
  }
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
  const available = rt.models();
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
  if (current.budget.wallMs !== next.data.budget.wallMs) {
    changes.push(
      `执行超时：${Math.round(current.budget.wallMs / 1000)}s → ${Math.round(next.data.budget.wallMs / 1000)}s`,
    );
  }
  if (current.budget.maxOutputTokens !== next.data.budget.maxOutputTokens) {
    const prevOut = current.budget.maxOutputTokens ?? "模型默认";
    const nextOut = next.data.budget.maxOutputTokens ?? "模型默认";
    changes.push(`单次输出上限：${prevOut} → ${nextOut}`);
  }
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
  return rt.propose(
    ctx,
    `要我这样改吗${targetLabel}？所有会话都会生效哦：\n${changes.join("\n")}`,
    () => {
      const models = rt.models();
      if (
        selected.some(
          (m) => !models.some((item) => item.id === m.id && item.revision === m.revision),
        )
      )
        throw new HttpError(409, "MODEL_CHANGED", "模型已变化，请重新发起。");
      rt.config.bind(targetAgentId, next.data);
      return `我改好啦${targetLabel}，下一轮就会生效～\n${changes.join("\n")}`;
    },
  );
}

export function adjustContext(
  rt: ControlRuntime,
  input: z.infer<typeof adjustContextInput>,
  ctx: ToolContext,
) {
  const current = rt.binding();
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
    ? (rt.config.models().find((m) => m.id === primaryId)?.contextWindow ?? null)
    : null;
  const prevEffective = resolveContextBudget(nativeWindow, current.budget.maxContextTokens);
  const nextEffective = resolveContextBudget(nativeWindow, next.data.budget.maxContextTokens);
  const prevLabel = current.budget.maxContextTokens?.toLocaleString("en-US") ?? "默认 (256,000)";
  const nextLabel = next.data.budget.maxContextTokens?.toLocaleString("en-US") ?? "默认 (256,000)";
  const capNote =
    nativeWindow != null &&
    next.data.budget.maxContextTokens != null &&
    next.data.budget.maxContextTokens > nativeWindow
      ? `\n注意：当前主模型原生窗口为 ${nativeWindow.toLocaleString("en-US")} tokens，实际生效预算将受限于 ${nextEffective.toLocaleString("en-US")} tokens。`
      : `\n实际生效预算：${prevEffective.toLocaleString("en-US")} → ${nextEffective.toLocaleString("en-US")} tokens`;
  return rt.propose(
    ctx,
    `要调整主 Agent 的工作上下文上限吗？所有会话都会生效哦：\n工作上下文上限：${prevLabel} → ${nextLabel}${capNote}`,
    () => {
      rt.config.bind(chatAgent.id, next.data);
      return `我已经把工作上下文上限调整好啦，下一轮就会生效～\n工作上下文上限：${prevLabel} → ${nextLabel}`;
    },
  );
}

export function contextStatus(rt: ControlRuntime, ctx: ToolContext) {
  const run = rt.store.runs.get(ctx.runId);
  const source = run ? rt.store.archive.messageById(ctx.conversationId, run.messageId) : undefined;
  const main = rt.config.agent();
  const usage = rt.store.executions.conversationUsage(ctx.conversationId, main.id);
  const activePrimaryId = rt.binding().models[0] ?? null;
  const primaryModelId = activePrimaryId ?? usage?.modelId ?? null;
  const liveModels = rt.config.models();
  const modelRecord = primaryModelId
    ? liveModels.find((model) => model.id === primaryModelId)
    : undefined;
  const usageModelRecord = usage?.modelId
    ? liveModels.find((model) => model.id === usage.modelId)
    : undefined;
  const nativeWindow =
    modelRecord?.contextWindow ?? usageModelRecord?.contextWindow ?? usage?.contextWindow ?? null;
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
  const compactedThroughId = rt.store.memory.compactedThrough(ctx.conversationId);
  const compactedThroughMsg = compactedThroughId
    ? rt.store.archive.messageById(ctx.conversationId, compactedThroughId)
    : undefined;
  const stats = rt.store.archive.uncompactedStats(
    ctx.conversationId,
    compactedThroughId,
    source?.id,
  );
  const idleMinutesSincePrevious =
    stats.previousSentAt && stats.newestSentAt
      ? Math.max(
          0,
          Math.round((Date.parse(stats.newestSentAt) - Date.parse(stats.previousSentAt)) / 60_000),
        )
      : null;
  const digests = rt.store.memory.listDigests(ctx.conversationId, 12);
  const availableModelIds = new Set(rt.models().map((model) => model.id));
  const memoryBinding = rt.config.agents().find(({ id }) => id === memoryAgent.id)?.binding;
  const memoryModelBound = Boolean(memoryBinding?.models.some((id) => availableModelIds.has(id)));
  const mainModelBound = rt.binding().models.some((id) => availableModelIds.has(id));
  const taintedTurns = rt.store.research.listTaintedTurns(ctx.conversationId, false);
  const pollutedResearchTurns = taintedTurns.filter((t) => !t.compactedAt).length;
  const compactedResearchTurns = taintedTurns.length - pollutedResearchTurns;
  return {
    revision: rt.binding().revision,
    modelName: rt.modelLabel(primaryModelId),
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
      summaryCount: digests.length,
      summarySlots: digests.slice(0, 6).map((item) => item.topic),
      memoryModelBound,
      canCompact: Boolean(rt.contextControl) && (memoryModelBound || mainModelBound),
      inProgress: rt.contextControl?.isCompacting(ctx.conversationId) ?? false,
    },
  };
}

export async function compactContext(
  rt: ControlRuntime,
  input: z.infer<typeof compactInput>,
  ctx: ToolContext,
) {
  if (!rt.contextControl) {
    return {
      compacted: false,
      reason: "当前实例未启用上下文压缩控制器",
      compactedMessages: 0,
      remainingMessages: 0,
      compactedThroughAt: null,
      summaries: [],
    };
  }
  const run = rt.store.runs.get(ctx.runId);
  if (!run) throw new ToolPolicyError("无法定位本次会话运行记录");
  const beforeCursor = rt.store.memory.compactedThrough(ctx.conversationId);
  const beforeStats = rt.store.archive.uncompactedStats(
    ctx.conversationId,
    beforeCursor,
    run.messageId,
  );
  const { modelId, ...result } = await rt.contextControl.compact(
    ctx.conversationId,
    run.messageId,
    ctx.signal,
    input,
  );
  const afterCursor = rt.store.memory.compactedThrough(ctx.conversationId);
  const afterStats = rt.store.archive.uncompactedStats(
    ctx.conversationId,
    afterCursor,
    run.messageId,
  );
  const savedEstimatedTokens = Math.max(
    0,
    beforeStats.estimatedTokens - afterStats.estimatedTokens,
  );
  const summaryCount = rt.store.memory.listDigests(ctx.conversationId, 50).length;
  const modelName = rt.modelLabel(modelId);
  return {
    ...result,
    beforeEstimatedTokens: beforeStats.estimatedTokens,
    afterEstimatedTokens: afterStats.estimatedTokens,
    savedEstimatedTokens,
    summaryCount,
    ...(modelName ? { modelName } : {}),
  };
}

function formatUsageMetrics(metrics: UsageMetrics) {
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
    costUsd: metrics.costUsd ?? null,
    cacheSavedUsd: metrics.cacheSavedUsd ?? null,
    estimated: metrics.estimated,
  };
}

export function usageSummary(rt: ControlRuntime, input: z.infer<typeof usageSummaryInput>) {
  const summary = buildUsageSummary(
    rt.store,
    chatAgent.id,
    rt.services?.regressionDir,
    input.range,
    {
      providers: rt.config.providers(),
      models: rt.config.models(),
      pricing: rt.services?.pricing,
    },
  );
  return {
    range: summary.range,
    generatedAt: summary.generatedAt,
    overall: formatUsageMetrics(summary.overall),
    production: formatUsageMetrics(summary.production),
    mockConversations: formatUsageMetrics(summary.mockConversations),
    regression: {
      reportCount: summary.regression.reportCount,
      scenarioCount: summary.regression.scenarioCount,
      passedCount: summary.regression.passedCount,
      ...formatUsageMetrics(summary.regression),
    },
    byAgent: summary.byAgent.slice(0, 12).map((item) => ({
      agentId: item.agentId,
      productionTokens: item.productionTokens,
      testTokens: item.testTokens,
      ...formatUsageMetrics(item),
    })),
    byModel: summary.byModel.slice(0, 12).map((item) => ({
      providerName: item.providerName,
      modelName: item.modelName,
      remoteModelId: item.remoteModelId,
      simulated: item.simulated,
      productionTokens: item.productionTokens,
      testTokens: item.testTokens,
      ...formatUsageMetrics(item),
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
            ...formatUsageMetrics(item),
          })),
        }
      : {}),
  };
}

export function diagnostics(
  rt: ControlRuntime,
  input: z.infer<typeof diagnosticsInput>,
  ctx: ToolContext,
) {
  const runs = rt.store.runs
    .list(120)
    .filter((run) => !input.currentConversationOnly || run.conversationKey === ctx.conversationId);
  const failedRuns: Record<string, unknown>[] = [];
  for (const run of runs) {
    const nodes = rt.store.executions.list(run.id);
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

export function directory(rt: ControlRuntime, input: z.infer<typeof directoryInput>) {
  const out: Record<string, unknown> = {};
  if (input.scope === "all" || input.scope === "groups") {
    out.groups = rt.store.groups.list("group").map((g) => ({
      conversationKey: g.conversationKey,
      name: g.name,
      platform: g.platform,
      updateNotices: g.updateNotices,
      memberCount: g.memberCount,
      lastActiveAt: formatLocalTime(g.lastActiveAt),
    }));
  }
  if (input.scope === "all" || input.scope === "users") {
    out.users = rt.store.users.list().map((u) => ({
      id: u.id,
      displayName: u.displayName,
      role: u.role,
      accountCount: u.accounts.length,
      activeMemoryCount: u.activeMemoryCount,
    }));
  }
  return out;
}
