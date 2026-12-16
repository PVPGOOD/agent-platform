import { existsSync } from "node:fs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { parseArgs } from "node:util";
import { ApiClient } from "@agent-platform/api-contracts";
import { agentLegacyIds, configurableAgents } from "@agent-platform/domains";
import { conversationKey } from "@agent-platform/protocol";
import { PlatformStore } from "@agent-platform/store";
import { buildInfo } from "../../deploy/build-info.js";
import { createMockConnector } from "../../backends/mock-connector/src/app.js";
import { createApplication } from "../../backends/server/src/app.js";
import { projectRoot, readConfig } from "../../backends/server/src/config.js";
import { temporaryDirectory, waitFor } from "../helpers.js";
import { compare, evaluate } from "./report.js";
import { regressionSuites, scenarios, type RegressionSuite } from "./scenarios.js";
import { parseToolMappings, resolveTool } from "./tools.js";

type Result = ReturnType<typeof evaluate>;
interface Report {
  version: 1;
  createdAt: string;
  withMcp: boolean;
  binding: { agentId: string; revision: number; modelIds: string[] };
  results: (Result & { comparison?: ReturnType<typeof compare> })[];
  blocked: { id: string; agentId: string; reason: string }[];
}

async function main() {
  const { values } = parseArgs({
    options: {
      list: { type: "boolean" },
      suite: { type: "string", multiple: true },
      scenario: { type: "string", multiple: true },
      concurrency: { type: "string" },
      baseline: { type: "string" },
      output: { type: "string" },
      "with-mcp": { type: "boolean", default: false },
      tool: { type: "string", multiple: true },
      model: { type: "string" },
    },
  });
  const concurrency = Math.max(1, Math.min(4, Number.parseInt(values.concurrency ?? "1", 10) || 1));
  if (values.list) {
    for (const scenario of scenarios)
      console.log(
        `${scenario.id}\t${scenario.suite}\t${scenario.agentId}${scenario.expectedSamplingTier ? `\ttier=${scenario.expectedSamplingTier}` : ""}`,
      );
    return;
  }
  const byScenario = values.scenario?.map((id) => {
    const scenario = scenarios.find((entry) => entry.id === id);
    if (!scenario) throw new Error(`未知场景：${id}`);
    return scenario;
  });
  const bySuite = values.suite?.flatMap((name) => {
    if (name === "all") return [...scenarios];
    if (!regressionSuites.includes(name as RegressionSuite))
      throw new Error(`未知套件：${name}（可选：${[...regressionSuites, "all"].join(" / ")}）`);
    return scenarios.filter((entry) => entry.suite === name);
  });
  const selected =
    byScenario || bySuite
      ? [...new Map([...(bySuite ?? []), ...(byScenario ?? [])].map((s) => [s.id, s])).values()]
      : scenarios.filter((scenario) => scenario.basic);
  const mappings = parseToolMappings(values.tool ?? []);
  if (mappings.size && !values["with-mcp"]) throw new Error("--tool 需要同时启用 --with-mcp");
  const baseline = values.baseline
    ? (JSON.parse(await readFile(values.baseline, "utf8")) as Report)
    : null;
  if (baseline && (baseline.version !== 1 || !Array.isArray(baseline.results)))
    throw new Error("基线文件不是受支持的回归报告");
  const env = resolve(projectRoot, ".env");
  if (existsSync(env)) process.loadEnvFile(env);
  const config = readConfig();
  if (!existsSync(config.keyPath)) throw new Error("找不到现有主密钥，请先在调试台保存模型配置");
  const directory = await temporaryDirectory("regression");
  const databasePath = join(directory, "platform.sqlite");
  const connectorToken = crypto.randomUUID();
  const apiToken = crypto.randomUUID();
  let connector: ReturnType<typeof createMockConnector> | undefined;
  let application: Awaited<ReturnType<typeof createApplication>> | undefined;
  try {
    // Copy configuration and optional reviewed MCP metadata, never chats or the shared Docker workspace.
    const source = new DatabaseSync(config.databasePath, { readOnly: true });
    const isolated = new PlatformStore(databasePath);
    try {
      const keys = [
        "configuration",
        ...(values["with-mcp"]
          ? Object.keys(config.mcpEndpoints ?? {}).map((id) => `mcp:${id}`)
          : []),
        ...(values["with-mcp"]
          ? [
              "builtin-search:configuration",
              "builtin-github:configuration",
              "builtin-web-fetch:configuration",
              "builtin-info-feeds:configuration",
              "builtin-sandbox:configuration",
              ...configurableAgents
                .filter(({ kind }) => kind === "main" || kind === "subagent")
                .flatMap(({ agent }) => [
                  `agent-mcp:${agent.id}`,
                  ...agentLegacyIds(agent.id).map((legacy) => `agent-mcp:${legacy}`),
                ]),
            ]
          : []),
      ];
      const lookup = source.prepare("SELECT data FROM settings WHERE key = ?");
      for (const key of keys) {
        const row = lookup.get(key);
        if (typeof row?.data === "string") isolated.settings.set(key, JSON.parse(row.data));
        else if (key === "configuration") throw new Error("没有已保存的模型配置");
      }
    } finally {
      source.close();
      isolated.close();
    }
    connector = createMockConnector({
      databasePath: join(directory, "connector.sqlite"),
      token: connectorToken,
    });
    await connector.listen({ host: "127.0.0.1", port: 0 });
    const address = connector.server.address();
    if (!address || typeof address === "string") throw new Error("Mock 连接器没有监听地址");
    application = await createApplication({
      ...config,
      build: buildInfo(projectRoot, true),
      connectorEndpoints: {},
      host: "127.0.0.1",
      port: 0,
      databasePath,
      apiToken,
      connectorToken,
      connectorUrl: `ws://127.0.0.1:${address.port}/ws`,
      mcpEndpoints: values["with-mcp"] ? (config.mcpEndpoints ?? {}) : {},
    });
    const active = application;
    const guardEnabled = active.configuration.guardEnabled();
    const [configuredAgent] = active.configuration.agents();
    if (!configuredAgent || selected.some(({ agentId }) => agentId !== configuredAgent.id))
      throw new Error("场景指定的 Agent 不是当前连接器可路由的主 Agent");
    let agent = configuredAgent;
    if (values.model) {
      const models = active.configuration.models();
      const exact = models.find(({ id }) => id === values.model);
      const matches = exact
        ? [exact]
        : models.filter(({ remoteModelId }) => remoteModelId === values.model);
      if (matches.length !== 1)
        throw new Error("--model 必须匹配一个已保存的模型；有重名时请使用平台模型 ID");
      agent = active.configuration.bind(agent.id, { ...agent.binding, models: [matches[0]!.id] });
    }
    const candidates = active.configuration.router().options(active.configuration.agent().purpose);
    if (!candidates.length || candidates[0]?.provider.simulated)
      throw new Error("当前主 Agent 首个可用模型不是实际供应商模型，请先在调试台调整绑定");

    const addressUrl = await active.app.listen({ host: "127.0.0.1", port: 0 });
    await waitFor(() => active.connector.status().connected);
    const api = new ApiClient(`${addressUrl}/api/v1`, apiToken);
    const report: Report = {
      version: 1,
      createdAt: new Date().toISOString(),
      withMcp: values["with-mcp"],
      binding: {
        agentId: agent.id,
        revision: agent.binding.revision,
        modelIds: agent.binding.models,
      },
      results: [],
      blocked: [],
    };
    const catalog = report.withMcp ? await api.agentMcp(agent.id) : null;
    const digCatalog = report.withMcp ? await api.agentMcp("research.agent") : null;
    const codingCatalog = report.withMcp ? await api.agentMcp("coding.specialist") : null;
    const waitForRunDone = async (runId: string) => {
      await waitFor(() => {
        const current = active.store.runs.get(runId);
        return current !== undefined && (current.state === "done" || current.state === "failed");
      }, 180_000);
      return active.store.runs.get(runId)!;
    };
    const orderedResults: ((Result & { comparison?: ReturnType<typeof compare> }) | undefined)[] =
      Array.from({ length: selected.length });
    let nextIndex = 0;
    const runScenario = async (scenarioIndex: number) => {
      const scenario = selected[scenarioIndex]!;
      const capabilityCatalog =
        scenario.capability === "sandbox"
          ? (codingCatalog ?? catalog)
          : scenario.capability
            ? (digCatalog ?? catalog)
            : catalog;
      const capabilityAgentId =
        scenario.capability === "sandbox"
          ? "coding.specialist"
          : scenario.capability
            ? "research.agent"
            : scenario.agentId;
      const target = scenario.capability
        ? resolveTool(scenario.capability, capabilityAgentId, mappings, capabilityCatalog)
        : undefined;
      const missing = scenario.research
        ? [
            {
              id: "research.agent",
              tools: [scenario.research.discoveryTool],
              catalog: digCatalog,
            },
            { id: "research.agent", tools: scenario.research.digTools, catalog: digCatalog },
          ].filter(
            ({ tools, catalog }) =>
              !catalog?.tools.some(
                ({ id, available }) =>
                  available && tools.includes(id) && catalog.toolIds.includes(id),
              ),
          )
        : [];
      const reason =
        scenario.requireGuard && !guardEnabled
          ? "未启用工具守卫"
          : target && "reason" in target
            ? target.reason
            : missing.length
              ? report.withMcp
                ? missing
                    .map(({ id, tools }) => `${id} 缺少已启用并分配的 ${tools.join(" / ")}`)
                    .join("；")
                : "未启用 --with-mcp"
              : undefined;
      if (reason) {
        report.blocked.push({ id: scenario.id, agentId: scenario.agentId, reason });
        console.log(`BLOCKED ${scenario.id}  ${reason}`);
        return;
      }
      const conversationId = `regression-${scenario.id}-${crypto.randomUUID()}`;
      let seededSelfCount = 0;
      if (scenario.preConversations?.length) {
        const connectorId = active.connector.status().connectorId;
        if (!connectorId) throw new Error("连接器未上报 connectorId");
        for (const [preIdx, pre] of scenario.preConversations.entries()) {
          const preConvId = `regression-pre-${scenario.id}-${preIdx}-${crypto.randomUUID().slice(0, 8)}`;
          let preMsgId: string;
          if (pre.kind === "private") {
            preMsgId = `pre-dm-${crypto.randomUUID()}`;
            const dmConnectorId = "regression-dm";
            active.platform.receive(dmConnectorId, {
              v: 1,
              kind: "event",
              seq: active.store.archive.ack(dmConnectorId) + 1,
              ts: new Date().toISOString(),
              payload: {
                type: "message.created",
                self: false,
                message: {
                  messageId: preMsgId,
                  conversation: {
                    platform: "mock",
                    conversationId: preConvId,
                    kind: "private",
                    name: preConvId,
                  },
                  sender: {
                    platform: "mock",
                    userId: pre.userId,
                    nickname: pre.nickname,
                  },
                  segments: [{ type: "text", text: pre.text }],
                  sentAt: new Date().toISOString(),
                },
              },
            });
          } else {
            const sent = await api.simulate({
              conversationId: preConvId,
              userId: pre.userId,
              nickname: pre.nickname,
              text: pre.text,
              mentionBot: true,
            });
            preMsgId = sent.messageId;
          }
          const findPreRun = () => {
            const archived = active.store.archive
              .messages()
              .find((item) => !item.self && item.message.messageId === preMsgId);
            return archived && active.store.runs.forMessage(archived.id);
          };
          await waitFor(() => findPreRun() !== undefined, 30_000);
          await waitForRunDone(findPreRun()!.id);
        }
      }
      if (scenario.seedHistory?.length) {
        const connectorId = active.connector.status().connectorId;
        if (!connectorId) throw new Error("连接器未上报 connectorId");
        const conversation = {
          platform: "mock",
          conversationId,
          kind: "group" as const,
          name: conversationId,
        };
        const convKey = conversationKey(connectorId, conversation);
        const seedDb = new DatabaseSync(databasePath);
        try {
          const insert = seedDb.prepare("INSERT INTO messages VALUES (?,?,?,?,?)");
          for (const turn of scenario.seedHistory) {
            const isSelf = turn.role === "assistant";
            if (isSelf) seededSelfCount++;
            const sentAt = new Date(Date.now() + (turn.offsetMs ?? 0)).toISOString();
            const messageId = crypto.randomUUID();
            const archived = {
              id: crypto.randomUUID(),
              connectorId,
              conversationKey: convKey,
              message: {
                messageId,
                conversation,
                sender: isSelf
                  ? { platform: "mock", userId: "bot", nickname: "Agent" }
                  : {
                      platform: "mock",
                      userId: turn.userId ?? conversationId,
                      nickname: turn.nickname ?? "Regression",
                      ...(turn.platformRole ? { platformRole: turn.platformRole } : {}),
                    },
                segments: [{ type: "text" as const, text: turn.text }],
                sentAt,
              },
              self: isSelf,
              receivedAt: sentAt,
            };
            insert.run(archived.id, connectorId, messageId, convKey, JSON.stringify(archived));
          }
        } finally {
          seedDb.close();
        }
      }
      const started = performance.now();
      const extraTurnFailures: string[] = [];
      let messageIdToFind = "";
      if (scenario.turns?.length) {
        const connectorId = active.connector.status().connectorId;
        const convKey = connectorId
          ? conversationKey(connectorId, {
              platform: "mock",
              conversationId,
              kind: "group",
              name: conversationId,
            })
          : "";
        for (const [turnIdx, turn] of scenario.turns.entries()) {
          if (turn.compactBefore && convKey) {
            await active.platform.idle();
            const convMessages = active.store.archive.messages(convKey);
            const anchor = convMessages.at(-1);
            if (!anchor) {
              extraTurnFailures.push(`第 ${turnIdx + 1} 步前找不到可压缩的历史消息`);
            } else {
              const compacted = await active.platform.compactConversation(
                convKey,
                anchor.id,
                new AbortController().signal,
                { keepRecent: turn.compactBefore.keepRecent ?? 2 },
              );
              if (!compacted.compacted) {
                extraTurnFailures.push(
                  `第 ${turnIdx + 1} 步前真实 Compact 未生效：${compacted.reason ?? "未知原因"}`,
                );
              }
            }
          }
          const sentMsg = await api.simulate({
            conversationId,
            userId: turn.userId,
            nickname: turn.nickname,
            text: turn.text,
            mentionBot: turn.mentionBot,
          });
          if (!turn.mentionBot) {
            await new Promise((r) => setTimeout(r, 120));
            continue;
          }
          const midRunMessageIds: string[] = [];
          const midRunJobs = (turn.midRunMessages ?? []).map(async (mid) => {
            if (mid.delayMs > 0) await new Promise((r) => setTimeout(r, mid.delayMs));
            const midSent = await api.simulate({
              conversationId,
              userId: mid.userId,
              nickname: mid.nickname,
              text: mid.text,
              mentionBot: mid.mentionBot,
            });
            midRunMessageIds.push(midSent.messageId);
          });
          messageIdToFind = sentMsg.messageId;
          const findTurnRun = () => {
            const archived = active.store.archive
              .messages()
              .find(
                (item) =>
                  !item.self &&
                  item.message.messageId === sentMsg.messageId &&
                  item.message.conversation.conversationId === conversationId,
              );
            return archived && active.store.runs.forMessage(archived.id);
          };
          await waitFor(() => findTurnRun() !== undefined, 30_000);
          const [turnRun] = await Promise.all([
            waitForRunDone(findTurnRun()!.id),
            Promise.all(midRunJobs),
          ]);
          if (turn.midRunMessages?.length) {
            await active.platform.idle();
          }
          if (!turnRun || turnRun.state !== "done" || !turnRun.output) {
            extraTurnFailures.push(
              `第 ${turnIdx + 1} 步（${turn.nickname}）未完成回复${turnRun?.error ? `：${turnRun.error}` : ""}`,
            );
          } else {
            const turnTools = active.store.executions
              .list(turnRun.id)
              .filter(({ kind }) => kind === "tool" || kind === "dispatch")
              .map(({ name, state }) => ({ name, state }));
            if (turn.checkTurn) {
              extraTurnFailures.push(...turn.checkTurn(turnRun.output, turnTools));
            }
            if (turn.checkTurnDetailed) {
              const turnDeliveries = active.store.deliveries
                .list()
                .filter((d) => d.runId === turnRun.id);
              const convRuns = active.store.runs
                .list()
                .filter((r) => r.conversationKey === turnRun.conversationKey);
              extraTurnFailures.push(
                ...turn.checkTurnDetailed({
                  answer: turnRun.output,
                  tools: turnTools,
                  run: turnRun,
                  deliveries: turnDeliveries,
                  allRuns: convRuns,
                  midRunMessageIds,
                }),
              );
            }
          }
        }
      } else {
        const message = await api.simulate({
          conversationId,
          userId: conversationId,
          nickname: "Regression",
          text: scenario.prompt,
          mentionBot: true,
        });
        messageIdToFind = message.messageId;
      }
      const findRun = () => {
        const archived = active.store.archive
          .messages()
          .find(
            (item) =>
              !item.self &&
              item.message.messageId === messageIdToFind &&
              item.message.conversation.conversationId === conversationId,
          );
        return archived && active.store.runs.forMessage(archived.id);
      };
      await waitFor(() => findRun() !== undefined, 30_000);
      const run = await waitForRunDone(findRun()!.id);
      if (!run) throw new Error("未找到回归 Run");
      if (run.state === "done" && run.output)
        await waitFor(
          () =>
            active.store.deliveries
              .list()
              .some((entry) => entry.runId === run.id && entry.state === "sent"),
          15_000,
        ).catch(() => {});
      const sent = active.store.deliveries
        .list()
        .some((entry) => entry.runId === run.id && entry.state === "sent");
      if (sent)
        await waitFor(
          () =>
            active.store.archive.messages(run.conversationKey).filter((item) => item.self).length >
            seededSelfCount,
        );
      const evaluated = evaluate(
        scenario,
        run,
        active.store.executions.list(run.id),
        sent ? Math.round(performance.now() - started) : null,
        target && "id" in target ? target : undefined,
        guardEnabled,
      );
      const result = extraTurnFailures.length
        ? {
            ...evaluated,
            passed: false,
            failures: [...extraTurnFailures, ...evaluated.failures],
          }
        : evaluated;
      const previous = baseline?.results.find(({ id }) => id === result.id);
      const sameConfig =
        baseline?.withMcp === report.withMcp &&
        previous?.guardEnabled === result.guardEnabled &&
        JSON.stringify(baseline.binding) === JSON.stringify(report.binding) &&
        JSON.stringify(previous?.target ?? null) === JSON.stringify(result.target);
      orderedResults[scenarioIndex] = {
        ...result,
        ...(previous ? { comparison: compare(result, previous, sameConfig) } : {}),
      };
      const cacheLabel =
        result.metrics.cacheHitRate === null
          ? "n/a"
          : `${(result.metrics.cacheHitRate * 100).toFixed(1)}%`;
      const tpsLabel =
        result.metrics.outputTokensPerSec === null
          ? "n/a"
          : `${result.metrics.outputTokensPerSec} tok/s`;
      const tierLabel = result.samplingTier ? `  tier=${result.samplingTier}` : "";
      const toolSummary = result.tools.length
        ? ` [${result.tools.map((t) => `${t.name}${t.state === "done" ? "" : `:${t.state}`}`).join(",")}]`
        : "";
      console.log(
        `${result.passed ? "PASS" : "FAIL"} [${scenario.suite}] ${scenario.id}${tierLabel}  tools=${result.tools.length}${toolSummary}  TTFT=${result.metrics.firstModelTokenMs ?? "n/a"}ms  delivery=${result.metrics.deliveryMs ?? "n/a"}ms  cache=${cacheLabel}  ${tpsLabel}`,
      );
      for (const failure of result.failures) console.log(`  ${failure}`);
    };
    const worker = async () => {
      while (nextIndex < selected.length) {
        const idx = nextIndex++;
        await runScenario(idx);
      }
    };
    await Promise.all(
      Array.from({ length: Math.min(concurrency, selected.length) }, () => worker()),
    );
    await active.platform.idle();
    report.results.push(
      ...orderedResults.filter((r): r is NonNullable<typeof r> => r !== undefined),
    );
    const passedCount = report.results.filter(({ passed }) => passed).length;
    const failedCount = report.results.length - passedCount;
    const cacheRates = report.results
      .map((r) => r.metrics.cacheHitRate)
      .filter((v): v is number => v !== null);
    const avgCache = cacheRates.length
      ? `${((cacheRates.reduce((a, b) => a + b, 0) / cacheRates.length) * 100).toFixed(1)}%`
      : "n/a";
    console.log(
      `\n汇总：${passedCount} PASS / ${failedCount} FAIL / ${report.blocked.length} BLOCKED  平均缓存命中=${avgCache}`,
    );
    const output = resolve(
      values.output ?? join(projectRoot, ".data", "regression", `${Date.now()}.json`),
    );
    await mkdir(dirname(output), { recursive: true });
    await writeFile(output, `${JSON.stringify(report, null, 2)}\n`, { flag: "wx", mode: 0o600 });
    console.log(`报告：${output}`);
    if (report.results.some(({ passed }) => !passed)) process.exitCode = 1;
    else if (report.blocked.length) process.exitCode = 2;
  } finally {
    try {
      await application?.app.close();
    } finally {
      try {
        await connector?.close();
      } finally {
        await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(
          () => {},
        );
      }
    }
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : "回归执行失败");
  process.exitCode = 1;
});
