import { randomBytes } from "node:crypto";
import { hasRole } from "@agent-platform/protocol";
import type { ArchivedMessage, PlatformStore, RunRecord } from "@agent-platform/store";
import { ToolReply, type ToolContext } from "@agent-platform/tools";
import { HttpError } from "../errors.js";
import type { Proposal } from "./types.js";

/**
 * Manages actor-bound, conversation-scoped confirmation proposals.
 * Only literal text from a fresh connector event can consume a proposal; no model tool can confirm it.
 */
export class ProposalManager {
  private readonly pending = new Map<string, Proposal>();

  constructor(private readonly store: PlatformStore) {}

  propose(
    ctx: ToolContext,
    summary: string,
    apply: () => string,
    requiredRole: Proposal["requiredRole"] = "admin",
  ): ToolReply | { error: string } {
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
}
