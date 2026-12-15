import { randomBytes } from "node:crypto";
import { z } from "zod";
import {
  agentBindingSchema,
  type BuildInfo,
  type ConnectorView,
} from "@agent-platform/api-contracts";
import { actorContext } from "@agent-platform/core";
import { chatAgent } from "@agent-platform/domains";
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
const change = z.strictObject({
  revision: agentBindingSchema.shape.revision,
  models: agentBindingSchema.shape.models
    .optional()
    .describe("有序模型 ID，首项主用，其余回退。只在用户要求切换时传入。"),
  temperature: agentBindingSchema.shape.temperature.optional().describe("0–2，null 恢复自动"),
  reasoningEffort: agentBindingSchema.shape.reasoningEffort.describe("null 恢复自动"),
});

interface Proposal {
  code: string;
  runId: string;
  expires: number;
  apply(): string;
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

  private propose(ctx: ToolContext, summary: string, apply: () => string) {
    const now = Date.now();
    for (const [key, item] of this.pending) if (item.expires <= now) this.pending.delete(key);
    const key = JSON.stringify([ctx.conversationId, ctx.actorId]);
    if (this.pending.get(key)?.runId === ctx.runId) return { error: "每轮只允许一份提案" };
    const code = randomBytes(4).toString("hex").toUpperCase();
    this.pending.set(key, { code, runId: ctx.runId, expires: now + 120_000, apply });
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
    if (!hasRole(this.store.settings.role(archived.message), "admin"))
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
      }
      return finish("failed", "这次我没能确认操作结果，先看看现在的状态吧。");
    }
  }

  private configure(input: z.infer<typeof change>, ctx: ToolContext) {
    const current = this.binding();
    if (input.revision !== current.revision) return { error: "配置已变化，请重新读取后再提议" };
    const next = agentBindingSchema.safeParse({ ...current, ...input });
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

  private async checkUpdate(ctx: ToolContext, propose: boolean) {
    const updates = this.updates;
    if (!updates)
      return { state: "unmanaged", build: this.build ?? null, reason: "当前实例未连接自动更新器" };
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

  tools(id: string): ToolCatalogEntry[] {
    if (id !== chatAgent.id) return [];
    return (this.catalog ??= this.createTools());
  }

  private createTools(): ToolCatalogEntry[] {
    const define = <S extends z.ZodType>(
      name: string,
      description: string,
      schema: S,
      access: "public" | "admin" | "proposal",
      handler: (input: z.infer<S>, context: ToolContext) => unknown,
    ): ToolCatalogEntry => {
      const { $schema: _, ...inputSchema } = z.toJSONSchema(schema);
      const write = access === "proposal";
      const contract: ToolCatalogEntry["contract"] = {
        name,
        description,
        requiredRole: access === "public" ? "member" : "admin",
        scope: access === "public" ? "conversation" : "global",
        risk: write ? "write" : "read",
        sideEffects: write,
        idempotent: !write,
        timeoutMs: 22_000,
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
        "仅需重新核实时调用。返回当前发言人身份和最新平台角色 role；groupRole 只是群内身份，不授予平台权限。不能查询他人。",
        empty,
        "public",
        (_, ctx) => {
          const run = this.store.runs.get(ctx.runId);
          const source = run && this.store.archive.messageById(ctx.conversationId, run.messageId);
          if (!source || identityKey(source.message.sender) !== ctx.actorId)
            throw new ToolPolicyError("无法核实本次发言人");
          return actorContext(source.message.sender, this.store.settings.roleFor(ctx.actorId));
        },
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
        "查看主 Agent 当前模型顺序、温度、思考强度和配置 revision。modelNames 与 models 中的 ID 顺序对应。null 表示自动。",
        empty,
        "admin",
        () => {
          const { revision, models, temperature, reasoningEffort } = this.binding();
          const available = this.models();
          const modelNames = models.map((id) => {
            const model = available.find((item) => item.id === id);
            return model ? `${model.name}${model.simulated ? " (Mock)" : ""}` : "不可用";
          });
          return { revision, models, modelNames, temperature, reasoningEffort };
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
    ];
  }
}
