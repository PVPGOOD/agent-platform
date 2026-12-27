import { messageOutputFormat } from "@agent-platform/core";
import { setTimeout } from "node:timers/promises";
import { evaluateCacheAlerts, type CacheAlertOptions } from "@agent-platform/models";
import { conversationKey, type ConversationRef } from "@agent-platform/protocol";
import type { ArchivedMessage, RunRecord } from "@agent-platform/store";
import type { createApplication } from "../../backends/server/src/app.js";
import { waitFor } from "../helpers.js";
import { seedFixtures } from "./fixtures.js";
import { checkMemory } from "./memory-evidence.js";
import { evaluate } from "./report.js";
import { defineScenario, type Scenario, type ScriptTurn } from "./scenario.js";
import type { ToolTarget } from "./tools.js";
import { executionSteps, loadedSkillPaths } from "./trace.js";
import { publishTurn, regressionConversation, type Transport } from "./transport.js";

export async function runScenario(
  scenario: Scenario,
  env: {
    application: Awaited<ReturnType<typeof createApplication>>;
    connector: Parameters<typeof publishTurn>[0];
    databasePath: string;
    transport: Transport;
  },
  guardEnabled: boolean,
  target?: ToolTarget,
  cacheAlertOptions?: CacheAlertOptions,
  strictCache = false,
) {
  const { application, connector, databasePath, transport } = env;
  const { store, platform } = application;
  const connectorId = application.connector.status().connectorId;
  if (!connectorId) throw new Error("连接器未上报 connectorId");

  const conversation = regressionConversation(transport, "group", scenario.id);
  const key = conversationKey(connectorId, conversation);
  const scenarioConversationKeys = new Set<string>([key]);
  const scenarioStartedAt = Date.now();
  const existingUsageIds = new Set(store.usage.list().map((call) => call.id));
  const needsMemory = Boolean(
    scenario.suite === "memory" ||
    scenario.requireMemoryModel ||
    scenario.checkMemory ||
    scenario.turns?.some((turn) => turn.waitForMemory),
  );
  platform.setMemoryOrganizationEnabled(needsMemory);
  const failures: string[] = [];
  const messages: string[] = [];
  const requiredOrganizerIds: string[] = [];
  const evidence: {
    answer: string | null;
    messageId: string;
    sentAt: string;
    receivedAt: string | null;
    conversationKind: ConversationRef["kind"];
    expected: "reply" | "silence";
    runId: string | null;
    scene: string | null;
    timeline: { stage: string; elapsedMs: number }[];
    deliveryStates: string[];
    deliveryMs: number | null;
    deliveries: { id: string; state: string; messageId: string | null; echoAt: string | null }[];
    echoIds: string[];
    midRunMessages: {
      messageId: string;
      runId: string | null;
      steps: ReturnType<typeof executionSteps>;
    }[];
    steps: ReturnType<typeof executionSteps>;
    modelCalls: ReturnType<typeof evaluate>["metrics"]["modelCalls"];
    tools: ReturnType<typeof evaluate>["tools"];
  }[] = [];

  async function archived(conv: ConversationRef, messageId: string) {
    const convKey = conversationKey(connectorId!, conv);
    let message: ArchivedMessage | undefined;
    await waitFor(() => {
      message = store.archive.messageByExternalId(connectorId!, convKey, messageId);
      return message !== undefined;
    }, 30_000);
    return message!;
  }

  async function play(
    conv: ConversationRef,
    turn: ScriptTurn,
    label: string,
    quoteMessageId?: string,
  ) {
    if (turn.pauseBeforeMs) await setTimeout(turn.pauseBeforeMs);
    const started = performance.now();
    const sentAt =
      turn.sentAtOffsetMs === undefined
        ? undefined
        : new Date(scenarioStartedAt + turn.sentAtOffsetMs).toISOString();
    const messageId = publishTurn(connector, conv, turn, quoteMessageId, sentAt);
    const input = await archived(conv, messageId);
    messages.push(input.id);
    if (scenario.requireMemoryModel && turn.waitForMemory) requiredOrganizerIds.push(input.id);
    const expected =
      conv.kind === "private" || turn.mentionBot || turn.quotePreviousReply || turn.selection
        ? "reply"
        : "silence";
    let run: RunRecord | undefined;
    const readRun = () => (run = store.runs.forMessage(input.id));
    const terminal = () => {
      const state = readRun()?.state;
      return state === "done" || state === "failed";
    };
    const midIds: string[] = [];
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
      if (terminal()) failures.push(`${label}在并发消息到达前已结束`);
      const published = await Promise.all(
        turn.midRunMessages.map(async (mid) => {
          if (mid.delayMs > 0) await setTimeout(mid.delayMs);
          const id = publishTurn(connector, conv, mid);
          await archived(conv, id);
          return id;
        }),
      );
      midIds.push(...published);
    }
    if (expected === "reply") await waitFor(terminal, 180_000);
    else await platform.idle({ flushMemory: false });

    readRun();
    let deliveryMs: number | null = null;
    const readDeliveries = () => (run ? store.deliveries.forRun(run.id) : []);
    const deliveryEvidence = (records: ReturnType<typeof readDeliveries>) =>
      records.map(({ id, state, messageId }) => {
        const echo = messageId
          ? store.archive.messageByExternalId(input.connectorId, input.conversationKey, messageId)
          : undefined;
        return {
          id,
          state,
          messageId: messageId ?? null,
          echoAt: echo?.self ? (echo.receivedAt ?? echo.message.sentAt) : null,
        };
      });
    if (run?.state === "done" && run.output && expected === "reply") {
      await waitFor(() => {
        const records = deliveryEvidence(readDeliveries());
        return (
          records.length > 0 &&
          records.every(
            ({ state, echoAt }) =>
              state === "unknown" || state === "failed" || (state === "sent" && !!echoAt),
          )
        );
      }, 15_000).catch(() => {});
      const records = deliveryEvidence(readDeliveries());
      if (records.length && records.every(({ state, echoAt }) => state === "sent" && echoAt))
        deliveryMs = Math.round(performance.now() - started);
    }
    if (turn.waitForMemory) await platform.idle();
    else if (midIds.length) await platform.idle({ flushMemory: needsMemory });
    const deliveries = readDeliveries();
    const deliveryRows = deliveryEvidence(deliveries);
    const echoIds = deliveryRows.flatMap(({ state, messageId, echoAt }) =>
      state === "sent" && messageId && echoAt ? [messageId] : [],
    );
    const nodes = run ? store.executions.list(run.id) : [];
    const observed =
      run &&
      evaluate(
        defineScenario({
          id: scenario.id,
          suite: scenario.suite,
          agentId: scenario.agentId,
          prompt: turn.text,
          checkAnswer: () => [],
        }),
        run,
        nodes,
        deliveryMs,
      );
    if (expected === "reply") {
      if (!observed?.passed)
        failures.push(
          `${label}：${[...(observed?.failures ?? ["未执行"]), ...(observed?.runError ? [observed.runError] : [])].join("；")}`,
        );
    } else if (run?.state === "failed" || run?.output || nodes.length || deliveries.length) {
      failures.push(`${label}应保持沉默`);
    }
    evidence.push({
      answer: run?.output ?? null,
      messageId: input.id,
      sentAt: input.message.sentAt,
      receivedAt: input.receivedAt ?? null,
      conversationKind: conv.kind,
      expected,
      runId: run?.id ?? null,
      scene: run?.trace.find(({ stage }) => stage === "scene")?.detail ?? null,
      timeline:
        run?.trace.map(({ stage, at }) => ({
          stage,
          elapsedMs: Date.parse(at) - Date.parse(input.receivedAt ?? run!.createdAt),
        })) ?? [],
      deliveryStates: deliveries.map(({ state }) => state),
      deliveryMs,
      deliveries: deliveryRows,
      echoIds,
      midRunMessages: midIds.map((id) => {
        const message = store.archive.messageByExternalId(connectorId!, input.conversationKey, id);
        const relatedRun = message && store.runs.forMessage(message.id);
        return {
          messageId: id,
          runId: relatedRun?.id ?? null,
          steps: relatedRun ? executionSteps(store.executions.list(relatedRun.id)) : [],
        };
      }),
      steps: executionSteps(nodes),
      modelCalls: observed?.metrics.modelCalls ?? [],
      tools: observed?.tools ?? [],
    });
    if (run?.output) {
      failures.push(...(turn.checkTurn?.(run.output, observed!.tools) ?? []));
      failures.push(
        ...(turn.checkTurnDetailed?.({
          loadedSkillPaths: nodes.flatMap(loadedSkillPaths),
          answer: run.output,
          tools: observed!.tools,
          run,
          deliveries,
          allRuns: store.runs
            .list()
            .filter(({ conversationKey }) => conversationKey === input.conversationKey),
          midRunMessageIds: midIds,
        }) ?? []),
      );
    }
    return {
      run,
      nodes,
      deliveryMs,
      outputFormat: messageOutputFormat(input),
      lastEcho: echoIds.at(-1),
      expected,
    };
  }

  try {
    for (const [index, pre] of (scenario.preConversations ?? []).entries()) {
      const preConv = regressionConversation(
        transport,
        pre.kind,
        `${scenario.id} 前置 ${index + 1}`,
      );
      scenarioConversationKeys.add(conversationKey(connectorId, preConv));
      await play(
        preConv,
        {
          ...pre,
          mentionBot: pre.kind === "group" && !pre.silent,
          waitForMemory: needsMemory,
        },
        `前置会话 ${index + 1}`,
      );
    }
    seedFixtures(scenario, store, databasePath, connectorId, conversation);
    if (scenario.previousContract)
      store.settings.set(`prompt.contractVersion:${key}`, "regression-previous");

    let final: Awaited<ReturnType<typeof play>> | undefined;
    const turns = scenario.turns ?? [
      {
        userId: conversation.conversationId,
        nickname: "测试群友",
        text: scenario.prompt,
        mentionBot: true,
      },
    ];
    for (const [index, turn] of turns.entries()) {
      if (turn.compactBefore) {
        await platform.idle({ flushMemory: needsMemory });
        const anchor = store.archive.messages(key).at(-1);
        if (!anchor) failures.push(`第 ${index + 1} 轮前找不到可压缩的历史消息`);
        else {
          const compacted = await platform.compactConversation(
            key,
            anchor.id,
            new AbortController().signal,
            { keepRecent: turn.compactBefore.keepRecent ?? 2 },
          );
          if (!compacted.compacted)
            failures.push(`第 ${index + 1} 轮前 Compact 未生效：${compacted.reason}`);
        }
      }
      const quote = turn.quotePreviousReply ? final?.lastEcho : undefined;
      if (turn.quotePreviousReply && !quote)
        failures.push(`第 ${index + 1} 轮找不到上一条投递回显`);
      const result = await play(conversation, turn, `第 ${index + 1} 轮`, quote);
      if (result.expected === "reply") final = result;
    }
    if (!final?.run) throw new Error(`${scenario.id} 找不到用于回答断言的 Run`);
    const evaluation = evaluate(
      scenario,
      final.run,
      final.nodes,
      final.deliveryMs,
      target,
      guardEnabled,
      final.outputFormat,
    );
    let memory;
    if (needsMemory) {
      await platform.idle();
      memory = checkMemory(scenario, store, databasePath, key, messages, requiredOrganizerIds);
    } else {
      for (const convKey of scenarioConversationKeys) platform.discardPendingMemory(convKey);
      await platform.idle({ flushMemory: false });
    }
    const outboundRaw = store.usage
      .list()
      .filter(
        (call) =>
          !existingUsageIds.has(call.id) &&
          call.conversationKey !== null &&
          scenarioConversationKeys.has(call.conversationKey),
      );
    const outboundModelCalls = outboundRaw.map((call) => ({
      agentId: call.agentId,
      runId: call.runId,
      agentExecutionId: call.agentExecutionId,
      purpose: call.purpose,
      source: call.source,
      modelId: call.modelId,
      providerId: call.providerId,
      remoteModelId: call.remoteModelId,
      state: call.state,
      durationMs: call.durationMs,
      ttftMs: call.ttftMs,
      usage:
        call.input !== null || call.output !== null
          ? {
              input: call.input ?? 0,
              output: call.output ?? 0,
              ...(call.cachedInput !== null ? { cachedInput: call.cachedInput } : {}),
              estimated: call.estimated,
            }
          : null,
      simulated: call.simulated,
    }));
    const cacheAlerts = evaluateCacheAlerts(
      outboundRaw.map((call) => ({
        agentId: call.agentId,
        runId: call.runId,
        agentExecutionId: call.agentExecutionId,
        providerId: call.providerId,
        remoteModelId: call.remoteModelId,
        input: call.input,
        output: call.output,
        cachedInput: call.cachedInput,
        simulated: call.simulated,
      })),
      cacheAlertOptions,
    );
    const cacheFailures = strictCache
      ? cacheAlerts.map((alert) => `[缓存预警:${alert.code}] ${alert.title} — ${alert.detail}`)
      : [];
    const allFailures = [
      ...new Set([
        ...failures,
        ...evaluation.failures,
        ...(memory?.failures ?? []),
        ...cacheFailures,
      ]),
    ];
    return {
      ...evaluation,
      outboundModelCalls,
      cacheAlerts,
      ...(memory ? { memories: memory.memories, memoryStats: memory.memoryStats } : {}),
      fixtures: {
        history: scenario.seedHistory?.length ?? 0,
        memories: scenario.seedMemories?.length ?? 0,
      },
      turns: evidence,
      passed: allFailures.length === 0,
      failures: allFailures,
    };
  } finally {
    platform.setMemoryOrganizationEnabled(false);
  }
}
