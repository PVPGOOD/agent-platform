import { existsSync } from "node:fs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { parseArgs } from "node:util";
import { ApiClient } from "@agent-platform/api-contracts";
import { configurableAgents } from "@agent-platform/domains";
import { conversationKey } from "@agent-platform/protocol";
import { PlatformStore } from "@agent-platform/store";
import { createMockConnector } from "../../backends/mock-connector/src/app.js";
import { createApplication } from "../../backends/server/src/app.js";
import { projectRoot, readConfig } from "../../backends/server/src/config.js";
import { temporaryDirectory, waitFor } from "../helpers.js";
import { compare, evaluate } from "./report.js";
import { scenarios } from "./scenarios.js";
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
      scenario: { type: "string", multiple: true },
      baseline: { type: "string" },
      output: { type: "string" },
      "with-mcp": { type: "boolean", default: false },
      tool: { type: "string", multiple: true },
      model: { type: "string" },
    },
  });
  if (values.list) {
    for (const scenario of scenarios) console.log(`${scenario.id}\t${scenario.agentId}`);
    return;
  }
  const selected =
    values.scenario?.map((id) => {
      const scenario = scenarios.find((entry) => entry.id === id);
      if (!scenario) throw new Error(`未知场景：${id}`);
      return scenario;
    }) ?? scenarios.filter((scenario) => scenario.basic);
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
                .map(({ agent }) => `agent-mcp:${agent.id}`),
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
    const digCatalog =
      report.withMcp && selected.some(({ research }) => research)
        ? await api.agentMcp("research.dig")
        : null;
    for (const scenario of selected) {
      const target = scenario.capability
        ? resolveTool(scenario.capability, scenario.agentId, mappings, catalog)
        : undefined;
      const missing = scenario.research
        ? [
            { id: scenario.agentId, tools: [scenario.research.discoveryTool], catalog },
            { id: "research.dig", tools: scenario.research.digTools, catalog: digCatalog },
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
        continue;
      }
      const conversationId = `regression-${scenario.id}-${crypto.randomUUID()}`;
      let seededSelfCount = 0;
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
      const message = await api.simulate({
        conversationId,
        userId: conversationId,
        nickname: "Regression",
        text: scenario.prompt,
        mentionBot: true,
      });
      const findRun = () => {
        const archived = active.store.archive
          .messages()
          .find(
            (item) =>
              !item.self &&
              item.message.messageId === message.messageId &&
              item.message.conversation.conversationId === conversationId,
          );
        return archived && active.store.runs.forMessage(archived.id);
      };
      await waitFor(() => findRun() !== undefined);
      await active.platform.idle();
      const run = findRun();
      if (!run) throw new Error("未找到回归 Run");
      const sent = active.store.deliveries
        .list()
        .some((entry) => entry.runId === run.id && entry.state === "sent");
      if (sent)
        await waitFor(
          () =>
            active.store.archive.messages(run.conversationKey).filter((item) => item.self).length >
            seededSelfCount,
        );
      const result = evaluate(
        scenario,
        run,
        active.store.executions.list(run.id),
        sent ? Math.round(performance.now() - started) : null,
        target && "id" in target ? target : undefined,
        guardEnabled,
      );
      const previous = baseline?.results.find(({ id }) => id === result.id);
      const sameConfig =
        baseline?.withMcp === report.withMcp &&
        previous?.guardEnabled === result.guardEnabled &&
        JSON.stringify(baseline.binding) === JSON.stringify(report.binding) &&
        JSON.stringify(previous?.target ?? null) === JSON.stringify(result.target);
      report.results.push({
        ...result,
        ...(previous ? { comparison: compare(result, previous, sameConfig) } : {}),
      });
      const cacheLabel =
        result.metrics.cacheHitRate === null
          ? "n/a"
          : `${(result.metrics.cacheHitRate * 100).toFixed(1)}%`;
      const tpsLabel =
        result.metrics.outputTokensPerSec === null
          ? "n/a"
          : `${result.metrics.outputTokensPerSec} tok/s`;
      console.log(
        `${result.passed ? "PASS" : "FAIL"} ${scenario.id}  TTFT=${result.metrics.firstModelTokenMs ?? "n/a"}ms  delivery=${result.metrics.deliveryMs ?? "n/a"}ms  cache=${cacheLabel}  ${tpsLabel}`,
      );
      for (const failure of result.failures) console.log(`  ${failure}`);
    }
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
        await rm(directory, { recursive: true, force: true });
      }
    }
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : "回归执行失败");
  process.exitCode = 1;
});
