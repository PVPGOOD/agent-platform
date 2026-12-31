import { evaluateCacheAlerts, type CacheAlertOptions } from "@agent-platform/models";
import { conversationKey, type ConversationRef } from "@agent-platform/protocol";
import type { createApplication } from "../../backends/server/src/app.js";
import type { RegressionConnector, RegressionTransport } from "./connector.js";
import { seedFixtures } from "./fixtures.js";
import { checkMemory } from "./memory-evidence.js";
import { evaluate } from "./report.js";
import { defineScenario, type Scenario, type ScriptTurn } from "./scenario.js";
import { executionSteps, loadedSkillPaths } from "./trace.js";

export interface ScenarioLiveProgress {
  completedTurns: number;
  totalTurns: number;
  lastPhase: string;
  toolCallsSoFar: number;
  modelCallsSoFar: number;
}

export async function runScenario(
  scenario: Scenario,
  env: {
    application: Awaited<ReturnType<typeof createApplication>>;
    connector: RegressionConnector;
    databasePath: string;
    transport: RegressionTransport;
  },
  guardEnabled: boolean,
  cacheAlertOptions?: CacheAlertOptions,
  strictCache = false,
  onProgress?: (progress: ScenarioLiveProgress) => void,
) {
  const { application, connector, databasePath } = env;
  const { store, platform } = application;
  const connectorId = application.connector.status().connectorId ?? connector.connectorId;

  const conversation = connector.openConversation("group", scenario.id);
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
    firstVisibleWaitMs: number | null;
    finalAnswerWaitMs: number | null;
    maxSilenceGapMs: number | null;
    visibleReplyCount: number;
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

  async function play(
    conv: ConversationRef,
    turn: ScriptTurn,
    label: string,
    quoteMessageId?: string,
  ) {
    const outcome = await connector.playTurn(application, conv, turn, {
      label,
      scenarioStartedAt,
      needsMemory,
      quoteMessageId,
    });
    failures.push(...outcome.failures);
    messages.push(outcome.input.id);
    if (scenario.requireMemoryModel && turn.waitForMemory) {
      requiredOrganizerIds.push(outcome.input.id);
    }

    const {
      run: effectiveRun,
      expected,
      deliveries,
      deliveryRows,
      deliveryMs,
      firstVisibleWaitMs,
      finalAnswerWaitMs,
      maxSilenceGapMs,
      visibleReplyCount,
      echoIds,
    } = outcome;
    const nodes = effectiveRun ? store.executions.list(effectiveRun.id) : [];
    const observed =
      effectiveRun &&
      evaluate(
        defineScenario({
          id: scenario.id,
          suite: scenario.suite,
          agentId: scenario.agentId,
          prompt: turn.text,
          checkAnswer: () => [],
        }),
        effectiveRun,
        nodes,
        deliveryMs,
        guardEnabled,
      );
    if (expected === "reply") {
      if (!observed?.passed) {
        failures.push(
          `${label}：${[...(observed?.failures ?? ["未执行"]), ...(observed?.runError ? [observed.runError] : [])].join("；")}`,
        );
      }
    } else if (
      effectiveRun?.state === "failed" ||
      effectiveRun?.output ||
      nodes.length ||
      deliveries.length
    ) {
      failures.push(`${label}应保持沉默`);
    }

    evidence.push({
      answer: effectiveRun?.output ?? null,
      messageId: outcome.input.id,
      sentAt: outcome.input.message.sentAt,
      receivedAt: outcome.input.receivedAt ?? null,
      conversationKind: conv.kind,
      expected,
      runId: effectiveRun?.id ?? null,
      scene: effectiveRun?.trace.find(({ stage }) => stage === "scene")?.detail ?? null,
      timeline:
        effectiveRun?.trace.map(({ stage, at }) => ({
          stage,
          elapsedMs:
            Date.parse(at) - Date.parse(outcome.input.receivedAt ?? effectiveRun.createdAt),
        })) ?? [],
      deliveryStates: deliveries.map(({ state }) => state),
      deliveryMs,
      firstVisibleWaitMs,
      finalAnswerWaitMs,
      maxSilenceGapMs,
      visibleReplyCount,
      deliveries: deliveryRows,
      echoIds,
      midRunMessages: outcome.midRunMessageIds.map((id) => {
        const message = store.archive.messageByExternalId(
          connectorId,
          outcome.input.conversationKey,
          id,
        );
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

    if (effectiveRun?.output) {
      failures.push(...(turn.checkTurn?.(effectiveRun.output, observed!.tools) ?? []));
      failures.push(
        ...(turn.checkTurnDetailed?.({
          loadedSkillPaths: nodes.flatMap(loadedSkillPaths),
          answer: effectiveRun.output,
          outputFormat: outcome.outputFormat,
          tools: observed!.tools,
          run: effectiveRun,
          deliveries,
          allRuns: store.runs
            .list()
            .filter(({ conversationKey }) => conversationKey === outcome.input.conversationKey),
          midRunMessageIds: outcome.midRunMessageIds,
        }) ?? []),
      );
    }

    return {
      run: effectiveRun,
      nodes,
      deliveryMs,
      outputFormat: outcome.outputFormat,
      lastEcho: outcome.lastEcho,
      expected,
    };
  }

  try {
    for (const [index, pre] of (scenario.preConversations ?? []).entries()) {
      const preConv = connector.openConversation(pre.kind, `${scenario.id} 前置 ${index + 1}`);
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
    if (scenario.previousContract) {
      store.settings.set(`prompt.contractVersion:${key}`, "regression-previous");
    }

    let final: Awaited<ReturnType<typeof play>> | undefined;
    const turns = scenario.turns ?? [
      {
        userId: conversation.conversationId,
        nickname: "测试群友",
        text: scenario.prompt,
        mentionBot: true,
      },
    ];
    let toolsSoFar = 0;
    let modelsSoFar = 0;
    onProgress?.({
      completedTurns: 0,
      totalTurns: turns.length,
      lastPhase: "开始执行第 1 轮",
      toolCallsSoFar: 0,
      modelCallsSoFar: 0,
    });
    for (const [index, turn] of turns.entries()) {
      if (turn.compactBefore) {
        onProgress?.({
          completedTurns: index,
          totalTurns: turns.length,
          lastPhase: `第 ${index + 1} 轮前上下文压缩`,
          toolCallsSoFar: toolsSoFar,
          modelCallsSoFar: modelsSoFar,
        });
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
          if (!compacted.compacted) {
            failures.push(`第 ${index + 1} 轮前 Compact 未生效：${compacted.reason}`);
          }
        }
      }
      const quote = turn.quotePreviousReply ? final?.lastEcho : undefined;
      if (turn.quotePreviousReply && !quote) {
        failures.push(`第 ${index + 1} 轮找不到上一条投递回显`);
      }
      const result = await play(conversation, turn, `第 ${index + 1} 轮`, quote);
      if (result.expected === "reply") final = result;
      const lastEv = evidence.at(-1);
      toolsSoFar += lastEv?.tools.length ?? 0;
      modelsSoFar += lastEv?.modelCalls.length ?? 0;
      onProgress?.({
        completedTurns: index + 1,
        totalTurns: turns.length,
        lastPhase:
          index + 1 < turns.length
            ? `已完成第 ${index + 1}/${turns.length} 轮，准备下一轮`
            : "已完成全部对话，正在收尾评估",
        toolCallsSoFar: toolsSoFar,
        modelCallsSoFar: modelsSoFar,
      });
    }
    if (!final?.run) throw new Error(`${scenario.id} 找不到用于回答断言的 Run`);

    const evaluation = evaluate(
      scenario,
      final.run,
      final.nodes,
      final.deliveryMs,
      guardEnabled,
      final.outputFormat,
    );
    const replyTurns = evidence.filter((t) => t.expected === "reply");
    const firstWaits = replyTurns
      .map((t) => t.firstVisibleWaitMs ?? t.deliveryMs)
      .filter((v): v is number => v !== null);
    const finalWaits = replyTurns
      .map((t) => t.finalAnswerWaitMs ?? t.deliveryMs)
      .filter((v): v is number => v !== null);
    const silenceGaps = replyTurns
      .map((t) => t.maxSilenceGapMs)
      .filter((v): v is number => v !== null);
    const sortedFinalWaits = [...finalWaits].sort((a, b) => a - b);
    const p95Index = sortedFinalWaits.length
      ? Math.min(sortedFinalWaits.length - 1, Math.ceil(sortedFinalWaits.length * 0.95) - 1)
      : -1;
    const userWait = {
      turnCount: replyTurns.length,
      avgFirstVisibleWaitMs: firstWaits.length
        ? Math.round(firstWaits.reduce((a, b) => a + b, 0) / firstWaits.length)
        : null,
      maxFirstVisibleWaitMs: firstWaits.length ? Math.max(...firstWaits) : null,
      avgFinalAnswerWaitMs: finalWaits.length
        ? Math.round(finalWaits.reduce((a, b) => a + b, 0) / finalWaits.length)
        : null,
      p95FinalAnswerWaitMs: p95Index >= 0 ? sortedFinalWaits[p95Index]! : null,
      maxFinalAnswerWaitMs: finalWaits.length ? Math.max(...finalWaits) : null,
      maxSilenceGapMs: silenceGaps.length ? Math.max(...silenceGaps) : null,
      totalFinalAnswerWaitMs: finalWaits.reduce((a, b) => a + b, 0),
    };

    let memory;
    if (needsMemory) {
      await platform.idle();
      memory = checkMemory(scenario, store, databasePath, key, messages, requiredOrganizerIds);
    } else {
      for (const convKey of scenarioConversationKeys) platform.discardPendingMemory(convKey);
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
      metrics: {
        ...evaluation.metrics,
        userWait,
      },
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
