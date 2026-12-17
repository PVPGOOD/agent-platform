import type { z } from "zod";
import { hasRole } from "@agent-platform/protocol";
import { ToolPolicyError, ToolReply, type ToolContext } from "@agent-platform/tools";
import { HttpError } from "../errors.js";
import type {
  broadcastHistoryInput,
  broadcastInput,
  ControlRuntime,
  evaluateUpdateInput,
  noticeSubscriptionInput,
} from "./types.js";

export async function checkUpdate(rt: ControlRuntime, ctx: ToolContext, propose: boolean) {
  const updates = rt.updates;
  if (!updates)
    return {
      state: "unmanaged",
      build: rt.build ?? null,
      reason: "尚未连接自动更新通道，暂时无法在线检查新版本",
    };
  const latest = await updates.inspect?.(ctx.signal).catch(() => null);
  const status = await updates.status();
  ctx.signal.throwIfAborted();
  void rt.services?.broadcasts?.syncUpdateProgress();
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
  if (!hasRole(rt.store.settings.roleFor(ctx.actorId), "admin"))
    throw new ToolPolicyError("平台权限已变化");
  return rt.propose(
    ctx,
    `有新版本 ${latest.version} 啦！要我更新到最新正式版吗？安装时我会短暂离线。`,
    () => {
      if (!updates.requestCheck())
        throw new HttpError(409, "UPDATE_UNAVAILABLE", "更新器未连接，未提交请求。");
      rt.services?.broadcasts?.recordOperationResult({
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

export function updateNoticeSubscription(
  rt: ControlRuntime,
  input: z.infer<typeof noticeSubscriptionInput>,
  ctx: ToolContext,
) {
  const run = rt.store.runs.get(ctx.runId);
  const source = run && rt.store.archive.messageById(ctx.conversationId, run.messageId);
  if (!source) throw new ToolPolicyError("无法定位本次会话运行记录");
  if (source.message.conversation.kind === "private") {
    return {
      ok: false,
      subscribed: false,
      reason: "仅支持群聊订阅更新通知，私聊不支持订阅。",
    };
  }
  const group = rt.store.groups.get(ctx.conversationId);
  if (!group) throw new ToolPolicyError("无法定位当前平台群记录");
  if (input.action === "status") {
    return {
      ok: true,
      action: "status",
      subscribed: group.updateNotices,
      group: { id: group.conversationKey, name: group.name },
      totalSubscribedGroups: rt.store.groups.updateNoticeTargets().length,
    };
  }
  const enabled = input.action === "subscribe";
  const result = rt.store.groups.setUpdateNotice(ctx.conversationId, enabled, ctx.actorId);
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

export function proposeBroadcast(
  rt: ControlRuntime,
  input: z.infer<typeof broadcastInput>,
  ctx: ToolContext,
) {
  const broadcasts = rt.services?.broadcasts;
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
  const suffix = groups.length > 6 ? ` 等共 ${groups.length} 个群` : `（共 ${groups.length} 个群）`;
  const modeLabel = input.mode === "direct_send" ? "原文直发" : "由我自然转达";
  return rt.propose(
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

export function broadcastHistory(rt: ControlRuntime, input: z.infer<typeof broadcastHistoryInput>) {
  const broadcasts = rt.services?.broadcasts;
  const subscribed = rt.store.groups.updateNoticeTargets();
  return {
    subscribedGroups: subscribed.map((g) => ({
      conversationKey: g.conversationKey,
      name: g.name,
      platform: g.platform,
    })),
    records: broadcasts ? broadcasts.list({ limit: input.limit, kind: input.kind }) : [],
  };
}

export async function evaluateUpdate(
  rt: ControlRuntime,
  input: z.infer<typeof evaluateUpdateInput>,
  ctx: ToolContext,
) {
  const broadcasts = rt.services?.broadcasts;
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
