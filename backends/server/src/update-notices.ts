import { AgentRunner, TransportError, type Transport } from "@agent-platform/core";
import { composeChatInstruction } from "@agent-platform/domains";
import { now } from "@agent-platform/protocol";
import type { PlatformStore } from "@agent-platform/store";
import type { ConfigurationService } from "./configuration.js";
import type { NoticeGroup } from "./config.js";
import type { UpdateControl } from "./updates.js";

type Phase = "before" | "returned";

export class UpdateNotices {
  private readonly abort = new AbortController();
  private readonly jobs = new Set<Promise<void>>();
  private readonly resolveGroups: () => NoticeGroup[];
  private announced?: string;
  private activation?: { version: string; expires: number };

  constructor(
    groups: NoticeGroup[] | (() => NoticeGroup[]),
    private readonly store: PlatformStore,
    private readonly config: ConfigurationService,
    private readonly transport: Transport,
    private readonly updates: UpdateControl,
  ) {
    this.resolveGroups = typeof groups === "function" ? groups : () => groups;
  }

  // The supervisor asks again after "busy". Never hold the shutdown IPC waiting for the model or QQ.
  async ready(): Promise<boolean> {
    if (this.jobs.size) return false;
    const { state, targetVersion } = await this.updates.status();
    if (this.jobs.size) return false;
    if (
      state !== "waiting" ||
      !targetVersion ||
      !/^v\d+\.\d+\.\d+$/.test(targetVersion) ||
      this.announced === targetVersion
    )
      return true;
    this.announced = targetVersion;
    this.schedule(targetVersion, "before");
    return false;
  }

  // Only the supervisor's post-commit activation can open a return window.
  activate(version: string) {
    this.activation = { version, expires: Date.now() + 10 * 60_000 };
    this.online();
  }

  online(connectorId?: string) {
    if (!this.activation || this.activation.expires <= Date.now() || this.announced) return;
    this.schedule(this.activation.version, "returned", connectorId);
  }

  private schedule(version: string, phase: Phase, connectorId?: string) {
    if (this.abort.signal.aborted) return;
    const job = this.announce(version, phase, connectorId)
      .catch(() => this.store.settings.audit("update.notice_failed", { version, phase }))
      .finally(() => {
        this.jobs.delete(job);
      });
    this.jobs.add(job);
  }

  async stop() {
    this.abort.abort();
    await Promise.allSettled(this.jobs);
  }

  private async message(version: string, phase: Phase) {
    const agent = this.config.agent();
    const returned = phase === "returned";
    if (!agent.persona?.enabled)
      return returned
        ? `已更新到 ${version}，服务已恢复。`
        : `正在自动更新到 ${version}，服务将短暂离线。`;
    const fallback = returned
      ? `我回来啦～已经更新到 ${version} 了，刚才聊到哪儿了呀？`
      : `我正在自动更新到 ${version} 哦～会短暂离线，等我回来呀！`;
    const prompt = returned
      ? `你已成功更新到 ${version}，现在重新上线。用自己的口吻向等你的群友报个到，表达“我回来啦”的开心，保留版本号。`
      : `给群友发一句自然的临时离线预告：你正在自动更新到 ${version}，将短暂离线。保留“正在自动更新”和版本号，不要说已经完成或承诺时间。`;
    try {
      const router = this.config.router();
      if (!router.options(agent.purpose, agent.id).some(({ provider }) => !provider.simulated))
        return fallback;
      const result = await new AgentRunner(() => router).run(
        {
          ...agent,
          instruction: composeChatInstruction(
            "用自己的口吻直接跟群友说话，保留准确版本号，不编造背景。",
            agent.persona,
          ),
          responseSegment: undefined,
          allowedTools: [],
          reasoningEffort: "none",
          budget: {
            ...agent.budget,
            wallMs: Math.min(6000, agent.budget.wallMs),
            maxOutputTokens: Math.min(192, agent.budget.maxOutputTokens),
          },
        },
        {
          signal: this.abort.signal,
          context: "",
          input: `${prompt}只发一条单行纯文本，80 字内。不要猜测更新内容或编造群聊背景。`,
        },
        () => {},
      );
      const text = result.output.trim();
      const rest = text.replace(version, "");
      if (
        text.length <= 80 &&
        text.includes(version) &&
        !/[\d\r\n@<>]|https?:/.test(rest) &&
        (returned
          ? /回来|上线|归来/.test(text) && !text.includes("正在自动更新")
          : text.includes("正在自动更新") && !/已更新|更新完成|更新成功/.test(text))
      )
        return text;
    } catch {
      // A slow or unavailable provider must not prevent the upgrade.
    }
    return fallback;
  }

  private async announce(version: string, phase: Phase, onlyConnector?: string) {
    const targets = new Map<string, NoticeGroup>();
    for (const group of this.resolveGroups()) {
      const { connectorId, platform, conversationId } = group;
      if (onlyConnector && connectorId !== onlyConnector) continue;
      const base = `update-notice:${JSON.stringify([connectorId, platform, conversationId, version])}`;
      if (
        phase === "returned" &&
        this.store.settings.get<{ state: string }>(`${base}:before`)?.state !== "sent"
      )
        continue;
      const key = `${base}:${phase}`;
      if (!this.store.settings.get(key) && this.transport.ready(connectorId))
        targets.set(key, group);
    }
    if (!targets.size) return;
    const text = await this.message(version, phase);
    if (this.abort.signal.aborted) return;
    await Promise.allSettled(
      [...targets].map(async ([key, { connectorId, platform, conversationId }]) => {
        if (!this.transport.ready(connectorId) || this.store.settings.get(key)) return;
        // This announcement expires at shutdown: do not enqueue a stale "going offline" after restart.
        const id = crypto.randomUUID();
        this.store.settings.set(key, { id, state: "unknown" });
        let state: string;
        try {
          const result = await this.transport.send(connectorId, {
            v: 1,
            kind: "action",
            id,
            ts: now(),
            payload: {
              type: "message.send",
              conversation: { platform, conversationId, kind: "group" },
              segments: [{ type: "text", text }],
            },
          });
          state = "sent";
          this.store.settings.set(key, { id, state, messageId: result.messageId });
        } catch (error) {
          state = error instanceof TransportError ? error.outcome : "unknown";
          this.store.settings.set(key, { id, state });
        }
        this.store.settings.audit("update.notice", {
          connectorId,
          platform,
          conversationId,
          version,
          phase,
          id,
          state,
        });
      }),
    );
  }
}
