import { setTimeout } from "node:timers/promises";
import { messageOutputFormat } from "@agent-platform/core";
import { conversationKey, type ConversationRef, type Segment } from "@agent-platform/protocol";
import type { ArchivedMessage, DeliveryRecord, RunRecord } from "@agent-platform/store";
import { createMockConnector } from "../../backends/mock-connector/src/app.js";
import type { createApplication } from "../../backends/server/src/app.js";
import { waitFor } from "../helpers.js";
import type { ScriptTurn } from "./scenario.js";

export type RegressionTransport = "qq" | "mock";

export interface DeliveryObservation {
  id: string;
  state: string;
  messageId: string | null;
  echoAt: string | null;
}

export interface PlayedTurnOutcome {
  input: ArchivedMessage;
  expected: "reply" | "silence";
  run: RunRecord | undefined;
  deliveries: DeliveryRecord[];
  deliveryRows: DeliveryObservation[];
  deliveryMs: number | null;
  firstVisibleWaitMs: number | null;
  finalAnswerWaitMs: number | null;
  maxSilenceGapMs: number | null;
  visibleReplyCount: number;
  echoIds: string[];
  midRunMessageIds: string[];
  outputFormat: ReturnType<typeof messageOutputFormat>;
  lastEcho: string | undefined;
  failures: string[];
}

/**
 * Production-aligned regression connector.
 * Speaks the exact standard WebSocket connector protocol (`event` / `action` / `ack`)
 * against a real `createApplication()` instance while capturing turn lifecycle,
 * concurrent mid-run chatter, delivery echoes, and detached async subagent completions.
 */
export class RegressionConnector {
  private readonly serverApp: ReturnType<typeof createMockConnector>;
  private boundAddress: string | null = null;
  readonly connectorId: string;

  constructor(
    databasePath: string,
    token: string,
    readonly transport: RegressionTransport = "qq",
  ) {
    this.connectorId = transport === "qq" ? "group-regression" : "mock-regression";
    this.serverApp = createMockConnector({
      databasePath,
      token,
      fixture:
        transport === "qq"
          ? {
              connectorId: this.connectorId,
              maxTextLength: 4500,
              segments: ["text", "mention", "quote", "media"],
            }
          : {
              connectorId: this.connectorId,
              maxTextLength: 8000,
              segments: ["text", "mention", "quote", "media"],
            },
    });
  }

  async listen(): Promise<string> {
    this.boundAddress = await this.serverApp.listen({ host: "127.0.0.1", port: 0 });
    return this.wsUrl;
  }

  get wsUrl(): string {
    if (!this.boundAddress) throw new Error("回归连接器尚未启动监听");
    return `${this.boundAddress.replace(/^http:/, "ws:")}/ws`;
  }

  async close(): Promise<void> {
    await this.serverApp.close();
  }

  openConversation(kind: ConversationRef["kind"], label: string): ConversationRef {
    return {
      platform: this.transport,
      kind,
      conversationId:
        this.transport === "qq"
          ? String(crypto.getRandomValues(new Uint32Array(1))[0])
          : crypto.randomUUID(),
      name: this.transport === "qq" && kind === "group" ? `测试群 · ${label}` : label,
      ...(this.transport === "qq" && kind === "group" ? { memberCount: 12 } : {}),
    };
  }

  sendMessage(
    conversation: ConversationRef,
    turn: Pick<
      ScriptTurn,
      "userId" | "nickname" | "text" | "mentionBot" | "mentionUserId" | "platformRole"
    >,
    options?: { quoteMessageId?: string | undefined; sentAt?: string | undefined },
  ): string {
    const { platform } = conversation;
    const segments: Segment[] = [];
    if (options?.quoteMessageId)
      segments.push({ type: "quote", messageId: options.quoteMessageId });
    if (turn.mentionBot) segments.push({ type: "mention", user: { platform, userId: "bot" } });
    if (turn.mentionUserId)
      segments.push({ type: "mention", user: { platform, userId: turn.mentionUserId } });
    segments.push({ type: "text", text: turn.text });
    const messageId = crypto.randomUUID();
    this.serverApp.publishMessage({
      messageId,
      conversation,
      sender: {
        platform,
        userId: turn.userId,
        nickname: turn.nickname,
        ...(turn.platformRole || (platform === "qq" && conversation.kind === "group")
          ? { platformRole: turn.platformRole ?? "member" }
          : {}),
      },
      segments,
      sentAt: options?.sentAt ?? new Date().toISOString(),
    });
    return messageId;
  }

  async playTurn(
    application: Awaited<ReturnType<typeof createApplication>>,
    conversation: ConversationRef,
    turn: ScriptTurn,
    options: {
      label: string;
      scenarioStartedAt: number;
      needsMemory: boolean;
      quoteMessageId?: string | undefined;
    },
  ): Promise<PlayedTurnOutcome> {
    const { store, platform } = application;
    const activeConnectorId = application.connector.status().connectorId ?? this.connectorId;
    const convKey = conversationKey(activeConnectorId, conversation);
    const failures: string[] = [];

    const waitArchived = async (messageId: string): Promise<ArchivedMessage> => {
      let message: ArchivedMessage | undefined;
      await waitFor(() => {
        message = store.archive.messageByExternalId(activeConnectorId, convKey, messageId);
        return message !== undefined;
      }, 30_000);
      return message!;
    };

    if (turn.pauseBeforeMs) await setTimeout(turn.pauseBeforeMs);
    const startedWallMs = Date.now();
    const started = performance.now();
    const sentAt =
      turn.sentAtOffsetMs === undefined
        ? undefined
        : new Date(options.scenarioStartedAt + turn.sentAtOffsetMs).toISOString();
    const messageId = this.sendMessage(conversation, turn, {
      quoteMessageId: options.quoteMessageId,
      sentAt,
    });
    const input = await waitArchived(messageId);
    const expected: "reply" | "silence" =
      conversation.kind === "private" ||
      turn.mentionBot ||
      turn.quotePreviousReply ||
      turn.selection
        ? "reply"
        : "silence";

    let run: RunRecord | undefined;
    const readRun = () => (run = store.runs.forMessage(input.id));
    const terminal = () => {
      const state = readRun()?.state;
      return state === "done" || state === "failed";
    };

    const midRunMessageIds: string[] = [];
    if (turn.midRunMessages?.length) {
      await waitFor(() => {
        const current = readRun();
        return (
          !!current &&
          (current.state === "done" ||
            current.state === "failed" ||
            store.executions.list(current.id).some(({ kind }) => kind === "llm"))
        );
      }, 30_000);
      if (terminal()) failures.push(`${options.label}在并发消息到达前已结束`);
      const published = await Promise.all(
        turn.midRunMessages.map(async (mid) => {
          if (mid.delayMs > 0) await setTimeout(mid.delayMs);
          const id = this.sendMessage(conversation, mid);
          await waitArchived(id);
          return id;
        }),
      );
      midRunMessageIds.push(...published);
    }

    if (expected === "reply") await waitFor(terminal, 240_000);
    else await platform.idle({ flushMemory: false });

    readRun();
    let deliveryMs: number | null = null;
    const readDeliveries = () => (run ? store.deliveries.forRun(run.id) : []);
    const observeDeliveries = (records: DeliveryRecord[]): DeliveryObservation[] =>
      records.map(({ id, state, messageId: outId }) => {
        const echo = outId
          ? store.archive.messageByExternalId(input.connectorId, input.conversationKey, outId)
          : undefined;
        return {
          id,
          state,
          messageId: outId ?? null,
          echoAt: echo?.self ? (echo.receivedAt ?? echo.message.sentAt) : null,
        };
      });

    if (run?.state === "done" && run.output && expected === "reply") {
      await waitFor(() => {
        const rows = observeDeliveries(readDeliveries());
        return (
          rows.length > 0 &&
          rows.every(
            ({ state, echoAt }) =>
              state === "unknown" || state === "failed" || (state === "sent" && !!echoAt),
          )
        );
      }, 15_000).catch(() => {});
      const rows = observeDeliveries(readDeliveries());
      if (rows.length && rows.every(({ state, echoAt }) => state === "sent" && echoAt)) {
        deliveryMs = Math.round(performance.now() - started);
      }
    }

    if (turn.waitForMemory) await platform.idle();
    else if (midRunMessageIds.length) await platform.idle({ flushMemory: options.needsMemory });

    // Wait for detached async SubagentSupervisor workers spawned by this turn and capture their
    // final delivered message so assertions evaluate what a real production user receives.
    let effectiveRun = run;
    let finalAnswerWaitMs: number | null = deliveryMs;
    if (run && expected === "reply") {
      const asyncTasks = store.subagents
        .listTasks(input.conversationKey)
        .filter(
          (t) =>
            t.mode === "async" &&
            (t.runId === run!.id ||
              t.startedAt >= run!.createdAt ||
              t.status === "running" ||
              t.status === "queued"),
        );
      if (asyncTasks.length > 0) {
        const initialDeliveryIds = new Set(readDeliveries().map((d) => d.id));
        await Promise.race([
          platform.supervisor.whenIdle(input.conversationKey),
          setTimeout(240_000),
        ]);
        await waitFor(() => {
          const added = readDeliveries().filter(
            (d) => !initialDeliveryIds.has(d.id) && d.state === "sent",
          );
          if (!added.length) return false;
          const rows = observeDeliveries(added);
          return rows.every(({ echoAt }) => Boolean(echoAt));
        }, 15_000).catch(() => {});
        const addedSent = readDeliveries().filter(
          (d) => !initialDeliveryIds.has(d.id) && d.state === "sent",
        );
        if (addedSent.length > 0) {
          finalAnswerWaitMs = Math.round(performance.now() - started);
        }
        const lastCompleteNode = store.executions
          .list(run.id)
          .filter((n) => n.name === "subagent.async_complete" && n.state === "done")
          .at(-1);
        const finalChunkDeliveries = lastCompleteNode?.startedAt
          ? addedSent.filter((d) => d.action.ts >= lastCompleteNode.startedAt)
          : [];
        const chosenDeliveries = finalChunkDeliveries.length
          ? finalChunkDeliveries
          : addedSent.slice(-1);
        const combinedText = chosenDeliveries
          .map((d) =>
            d.action.payload.segments
              .filter((s) => s.type === "text")
              .map((s) => s.text)
              .join("")
              .trim(),
          )
          .filter(Boolean)
          .join("\n\n");
        if (combinedText) {
          effectiveRun = { ...run, output: combinedText };
        }
      }
    }

    const deliveries = readDeliveries();
    const deliveryRows = observeDeliveries(deliveries);
    const echoIds = deliveryRows.flatMap(({ state, messageId: outId, echoAt }) =>
      state === "sent" && outId && echoAt ? [outId] : [],
    );
    const visibleOffsets = deliveryRows
      .filter(({ state, echoAt }) => state === "sent" && Boolean(echoAt))
      .map(({ echoAt }) => {
        const ts = Date.parse(echoAt!);
        return Number.isFinite(ts) ? Math.max(0, Math.round(ts - startedWallMs)) : null;
      })
      .filter((v): v is number => v !== null)
      .sort((a, b) => a - b);
    const visibleReplyCount = visibleOffsets.length;
    const firstVisibleWaitMs =
      visibleOffsets.length > 0
        ? deliveryMs !== null
          ? Math.min(visibleOffsets[0]!, deliveryMs)
          : visibleOffsets[0]!
        : deliveryMs;
    if (visibleOffsets.length > 0) {
      finalAnswerWaitMs = visibleOffsets[visibleOffsets.length - 1]!;
    }
    let maxSilenceGapMs: number | null = null;
    if (visibleOffsets.length > 0) {
      const points = [0, ...visibleOffsets];
      if (finalAnswerWaitMs !== null && finalAnswerWaitMs > points[points.length - 1]!) {
        points.push(finalAnswerWaitMs);
      }
      let maxGap = 0;
      for (let i = 1; i < points.length; i++) {
        maxGap = Math.max(maxGap, points[i]! - points[i - 1]!);
      }
      maxSilenceGapMs = maxGap;
    } else if (finalAnswerWaitMs !== null) {
      maxSilenceGapMs = finalAnswerWaitMs;
    }

    return {
      input,
      expected,
      run: effectiveRun,
      deliveries,
      deliveryRows,
      deliveryMs,
      firstVisibleWaitMs,
      finalAnswerWaitMs,
      maxSilenceGapMs,
      visibleReplyCount,
      echoIds,
      midRunMessageIds,
      outputFormat: messageOutputFormat(input),
      lastEcho: echoIds.at(-1),
      failures,
    };
  }
}
