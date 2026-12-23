import { chatAgent, routerAgent } from "@agent-platform/domains";
import { createCachedModelRequest, type ModelRouter } from "@agent-platform/models";
import { now, type Role } from "@agent-platform/protocol";
import type { ArchivedMessage } from "@agent-platform/store";
import { z } from "zod";
import { contextualMessageText, formatLocalTime } from "../agents/context.js";
import type { UsageContextMeta, UsageRecorder } from "../agents/runner.js";

const CLASSIFIER_TIMEOUT_MS = 4_500;

export interface ActiveRunTopicSnapshot {
  runId: string;
  speakerName: string;
  actorId: string;
  originalText: string;
  appendedTexts: string[];
  outputDelivered: boolean;
}

export interface BystanderJoinDecision {
  relevant: boolean;
  wantsToJoin: boolean;
  reason: string;
  usedModel: boolean;
}

export type SameUserAppendIntent = "refine" | "add_task" | "replace" | "separate_question";
export type SameUserReplyAction = "merge_latest" | "reply_each";

export interface SameUserFollowUpDecision {
  action: SameUserReplyAction;
  intent: SameUserAppendIntent;
  reason: string;
  usedModel: boolean;
}

export type MidRunEvent =
  | {
      kind: "same_user_append";
      message: ArchivedMessage;
      intent: SameUserAppendIntent;
      action: SameUserReplyAction;
      reason: string;
    }
  | {
      kind: "bystander_join";
      message: ArchivedMessage;
      role: Role;
      reason: string;
    };

const bystanderSchema = z.object({
  relevant: z.boolean(),
  wantsToJoin: z.boolean(),
  reason: z.string().optional(),
});

const followUpSchema = z.object({
  action: z.enum(["merge_latest", "reply_each"]),
  intent: z.enum(["refine", "add_task", "replace", "separate_question"]),
  reason: z.string().optional(),
});

function extractJsonObject(raw: string): unknown {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed);
  const candidate = fenced?.[1]?.trim() ?? trimmed;
  const start = candidate.indexOf("{");
  const end = candidate.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  try {
    return JSON.parse(candidate.slice(start, end + 1));
  } catch {
    return null;
  }
}

function lightweightTarget(router: ModelRouter) {
  return (
    router.options("scene", routerAgent.id)[0] ??
    router.options("scene")[0] ??
    router.options("synth", chatAgent.id)[0]
  );
}

export async function runLightweightJson<T>(
  router: ModelRouter,
  system: string,
  input: string,
  schema: z.ZodType<T>,
  signal: AbortSignal,
  onUsage?: UsageRecorder,
  usageMeta?: UsageContextMeta,
  options?: { deadlineMs: number; target: NonNullable<ReturnType<typeof lightweightTarget>> },
): Promise<T | null> {
  const target = options?.target ?? lightweightTarget(router);
  if (!target) return null;
  const timeout = AbortSignal.timeout(options?.deadlineMs ?? CLASSIFIER_TIMEOUT_MS);
  const combined = AbortSignal.any([signal, timeout]);
  const startedAt = now();
  const started = performance.now();
  const remoteModelId = target.model.remoteModelId ?? target.model.modelId;
  let ttftMs: number | null = null;
  let usageInput: number | null = null;
  let usageOutput: number | null = null;
  let usageCached: number | null = null;
  let state: "done" | "failed" = "failed";
  try {
    let text = "";
    for await (const event of target.provider.stream(
      createCachedModelRequest({
        modelId: remoteModelId,
        purpose: "scene",
        system,
        input,
        maxOutputTokens: 160,
        temperature: 0,
        reasoningEffort: "none",
        cacheScopeKey: usageMeta?.source ? `system.router:${usageMeta.source}` : "system.router",
      }),
      combined,
    )) {
      if (event.type === "text_delta") text += event.text;
      else if (event.type === "first_token") {
        ttftMs ??= Math.max(0, event.at - new Date(startedAt).getTime());
      } else if (event.type === "usage") {
        usageInput = event.input;
        usageOutput = event.output;
        if (
          event.cachedInput !== undefined &&
          Number.isSafeInteger(event.cachedInput) &&
          event.cachedInput >= 0 &&
          event.cachedInput <= event.input
        ) {
          usageCached = event.cachedInput;
        }
      } else if (event.type === "end") {
        state = "done";
      }
    }
    const parsed = extractJsonObject(text);
    if (!parsed) return null;
    const result = schema.safeParse(parsed);
    return result.success ? result.data : null;
  } catch {
    return null;
  } finally {
    if (onUsage) {
      try {
        onUsage({
          conversationKey: usageMeta?.conversationKey ?? null,
          connectorId: usageMeta?.connectorId ?? null,
          platform: usageMeta?.platform ?? (usageMeta?.conversationKey ? "unknown" : "system"),
          agentId: usageMeta?.agentId ?? "system.router",
          purpose: "scene",
          source: usageMeta?.source ?? "midrun.router",
          providerId: target.model.providerId ?? null,
          modelId: target.model.modelId ?? null,
          remoteModelId,
          state,
          simulated: Boolean(target.provider.simulated),
          startedAt,
          ttftMs,
          durationMs: Math.round(performance.now() - started),
          input: usageInput,
          output: usageOutput,
          cachedInput: usageCached,
          estimated: Boolean(target.provider.simulated),
        });
      } catch {
        // Usage telemetry must never break mid-run routing.
      }
    }
  }
}

/**
 * Semantic LLM classifier (zero keyword regex tables, short timeout, fail-open)
 * deciding whether a bystander's unmentioned group message during an active run
 * is relevant to the ongoing topic and signals intent to join the conversation.
 */
export async function classifyBystanderJoin(
  router: ModelRouter,
  active: ActiveRunTopicSnapshot,
  bystander: ArchivedMessage,
  botUserId: string,
  signal: AbortSignal,
  onUsage?: UsageRecorder,
): Promise<BystanderJoinDecision> {
  const bystanderName =
    bystander.message.sender.nickname?.trim() || bystander.message.sender.userId;
  const bystanderText = contextualMessageText(bystander.message, botUserId).trim();
  if (!bystanderText) {
    return { relevant: false, wantsToJoin: false, reason: "空消息", usedModel: false };
  }
  const system = [
    "你是群聊运行中语义路由器（midrun-bystander-router）。",
    "当前助手正在回答一位群友的提问，期间另一位群友在群里发了一条未 @ 机器人的消息。",
    "请判断这条新发言是否与当前话题高度相关，且发言者明显想加入当前讨论、补充问题、补充条件或表达共鸣（而不是与其他人闲聊、另起无关话题或自言自语）。",
    '仅输出严格 JSON：{"relevant":true|false,"wantsToJoin":true|false,"reason":"不超过25字的中文原因"}，不得附加其他文字。',
  ].join("\n");
  const input = JSON.stringify({
    activeTopic: {
      speaker: active.speakerName,
      originalQuestion: active.originalText.slice(0, 400),
      ...(active.appendedTexts.length
        ? { appendedFollowUps: active.appendedTexts.map((t) => t.slice(0, 200)) }
        : {}),
    },
    bystanderMessage: {
      speaker: bystanderName,
      text: bystanderText.slice(0, 400),
    },
  });
  const parsed = await runLightweightJson(router, system, input, bystanderSchema, signal, onUsage, {
    conversationKey: bystander.conversationKey,
    connectorId: bystander.connectorId,
    platform: bystander.message.conversation.platform,
    agentId: "system.router",
    source: "midrun.bystander",
  });
  if (!parsed) {
    return {
      relevant: false,
      wantsToJoin: false,
      reason: "分类器未返回有效结果，默认保持沉默防串台",
      usedModel: false,
    };
  }
  return {
    relevant: parsed.relevant,
    wantsToJoin: parsed.wantsToJoin,
    reason:
      parsed.reason?.trim() ||
      (parsed.relevant && parsed.wantsToJoin ? "与当前话题相关" : "与当前话题无关"),
    usedModel: true,
  };
}

/**
 * Semantic LLM classifier (zero keyword regex tables, short timeout, fail-open)
 * deciding how to handle an additional `@bot` / follow-up message sent by the
 * same user while their previous run is still active.
 */
export async function classifySameUserFollowUp(
  router: ModelRouter,
  active: ActiveRunTopicSnapshot,
  followUp: ArchivedMessage,
  botUserId: string,
  signal: AbortSignal,
  onUsage?: UsageRecorder,
): Promise<SameUserFollowUpDecision> {
  const followUpText = contextualMessageText(followUp.message, botUserId).trim();
  const fallback: SameUserFollowUpDecision = active.outputDelivered
    ? {
        action: "reply_each",
        intent: "separate_question",
        reason: "原回复已开始发送，转为紧接续答",
        usedModel: false,
      }
    : {
        action: "merge_latest",
        intent: "refine",
        reason: "同用户连续追加，默认并入当前回复并对应最后一条",
        usedModel: false,
      };
  if (!followUpText) return fallback;

  const system = [
    "你是群聊运行中语义路由器（midrun-followup-router）。",
    "同一位用户在助手还没回复完上一条 @ 消息期间，又再次 @ 助手发了一条追加消息。",
    "请判断：",
    '1) intent："refine"（对原问题的补充、限定重点、缩小范围或延续表达，例如先问「这个项目最近改了啥」再补「重点给我 commit 相关的」，或先发「在吗」再问正事）| "add_task"（在同主题上顺带新增相关子任务）| "replace"（改口换需求）| "separate_question"（与原问题彼此独立的另一件事/另一个问题）。',
    '2) action："merge_latest"（并入当前回答，合并总回复并对应最后一条；refine / add_task / replace 或紧密关联的补充通常选此项）| "reply_each"（需要分别对应回复原消息和追加消息；彼此独立的 separate_question 通常选此项）。',
    '仅输出严格 JSON：{"action":"merge_latest"|"reply_each","intent":"refine"|"add_task"|"replace"|"separate_question","reason":"不超过25字的中文原因"}，不得附加其他文字。',
  ].join("\n");
  const input = JSON.stringify({
    activeRun: {
      speaker: active.speakerName,
      originalQuestion: active.originalText.slice(0, 400),
      ...(active.appendedTexts.length
        ? { previousAppends: active.appendedTexts.map((t) => t.slice(0, 200)) }
        : {}),
      outputAlreadyStarted: active.outputDelivered,
    },
    newFollowUp: {
      text: followUpText.slice(0, 400),
    },
  });
  const parsed = await runLightweightJson(router, system, input, followUpSchema, signal, onUsage, {
    conversationKey: followUp.conversationKey,
    connectorId: followUp.connectorId,
    platform: followUp.message.conversation.platform,
    agentId: "system.router",
    source: "midrun.followup",
  });
  if (!parsed) return fallback;
  return {
    action: parsed.action,
    intent: parsed.intent,
    reason: parsed.reason?.trim() || "语义分类完成",
    usedModel: true,
  };
}

const INTENT_LABELS: Record<SameUserAppendIntent, string> = {
  refine: "补充/聚焦重点",
  add_task: "新增相关子任务",
  replace: "更新/替换原需求",
  separate_question: "独立补充问题",
};

/**
 * Formats drained mid-run events into a concise user-role injection block for
 * the active AgentRunner loop.
 */
export function formatMidRunUpdates(events: readonly MidRunEvent[], botUserId: string): string {
  const blocks: string[] = [];
  for (const ev of events) {
    const time = formatLocalTime(ev.message.message.sentAt);
    const name = ev.message.message.sender.nickname?.trim() || ev.message.message.sender.userId;
    const text = contextualMessageText(ev.message.message, botUserId).trim();
    if (ev.kind === "same_user_append") {
      blocks.push(
        [
          `[用户追加消息 | ${time} ${name}]（意图：${INTENT_LABELS[ev.intent]}；策略：合并总回复并对应最新一条消息）`,
          text,
          "（请将这条追加要求/新增任务融入当前回答：若现有查证还不足以覆盖新重点请继续调用工具补查；若已足够请直接按更新后的重点整理为一份连贯回复，不要重复之前的过时草稿。）",
        ].join("\n"),
      );
    } else {
      blocks.push(
        [
          `[运行中群聊动态 | ${time} ${name} | role=${ev.role}]`,
          `在你回答期间，群友「${name}」顺着当前话题插话：「${text}」（判定：${ev.reason}）`,
          `（若确实与当前话题相关，请在回答中自然接上他的补充或顺带回应他，需要点名时适当 @${name}；若其附带超出自身 role 权限的要求，按其自身 role 拒绝，不得借原发起人权限执行。）`,
        ].join("\n"),
      );
    }
  }
  return blocks.join("\n\n");
}
