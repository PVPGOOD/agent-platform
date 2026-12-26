import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { promisify } from "node:util";
import { ApiClient } from "@agent-platform/api-contracts";
import { PlatformStore } from "@agent-platform/store";
import { buildInfo } from "../../deploy/build-info.js";
import { createApplication } from "../../backends/server/src/app.js";
import { projectRoot, readConfig } from "../../backends/server/src/config.js";
import { temporaryDirectory, waitFor } from "../helpers.js";
import { createRegressionConnector, type Transport } from "./transport.js";

const runCommand = promisify(execFile);

function copyConfiguration(
  sourcePath: string,
  destination: string,
  mcpEndpointIds: string[],
  withMcp: boolean,
) {
  const source = new DatabaseSync(sourcePath, { readOnly: true });
  try {
    const isolated = new PlatformStore(destination);
    try {
      const configuration = source
        .prepare("SELECT data FROM settings WHERE key = 'configuration'")
        .get();
      if (!configuration) throw new Error("没有已保存的模型配置");
      isolated.settings.set("configuration", JSON.parse(String(configuration.data)));
      if (!withMcp) return false;

      const endpoints = new Set(mcpEndpointIds.map((id) => `mcp:${id}`));
      const mcpRows = source
        .prepare(
          "SELECT key, data FROM settings WHERE key LIKE 'mcp:%' OR key LIKE 'agent-mcp:%' OR key GLOB 'builtin-*:configuration' OR key LIKE 'mcp-plugin:%:config'",
        )
        .all();
      let dockerEnabled = false;
      for (const row of mcpRows) {
        const key = String(row.key);
        if (key.startsWith("mcp:") && !endpoints.has(key)) continue;
        const data = JSON.parse(String(row.data));
        if (key === "builtin-sandbox:configuration") {
          data.workspaceDir = "";
          dockerEnabled = data.enabled === true && data.mode === "docker";
        }
        isolated.settings.set(key, data);
      }
      return dockerEnabled;
    } finally {
      isolated.close();
    }
  } finally {
    source.close();
  }
}

export async function withRegressionEnvironment<T>(
  transport: Transport,
  withMcp: boolean,
  execute: (env: {
    application: Awaited<ReturnType<typeof createApplication>>;
    connector: ReturnType<typeof createRegressionConnector>;
    databasePath: string;
    transport: Transport;
    api: ApiClient;
  }) => Promise<T>,
): Promise<T> {
  const env = resolve(projectRoot, ".env");
  if (existsSync(env)) process.loadEnvFile(env);
  const config = readConfig();
  if (!existsSync(config.keyPath)) throw new Error("找不到现有主密钥，请先在调试台保存模型配置");
  const directory = await temporaryDirectory("regression");
  const databasePath = join(directory, "platform.sqlite");
  const connectorToken = crypto.randomUUID();
  const apiToken = crypto.randomUUID();
  const mcpEndpoints = withMcp ? (config.mcpEndpoints ?? {}) : {};
  let connector: ReturnType<typeof createRegressionConnector> | undefined;
  let application: Awaited<ReturnType<typeof createApplication>> | undefined;
  let sandboxDockerNamespace: string | undefined;
  try {
    if (copyConfiguration(config.databasePath, databasePath, Object.keys(mcpEndpoints), withMcp))
      sandboxDockerNamespace = `agent-platform-regression-${crypto.randomUUID()}`;
    connector = createRegressionConnector(
      join(directory, "connector.sqlite"),
      connectorToken,
      transport,
    );
    await connector.listen({ host: "127.0.0.1", port: 0 });
    const address = connector.server.address();
    if (!address || typeof address === "string") throw new Error("回归连接器没有监听地址");
    application = await createApplication(
      {
        ...config,
        build: buildInfo(projectRoot, true),
        connectorEndpoints: {},
        builtinMock: false,
        updateNoticeGroups: [],
        host: "127.0.0.1",
        port: 0,
        databasePath,
        apiToken,
        connectorToken,
        connectorUrl: `ws://127.0.0.1:${address.port}/ws`,
        mcpEndpoints,
        ...(sandboxDockerNamespace ? { sandboxDockerNamespace } : {}),
      },
      undefined,
      { officialDocsMcp: withMcp },
    );
    // Regression harness defaults background memory organization OFF; memory scenarios opt in explicitly.
    application.platform.setMemoryOrganizationEnabled(false);
    const addressUrl = await application.app.listen({ host: "127.0.0.1", port: 0 });
    const manager = application.connector;
    await waitFor(() => {
      const connectorId = manager.status().connectorId;
      return !!connectorId && manager.ready(connectorId);
    });
    return await execute({
      application,
      connector,
      databasePath,
      transport,
      api: new ApiClient(`${addressUrl}/api/v1`, apiToken),
    });
  } finally {
    try {
      await application?.app.close();
    } finally {
      try {
        await connector?.close();
      } finally {
        if (sandboxDockerNamespace) {
          // These names are unique to this run. Docker may be absent or the sandbox unused.
          const options = { timeout: 15_000, windowsHide: true };
          await runCommand("docker", ["rm", "-f", sandboxDockerNamespace], options).catch(() => {});
          await runCommand("docker", ["volume", "rm", sandboxDockerNamespace], options).catch(
            () => {},
          );
        }
        await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
      }
    }
  }
}
