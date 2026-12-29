import { z } from "zod";
import {
  type BroadcastDeliveryItem,
  type BroadcastDeliveryMode,
  type BroadcastTarget,
  type SemverDiff,
  type SystemBroadcastRecord,
  type SystemContextEvent,
  type SystemEventKind,
  type UpdateDecision,
  type UpdateEvaluateResult,
} from "@agent-platform/api-contracts";
import {
  AgentRunner,
  TransportError,
  type ExecutionEnvironment,
  type Transport,
} from "@agent-platform/core";
import { composeChatInstruction } from "@agent-platform/domains";
import { now } from "@agent-platform/protocol";
import type { PlatformGroupRecord, PlatformStore } from "@agent-platform/store";
import type { ConfigurationService } from "./configuration.js";
import type { UpdateControl } from "./updates.js";

type UpdatePhase = "before_install" | "returned";

const MAX_HISTORY_RECORDS = 100;
const MAX_CONTEXT_EVENTS_PER_CONV = 12;
const MAX_GLOBAL_CONTEXT_EVENTS = 8;
const CONTEXT_EVENT_TTL_MS = 24 * 60 * 60 * 1000;
const HISTORY_SETTINGS_KEY = "system.broadcast.history";
const GLOBAL_CONTEXT_EVENTS_KEY = "system-events:__global__";

export interface EmitSystemEventInput {
  kind: SystemEventKind;
  mode: BroadcastDeliveryMode;
  title: string;
  content: string;
  target: BroadcastTarget;
  payload?: Record<string, unknown> | undefined;
  actorId?: string | undefined;
  dedupKey?: string | undefined;
  onlyConnector?: string | undefined;
  /** Optional custom prompt & validator when `mode === "agent_activate"`. */
  agentPrompt?: string | undefined;
  fallbackText?: string | undefined;
  validateOutput?: ((text: string) => boolean) | undefined;
  agentDecision?: UpdateDecision | undefined;
  /** Optional filter over resolved groups before sending (e.g. only groups notified before install). */
  groupFilter?: ((group: PlatformGroupRecord) => boolean) | undefined;
  /** Optional per-group dedup key builder. */
  groupDedupKey?: ((group: PlatformGroupRecord) => string) | undefined;
  /** Skip writing to conversation contextEvents even if mode is context_notice? No; context_notice always injects. */
  signal?: AbortSignal | undefined;
}

const SEMVER_RE = /^v?(\d+)\.(\d+)\.(\d+)/;

export function classifySemverDiff(
  currentVersion: string | null | undefined,
  targetVersion: string | null | undefined,
): SemverDiff {
  if (!currentVersion || !targetVersion) return "unknown";
  const a = SEMVER_RE.exec(currentVersion.trim());
  const b = SEMVER_RE.exec(targetVersion.trim());
  if (!a || !b) return "unknown";
  const [aMaj, aMin, aPat] = [Number(a[1]), Number(a[2]), Number(a[3])];
  const [bMaj, bMin, bPat] = [Number(b[1]), Number(b[2]), Number(b[3])];
  if (aMaj === bMaj && aMin === bMin && aPat === bPat) return "same";
  if (bMaj !== aMaj) return "major";
  if (bMin !== aMin) return "minor";
  return "patch";
}

function contextEventsKey(conversationKey: string): string {
  return `system-events:${conversationKey}`;
}

/**
 * Unified System Broadcast & System-Layer Event Bus.
 *
 * Consolidates all platform-originated events (group announcements, autonomous
 * update evaluation & lifecycle notices, identity/role changes, MCP toggles)
 * into a single pipeline supporting:
 * - `agent_activate`: wakes the Agent with a trusted system event to compose
 *   persona-aligned group messages (or run autonomous update decision tools).
 * - `context_notice`: silently records trusted system events into target
 *   conversations so the Agent perceives them on its next turn without spamming.
 * - `direct_send`: delivers literal formatted announcements directly to groups.
 */
export class SystemBroadcastService {
  private readonly abort = new AbortController();
  private readonly jobs = new Set<Promise<void>>();
  private announcedUpdateVersion?: string;
  private updateActivation?: { version: string; build?: string; expires: number };

  constructor(
    private readonly store: PlatformStore,
    private readonly config: ConfigurationService,
    private readonly transport: Transport,
    private readonly updates?: UpdateControl,
  ) {}

  /** Returns recent persisted broadcast records (newest first). */
  list(options?: {
    limit?: number | undefined;
    kind?: SystemEventKind | undefined;
  }): SystemBroadcastRecord[] {
    const all = this.store.settings.get<SystemBroadcastRecord[]>(HISTORY_SETTINGS_KEY) ?? [];
    const filtered = options?.kind ? all.filter((item) => item.kind === options.kind) : all;
    const limit = Math.max(1, Math.min(100, options?.limit ?? 30));
    return filtered.slice(0, limit);
  }

  /** Returns active, non-expired silent system events for a conversation (merging global platform events + conversation-scoped events). */
  contextEventsFor(conversationKey: string): SystemContextEvent[] {
    const cutoff = Date.now() - CONTEXT_EVENT_TTL_MS;
    const filterActive = (raw: SystemContextEvent[] | undefined) =>
      (raw ?? []).filter((item) => {
        const ts = Date.parse(item.at);
        return Number.isFinite(ts) && ts >= cutoff;
      });
    const globalEvents = filterActive(
      this.store.settings.get<SystemContextEvent[]>(GLOBAL_CONTEXT_EVENTS_KEY),
    );
    const localEvents = filterActive(
      this.store.settings.get<SystemContextEvent[]>(contextEventsKey(conversationKey)),
    );
    const merged = new Map<string, SystemContextEvent>();
    for (const item of [...globalEvents, ...localEvents]) {
      merged.set(item.id, item);
    }
    return [...merged.values()]
      .sort((a, b) => Date.parse(a.at) - Date.parse(b.at))
      .slice(-MAX_CONTEXT_EVENTS_PER_CONV);
  }

  private appendContextEvent(conversationKey: string, event: SystemContextEvent): void {
    const isGlobal = conversationKey === "__global__";
    const key = isGlobal ? GLOBAL_CONTEXT_EVENTS_KEY : contextEventsKey(conversationKey);
    const cutoff = Date.now() - CONTEXT_EVENT_TTL_MS;
    const raw = this.store.settings.get<SystemContextEvent[]>(key) ?? [];
    const existing = raw.filter((item) => {
      const ts = Date.parse(item.at);
      return Number.isFinite(ts) && ts >= cutoff && item.id !== event.id;
    });
    const cap = isGlobal ? MAX_GLOBAL_CONTEXT_EVENTS : MAX_CONTEXT_EVENTS_PER_CONV;
    const next = [...existing, event].slice(-cap);
    this.store.settings.set(key, next);
  }

  private saveRecord(record: SystemBroadcastRecord): void {
    const existing = this.store.settings.get<SystemBroadcastRecord[]>(HISTORY_SETTINGS_KEY) ?? [];
    const next = [record, ...existing].slice(0, MAX_HISTORY_RECORDS);
    this.store.settings.set(HISTORY_SETTINGS_KEY, next);
  }

  resolveTargets(target: BroadcastTarget, onlyConnector?: string): PlatformGroupRecord[] {
    let groups: PlatformGroupRecord[];
    switch (target.scope) {
      case "subscribed":
        groups = this.store.groups.updateNoticeTargets();
        break;
      case "all_groups":
        groups = this.store.groups.list("group");
        break;
      case "groups": {
        const keys = [...new Set(target.conversationKeys ?? [])];
        groups = keys
          .map((key) => this.store.groups.get(key))
          .filter((group): group is PlatformGroupRecord =>
            Boolean(group && group.kind === "group"),
          );
        break;
      }
      case "user_groups": {
        const uid = target.userId?.trim();
        groups = uid
          ? this.store.groups
              .list("group")
              .filter((group) => group.members.some((member) => member.platformUserId === uid))
          : [];
        break;
      }
    }
    return onlyConnector ? groups.filter((group) => group.connectorId === onlyConnector) : groups;
  }

  private async composeAgentMessage(
    prompt: string,
    fallback: string,
    signal: AbortSignal,
    validateOutput?: (text: string) => boolean,
  ): Promise<string> {
    const agent = this.config.agent();
    if (!agent.persona?.enabled) return fallback;
    try {
      const router = this.config.router();
      if (!router.options(agent.purpose, agent.id).some(({ provider }) => !provider.simulated)) {
        return fallback;
      }
      const result = await new AgentRunner(
        () => router,
        (event) => this.store.usage.record(event),
      ).run(
        {
          ...agent,
          instruction: composeChatInstruction(
            "你正在响应一条受信任的平台系统层广播事件。用自己的自然口吻直接面向群友说话，保留关键事实与准确版本号/内容，不编造背景，不泄露任何内部字段名或工具名。",
            agent.persona,
          ),
          responseSegment: undefined,
          allowedTools: [],
          reasoningEffort: "none",
          budget: {
            ...agent.budget,
            wallMs: Math.min(8_000, agent.budget.wallMs),
            maxOutputTokens: Math.min(384, agent.budget.maxOutputTokens),
          },
        },
        {
          signal,
          context: "",
          input: prompt,
          usageMeta: {
            agentId: "system.broadcast",
            platform: "system",
            source: "system.broadcast",
          },
        },
        () => {},
      );
      const text = result.output.trim();
      if (text && (!validateOutput || validateOutput(text))) {
        return text;
      }
    } catch {
      // Slow or unavailable provider must never block broadcast delivery.
    }
    return fallback;
  }

  /**
   * Emits a unified system event across target groups in the requested delivery mode.
   */
  async emit(input: EmitSystemEventInput): Promise<SystemBroadcastRecord> {
    const signal = input.signal
      ? AbortSignal.any([this.abort.signal, input.signal])
      : this.abort.signal;
    const id = crypto.randomUUID();
    const createdAt = now();
    const resolved = this.resolveTargets(input.target, input.onlyConnector);
    const groups = input.groupFilter ? resolved.filter(input.groupFilter) : resolved;
    const deliveries: BroadcastDeliveryItem[] = [];

    if (input.mode === "context_notice") {
      const contextEvent: SystemContextEvent = {
        id,
        kind: input.kind,
        title: input.title,
        summary: input.content,
        at: createdAt,
        ...(input.payload ? { payload: input.payload } : {}),
      };
      const injectedKeys = new Set<string>();
      for (const group of groups) {
        this.appendContextEvent(group.conversationKey, contextEvent);
        injectedKeys.add(group.conversationKey);
        deliveries.push({
          conversationKey: group.conversationKey,
          connectorId: group.connectorId,
          groupName: group.name,
          state: "injected",
        });
      }
      // Ensure private chats & simulator/mock conversations also receive platform-wide,
      // conversation-targeted, and user-targeted context notices (not just registered groups).
      if (input.target.scope === "all_groups") {
        this.appendContextEvent("__global__", contextEvent);
      } else if (input.target.scope === "groups") {
        for (const key of input.target.conversationKeys ?? []) {
          if (injectedKeys.has(key)) continue;
          this.appendContextEvent(key, contextEvent);
          injectedKeys.add(key);
          deliveries.push({
            conversationKey: key,
            connectorId: "",
            groupName: key,
            state: "injected",
          });
        }
      } else if (input.target.scope === "user_groups" && input.target.userId?.trim()) {
        // Also propagate role/identity updates to private & simulator/mock conversations where
        // this specific user participates (never leaking into unrelated groups via __global__).
        const uid = input.target.userId.trim();
        for (const conv of this.store.groups.list()) {
          if (injectedKeys.has(conv.conversationKey)) continue;
          if (!conv.members.some((member) => member.platformUserId === uid)) continue;
          this.appendContextEvent(conv.conversationKey, contextEvent);
          injectedKeys.add(conv.conversationKey);
          deliveries.push({
            conversationKey: conv.conversationKey,
            connectorId: conv.connectorId,
            groupName: conv.name,
            state: "injected",
          });
        }
      }
      const record: SystemBroadcastRecord = {
        id,
        kind: input.kind,
        mode: input.mode,
        title: input.title,
        summary: input.content,
        payload: input.payload ?? {},
        targetScope: input.target.scope,
        ...(input.actorId ? { actorId: input.actorId } : {}),
        ...(input.dedupKey ? { dedupKey: input.dedupKey } : {}),
        createdAt,
        deliveries,
        ...(input.agentDecision ? { agentDecision: input.agentDecision } : {}),
      };
      this.saveRecord(record);
      this.store.settings.audit("system.broadcast", {
        id,
        kind: input.kind,
        mode: input.mode,
        targetScope: input.target.scope,
        injected: deliveries.length,
        ...(input.actorId ? { actorId: input.actorId } : {}),
      });
      return record;
    }

    // Filter eligible ready/non-deduped groups BEFORE invoking LLM so we never waste tokens.
    const eligible: { group: PlatformGroupRecord; dedupSettingKey?: string }[] = [];
    for (const group of groups) {
      const dedupSettingKey = input.groupDedupKey
        ? input.groupDedupKey(group)
        : input.dedupKey
          ? `system-broadcast-dedup:${JSON.stringify([input.dedupKey, group.conversationKey])}`
          : undefined;
      if (dedupSettingKey && this.store.settings.get(dedupSettingKey)) {
        deliveries.push({
          conversationKey: group.conversationKey,
          connectorId: group.connectorId,
          groupName: group.name,
          state: "skipped",
          reason: "已投递过相同去重键事件",
        });
        continue;
      }
      if (!this.transport.ready(group.connectorId)) {
        deliveries.push({
          conversationKey: group.conversationKey,
          connectorId: group.connectorId,
          groupName: group.name,
          state: "skipped",
          reason: "目标连接器当前离线",
        });
        continue;
      }
      eligible.push({ group, ...(dedupSettingKey ? { dedupSettingKey } : {}) });
    }

    if (eligible.length > 0) {
      const fallback = input.fallbackText ?? input.content;
      const text =
        input.mode === "direct_send"
          ? input.content
          : await this.composeAgentMessage(
              input.agentPrompt ??
                `[系统广播：${input.title}]\n请用你自己的自然口吻向群友转达以下平台公告，保留全部核心事实、时间或版本号，简洁有条理，不要编造未提及的内容：\n${input.content}`,
              fallback,
              signal,
              input.validateOutput,
            );

      if (!signal.aborted) {
        await Promise.allSettled(
          eligible.map(async ({ group, dedupSettingKey }) => {
            if (!this.transport.ready(group.connectorId)) {
              deliveries.push({
                conversationKey: group.conversationKey,
                connectorId: group.connectorId,
                groupName: group.name,
                state: "skipped",
                reason: "发送前连接器已离线",
              });
              return;
            }
            if (dedupSettingKey && this.store.settings.get(dedupSettingKey)) {
              deliveries.push({
                conversationKey: group.conversationKey,
                connectorId: group.connectorId,
                groupName: group.name,
                state: "skipped",
                reason: "并发去重跳过",
              });
              return;
            }
            const actionId = crypto.randomUUID();
            if (dedupSettingKey) {
              this.store.settings.set(dedupSettingKey, { id: actionId, state: "unknown" });
            }
            let state: BroadcastDeliveryItem["state"];
            let messageId: string | undefined;
            try {
              const result = await this.transport.send(group.connectorId, {
                v: 1,
                kind: "action",
                id: actionId,
                ts: now(),
                payload: {
                  type: "message.send",
                  conversation: {
                    platform: group.platform,
                    conversationId: group.externalGroupId,
                    kind: "group",
                  },
                  segments: [{ type: "text", text }],
                },
              });
              state = "sent";
              messageId = result.messageId;
              if (dedupSettingKey) {
                this.store.settings.set(dedupSettingKey, {
                  id: actionId,
                  state,
                  ...(messageId ? { messageId } : {}),
                });
              }
            } catch (error) {
              state =
                error instanceof TransportError &&
                (error.outcome === "not_sent" || error.outcome === "rejected")
                  ? "failed"
                  : "unknown";
              if (dedupSettingKey) {
                this.store.settings.set(dedupSettingKey, { id: actionId, state });
              }
            }
            deliveries.push({
              conversationKey: group.conversationKey,
              connectorId: group.connectorId,
              groupName: group.name,
              state,
              text,
              ...(messageId ? { messageId } : {}),
            });
          }),
        );
      }
    }

    const record: SystemBroadcastRecord = {
      id,
      kind: input.kind,
      mode: input.mode,
      title: input.title,
      summary: input.content,
      payload: input.payload ?? {},
      targetScope: input.target.scope,
      ...(input.actorId ? { actorId: input.actorId } : {}),
      ...(input.dedupKey ? { dedupKey: input.dedupKey } : {}),
      createdAt,
      deliveries,
      ...(input.agentDecision ? { agentDecision: input.agentDecision } : {}),
    };
    this.saveRecord(record);
    this.store.settings.audit("system.broadcast", {
      id,
      kind: input.kind,
      mode: input.mode,
      targetScope: input.target.scope,
      sent: deliveries.filter((d) => d.state === "sent").length,
      failed: deliveries.filter((d) => d.state === "failed" || d.state === "unknown").length,
      skipped: deliveries.filter((d) => d.state === "skipped").length,
      ...(input.actorId ? { actorId: input.actorId } : {}),
    });
    return record;
  }

  /**
   * Queues an async broadcast tracked by the service lifecycle (awaited by `idle()` and `stop()`).
   */
  dispatchAsync(input: EmitSystemEventInput): void {
    if (this.abort.signal.aborted) return;
    const job = this.emit(input)
      .then(() => {})
      .catch(() =>
        this.store.settings.audit("system.broadcast_failed", {
          kind: input.kind,
          title: input.title,
        }),
      )
      .finally(() => {
        this.jobs.delete(job);
      });
    this.jobs.add(job);
  }

  async idle(): Promise<void> {
    while (this.jobs.size) {
      await Promise.allSettled([...this.jobs]);
    }
  }

  private lastObservedUpdateState?: string;

  /**
   * Records a structured operation progress & final result event (e.g. MCP switch/check,
   * agent MCP assignment, or update lifecycle transition) into target conversations so the
   * Agent perceives exact step-by-step progress and final outcome on subsequent turns.
   */
  recordOperationResult(input: {
    kind: "mcp.changed" | "platform.update";
    title: string;
    summary: string;
    target: BroadcastTarget;
    steps: readonly {
      stage: string;
      status: "running" | "done" | "failed" | "skipped";
      detail: string;
      at?: string;
    }[];
    outcome: "ok" | "failed" | "skipped";
    result?: Record<string, unknown> | undefined;
    actorId?: string | undefined;
  }): void {
    const stampedSteps = input.steps.map((step) => ({
      ...step,
      at: step.at ?? now(),
    }));
    this.notifyContext(
      input.kind,
      input.title,
      input.summary,
      input.target,
      {
        outcome: input.outcome,
        steps: stampedSteps,
        ...(input.result ? { result: input.result } : {}),
      },
      input.actorId,
    );
  }

  /**
   * Observes updater state transitions (downloading -> waiting -> installing -> updated/rolled_back)
   * and feeds progress back into subscribed groups' `systemEvents` for Agent awareness.
   */
  async syncUpdateProgress(): Promise<void> {
    if (!this.updates) return;
    const status = await this.updates.status().catch(() => null);
    if (!status) return;
    const fingerprint = `${status.state}:${status.version ?? ""}:${status.targetVersion ?? ""}:${status.targetBuild ?? ""}`;
    if (this.lastObservedUpdateState === fingerprint) return;
    const prev = this.lastObservedUpdateState;
    this.lastObservedUpdateState = fingerprint;
    if (!prev && (status.state === "ready" || status.state === "current")) return;
    const labelMap: Record<string, string> = {
      checking: "正在检查新版本",
      downloading: "正在下载更新包",
      waiting: "更新包已就绪，等待空闲安装",
      installing: "正在安装更新",
      updated: "已完成版本更新",
      rolled_back: "更新安装失败并已自动回滚",
      rollback_failed: "无法回滚，已恢复原构建",
      reverted: "已回滚到上一构建",
      cancelled: "已取消本次更新",
      paused: "已暂停更新",
      retrying: "更新检查异常，等待重试",
      current: "当前已是最新版本",
    };
    const stageLabel = labelMap[status.state] ?? status.state;
    const outcome = ["rolled_back", "rollback_failed", "retrying"].includes(status.state)
      ? "failed"
      : "ok";
    this.recordOperationResult({
      kind: "platform.update",
      title: `平台更新进度：${stageLabel}`,
      summary: `当前版本 ${status.version ?? "未知"}，目标版本 ${status.targetVersion ?? "无"}，状态：${stageLabel}。`,
      target: { scope: "subscribed" },
      outcome,
      steps: [
        {
          stage: status.state,
          status:
            outcome === "failed"
              ? "failed"
              : ["updated", "reverted", "cancelled", "paused", "current"].includes(status.state)
                ? "done"
                : "running",
          detail: stageLabel,
        },
      ],
      result: {
        state: status.state,
        version: status.version,
        targetVersion: status.targetVersion,
        checkedAt: status.checkedAt,
      },
    });
  }

  /**
   * Convenience helper for silent platform state-change events (identity/role changes, MCP toggles)
   * that never throws into callers and keeps Agent context fresh on the next turn.
   */
  notifyContext(
    kind: Exclude<SystemEventKind, "platform.announcement">,
    title: string,
    summary: string,
    target: BroadcastTarget,
    payload?: Record<string, unknown>,
    actorId?: string,
  ): void {
    this.dispatchAsync({
      kind,
      mode: "context_notice",
      title,
      content: summary,
      target,
      ...(payload ? { payload } : {}),
      ...(actorId ? { actorId } : {}),
    });
  }

  /**
   * Autonomous Agent update evaluation: inspects latest release vs current version,
   * computes semver jump (`major` / `minor` / `patch`), and activates the Agent with
   * dedicated system decision tools so the Agent itself decides whether to trigger
   * the update and whether to broadcast to subscribed groups:
   * - `major`: mandatory update + broadcast guardrail.
   * - `minor`: Agent decides whether to update and whether to notify groups.
   * - `patch`: Agent may ignore/skip update or stay silent without disturbing groups.
   */
  async evaluateUpdate(options?: {
    autoApply?: boolean | undefined;
    allowBroadcast?: boolean | undefined;
    actorId?: string | undefined;
    signal?: AbortSignal | undefined;
  }): Promise<UpdateEvaluateResult> {
    const signal = options?.signal
      ? AbortSignal.any([this.abort.signal, options.signal])
      : this.abort.signal;
    const autoApply = options?.autoApply ?? true;
    const allowBroadcast = options?.allowBroadcast ?? true;

    if (!this.updates) {
      return {
        decision: {
          currentVersion: null,
          targetVersion: null,
          semverDiff: "unknown",
          shouldUpdate: false,
          shouldBroadcast: false,
          triggeredUpdate: false,
          usedModel: false,
          reason: "当前实例未连接自动更新器，无法检查或执行更新",
        },
        broadcast: null,
      };
    }

    const status = await this.updates.status();
    const evalSteps: {
      stage: string;
      status: "running" | "done" | "failed" | "skipped";
      detail: string;
      at: string;
    }[] = [
      {
        stage: "check_status",
        status: "done",
        detail: `当前版本 ${status.version ?? "未知"}，更新器状态 ${status.state}`,
        at: now(),
      },
    ];
    const inspected = await this.updates.inspect?.(signal).catch(() => null);
    signal.throwIfAborted();
    evalSteps.push({
      stage: "inspect_release",
      status: inspected ? "done" : "skipped",
      detail: inspected
        ? `远端最新正式版 ${inspected.version}（newer=${inspected.newer}）`
        : "未获取到远端最新正式版信息",
      at: now(),
    });

    const currentVersion = status.version ?? null;
    const targetVersion = inspected?.newer
      ? inspected.version
      : status.state === "waiting" && status.targetVersion
        ? status.targetVersion
        : null;
    const difference = classifySemverDiff(currentVersion, targetVersion);
    const semverDiff = inspected?.newer && difference === "same" ? "patch" : difference;

    if (
      status.paused ||
      status.operation === "rollback" ||
      ["downloading", "installing"].includes(status.state)
    ) {
      return {
        decision: {
          currentVersion,
          targetVersion: status.targetVersion ?? targetVersion,
          semverDiff,
          shouldUpdate: false,
          shouldBroadcast: false,
          triggeredUpdate: false,
          usedModel: false,
          reason: status.paused ? "自动更新已暂停" : "更新或回滚正在进行，无需重复触发",
        },
        broadcast: null,
      };
    }
    if (!targetVersion || semverDiff === "same") {
      return {
        decision: {
          currentVersion,
          targetVersion: inspected?.version ?? status.targetVersion ?? null,
          semverDiff: targetVersion ? semverDiff : "same",
          shouldUpdate: false,
          shouldBroadcast: false,
          triggeredUpdate: false,
          usedModel: false,
          reason: inspected
            ? `当前已是最新版本 ${currentVersion ?? inspected.version}`
            : "暂未检测到可更新的新正式版本",
        },
        broadcast: null,
      };
    }
    if (
      inspected?.blocked ||
      (inspected?.blocked === undefined &&
        status.state === "rolled_back" &&
        status.targetVersion === targetVersion)
    ) {
      return {
        decision: {
          currentVersion,
          targetVersion,
          semverDiff,
          shouldUpdate: false,
          shouldBroadcast: false,
          triggeredUpdate: false,
          usedModel: false,
          reason:
            inspected?.blocked && inspected.blocked !== "failed"
              ? "该构建已取消或回退，跳过自动更新"
              : `版本 ${targetVersion} 的制品曾安装失败并已回滚，跳过该制品`,
        },
        broadcast: null,
      };
    }

    const subscribedCount = this.store.groups.updateNoticeTargets().length;
    const agent = this.config.agent();
    const router = this.config.router();
    const hasRealModel = router
      .options(agent.purpose, agent.id)
      .some(({ provider }) => !provider.simulated);

    let shouldUpdate = semverDiff === "major" || semverDiff === "minor";
    let shouldBroadcast = allowBroadcast && (semverDiff === "major" || semverDiff === "minor");
    let reason =
      semverDiff === "major"
        ? `检测到跨大版本升级（${currentVersion} → ${targetVersion}），按策略执行更新并广播通知`
        : semverDiff === "minor"
          ? `检测到次版本更新（${currentVersion} → ${targetVersion}），执行更新并通知订阅群`
          : `检测到补丁小版本（${currentVersion} → ${targetVersion}），默认静默忽视免打扰`;
    let broadcastMessage: string | undefined;
    let triggeredUpdate = false;
    let usedModel = false;

    const triggerUpdateSchema = z.strictObject({
      reason: z.string().trim().min(1).max(200),
      broadcast: z.boolean().default(true),
      broadcastText: z.string().trim().max(240).optional(),
    });
    const skipUpdateSchema = z.strictObject({
      reason: z.string().trim().min(1).max(200),
    });

    if (hasRealModel) {
      let decided = false;
      const execEnv: ExecutionEnvironment = {
        runId: `sys-update-${crypto.randomUUID()}`,
        parentId: null,
        depth: 0,
        ledger: {
          modelCalls: 0,
          toolCalls: 0,
          outputTokens: 0,
          maxModelCalls: 4,
          maxToolCalls: 4,
          maxOutputTokens: 2_048,
        },
        save: () => {},
        tools: [
          {
            name: "sys_trigger_update",
            description:
              "决定执行本次版本更新（并可选向订阅群广播预告）。跨大版本必须调用此工具；次版本或重要修复可自主决定调用。",
            inputSchema: z.toJSONSchema(triggerUpdateSchema),
          },
          {
            name: "sys_skip_update",
            description:
              "决定暂缓或忽视本次小版本/补丁更新，且不向群里广播打扰（仅适用于 patch 或非必要 minor，跨大版本不可跳过）。",
            inputSchema: z.toJSONSchema(skipUpdateSchema),
          },
        ],
        invoke: async (call) => {
          if (call.name === "sys_trigger_update") {
            const parsed = triggerUpdateSchema.parse(call.args);
            decided = true;
            shouldUpdate = true;
            shouldBroadcast = allowBroadcast && parsed.broadcast;
            reason = parsed.reason;
            if (parsed.broadcastText?.trim()) broadcastMessage = parsed.broadcastText.trim();
            return { accepted: true, action: "trigger_update", broadcast: shouldBroadcast };
          }
          if (call.name === "sys_skip_update") {
            const parsed = skipUpdateSchema.parse(call.args);
            if (semverDiff === "major") {
              return {
                accepted: false,
                error: "跨大版本更新不可跳过，请改用 sys_trigger_update 执行更新",
              };
            }
            decided = true;
            shouldUpdate = false;
            shouldBroadcast = false;
            reason = parsed.reason;
            return { accepted: true, action: "skip_update" };
          }
          return { error: "未知系统工具" };
        },
      };

      try {
        await new AgentRunner(
          () => router,
          (event) => this.store.usage.record(event),
        ).run(
          {
            ...agent,
            instruction: [
              "你是平台自主运维决策 Agent，正在处理一条受信任的平台版本更新评估事件。",
              "决策规则：",
              "1) 跨大版本（semverDiff=major）：必须调用 sys_trigger_update 执行更新，且通常需要向订阅群广播提醒（broadcast=true）。",
              "2) 次版本（semverDiff=minor）：综合评估是否立即更新，以及是否值得向订阅群发一条简短自然的预告。",
              "3) 补丁小版本（semverDiff=patch）：若无紧急需要，可以直接调用 sys_skip_update 忽视本次小版本，避免频繁离线打扰群友；或选择 broadcast=false 静默更新。",
              "请直接调用 sys_trigger_update 或 sys_skip_update 中的一个工具做出决策，并在需要广播时写出 80 字以内自然单行中文文案（包含准确版本号，符合当前人设口吻）。",
            ].join("\n"),
            responseSegment: undefined,
            allowedTools: ["sys_trigger_update", "sys_skip_update"],
            maxToolRounds: 2,
            maxToolCalls: 2,
            reasoningEffort: "none",
            budget: {
              ...agent.budget,
              wallMs: Math.min(10_000, agent.budget.wallMs),
              maxOutputTokens: Math.min(512, agent.budget.maxOutputTokens),
            },
          },
          {
            signal,
            context: "",
            usageMeta: {
              agentId: "system.broadcast",
              platform: "system",
              source: "system.broadcast",
            },
            input: JSON.stringify({
              event: "platform.update.evaluate",
              currentVersion,
              targetVersion,
              semverDiff,
              updateState: status.state,
              subscribedGroupCount: subscribedCount,
              allowBroadcast,
              autoApply,
            }),
            execution: execEnv,
          },
          () => {},
        );
        usedModel = decided;
      } catch {
        // Fall back to deterministic semver guardrail.
      }
    }

    // Hard guardrail: major version upgrades can never be skipped.
    if (semverDiff === "major") {
      shouldUpdate = true;
      if (allowBroadcast) shouldBroadcast = true;
    }

    if (shouldUpdate && autoApply && status.state !== "waiting") {
      triggeredUpdate = this.updates.control
        ? await this.updates.control("check")
        : this.updates.requestCheck();
      evalSteps.push({
        stage: "trigger_update",
        status: triggeredUpdate ? "done" : "failed",
        detail: triggeredUpdate
          ? `已向更新器提交升级到 ${targetVersion} 的检查/下载请求`
          : "更新器未连接，未能提交更新请求",
        at: now(),
      });
    } else {
      evalSteps.push({
        stage: "decision",
        status: shouldUpdate ? "done" : "skipped",
        detail: reason,
        at: now(),
      });
    }

    const decision: UpdateDecision = {
      currentVersion,
      targetVersion,
      semverDiff,
      shouldUpdate,
      shouldBroadcast,
      triggeredUpdate,
      usedModel,
      reason,
    };

    let broadcast: SystemBroadcastRecord | null = null;
    if (shouldBroadcast && subscribedCount > 0) {
      const fallback = `我正在自动更新到 ${targetVersion} 哦～会短暂离线，等我回来呀！`;
      const content =
        broadcastMessage && broadcastMessage.includes(targetVersion) ? broadcastMessage : fallback;
      broadcast = await this.emit({
        kind: "platform.update",
        mode: broadcastMessage ? "direct_send" : "agent_activate",
        title: `平台更新通知（${targetVersion}）`,
        content,
        target: { scope: "subscribed" },
        payload: {
          phase: "available",
          currentVersion,
          targetVersion,
          semverDiff,
          steps: evalSteps,
          decision,
        },
        ...(options?.actorId ? { actorId: options.actorId } : {}),
        dedupKey: `update:available:${targetVersion}`,
        fallbackText: fallback,
        agentDecision: decision,
        signal,
      });
      this.recordOperationResult({
        kind: "platform.update",
        title: `版本更新评估完成（${currentVersion ?? "?"} → ${targetVersion}）`,
        summary: `${reason}；触发更新=${triggeredUpdate}，广播群数=${broadcast.deliveries.filter((d) => d.state === "sent").length}。`,
        target: { scope: "subscribed" },
        outcome: triggeredUpdate || !autoApply ? "ok" : "failed",
        steps: evalSteps,
        result: { decision, broadcastId: broadcast.id },
        ...(options?.actorId ? { actorId: options.actorId } : {}),
      });
    } else {
      await this.emit({
        kind: "platform.update",
        mode: "context_notice",
        title: shouldUpdate
          ? `静默更新决策（${targetVersion}）`
          : `跳过更新决策（${targetVersion}）`,
        content: reason,
        target: { scope: "subscribed" },
        payload: {
          phase: "evaluated",
          currentVersion,
          targetVersion,
          semverDiff,
          steps: evalSteps,
          decision,
        },
        ...(options?.actorId ? { actorId: options.actorId } : {}),
        agentDecision: decision,
        signal,
      });
      this.store.settings.audit("system.update.evaluated", decision);
    }

    return { decision, broadcast };
  }

  // ── Supervisor update lifecycle hooks ──

  async readyForUpdate(): Promise<boolean> {
    if (!this.updates) return true;
    if (this.jobs.size) return false;
    const status = await this.updates.status();
    if (this.jobs.size) return false;
    const { state, targetVersion, version: currentVersion, targetBuild } = status;
    if (
      state !== "waiting" ||
      status.operation === "rollback" ||
      !targetVersion ||
      !/^v\d+\.\d+\.\d+$/.test(targetVersion) ||
      this.announcedUpdateVersion === (targetBuild ?? targetVersion)
    ) {
      return true;
    }
    this.announcedUpdateVersion = targetBuild ?? targetVersion;
    this.scheduleUpdateNotice(
      currentVersion ?? null,
      targetVersion,
      "before_install",
      undefined,
      targetBuild ?? undefined,
    );
    return false;
  }

  activate(version: string, build?: string): void {
    this.updateActivation = {
      version,
      ...(build ? { build } : {}),
      expires: Date.now() + 10 * 60_000,
    };
    this.online();
  }

  online(connectorId?: string): void {
    if (
      !this.updateActivation ||
      this.updateActivation.expires <= Date.now() ||
      this.announcedUpdateVersion
    ) {
      return;
    }
    this.scheduleUpdateNotice(
      null,
      this.updateActivation.version,
      "returned",
      connectorId,
      this.updateActivation.build,
    );
  }

  private scheduleUpdateNotice(
    currentVersion: string | null,
    targetVersion: string,
    phase: UpdatePhase,
    connectorId?: string,
    build?: string,
  ): void {
    if (this.abort.signal.aborted) return;
    const job = this.dispatchUpdateLifecycleNotice(
      currentVersion,
      targetVersion,
      phase,
      connectorId,
      build,
    )
      .catch(() =>
        this.store.settings.audit("system.broadcast_failed", {
          kind: "platform.update",
          version: targetVersion,
          phase,
        }),
      )
      .finally(() => {
        this.jobs.delete(job);
      });
    this.jobs.add(job);
  }

  private updateDedupKey(group: PlatformGroupRecord, version: string, phase: UpdatePhase): string {
    const noticePhase = phase === "before_install" ? "before" : "returned";
    return `update-notice:${JSON.stringify([group.connectorId, group.platform, group.externalGroupId, version])}:${noticePhase}`;
  }

  private async dispatchUpdateLifecycleNotice(
    currentVersion: string | null,
    version: string,
    phase: UpdatePhase,
    onlyConnector?: string,
    build?: string,
  ): Promise<void> {
    const returned = phase === "returned";
    const semverDiff = classifySemverDiff(currentVersion, version);
    const agent = this.config.agent();
    const fallback = !agent.persona?.enabled
      ? returned
        ? `已更新到 ${version}，服务已恢复。`
        : `正在自动更新到 ${version}，服务将短暂离线。`
      : returned
        ? `我回来啦～已经更新到 ${version} 了，刚才聊到哪儿了呀？`
        : `我正在自动更新到 ${version} 哦～会短暂离线，等我回来呀！`;
    const prompt = returned
      ? `你已成功更新到 ${version}，现在重新上线。用自己的口吻向等你的群友报个到，表达“我回来啦”的开心，保留版本号。只发一条单行纯文本，80 字内。不要猜测更新内容或编造群聊背景。`
      : `给群友发一句自然的临时离线预告：你正在自动更新到 ${version}（版本级别：${semverDiff}），将短暂离线。保留“正在自动更新”和版本号，不要说已经完成或承诺时间。只发一条单行纯文本，80 字内。不要猜测更新内容或编造群聊背景。`;

    await this.emit({
      kind: "platform.update",
      mode: "agent_activate",
      title: returned ? `更新完成上线（${version}）` : `即将自动更新（${version}）`,
      content: fallback,
      target: { scope: "subscribed" },
      onlyConnector,
      payload: { phase, currentVersion, targetVersion: version, semverDiff },
      agentPrompt: prompt,
      fallbackText: fallback,
      validateOutput: (text) => {
        const rest = text.replace(version, "");
        return (
          text.length <= 80 &&
          text.includes(version) &&
          !/[\d\r\n@<>]|https?:/.test(rest) &&
          (returned
            ? /回来|上线|归来/.test(text) && !text.includes("正在自动更新")
            : text.includes("正在自动更新") && !/已更新|更新完成|更新成功/.test(text))
        );
      },
      groupFilter: returned
        ? (group) =>
            this.store.settings.get<{ state: string }>(
              this.updateDedupKey(group, build ?? version, "before_install"),
            )?.state === "sent"
        : undefined,
      groupDedupKey: (group) => this.updateDedupKey(group, build ?? version, phase),
    });
  }

  async stop(): Promise<void> {
    this.abort.abort();
    await Promise.allSettled(this.jobs);
  }
}
