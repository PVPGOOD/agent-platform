import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, rm } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { promisify } from "node:util";
import { ApiClient } from "@agent-platform/api-contracts";
import { PlatformStore } from "@agent-platform/store";
import { buildInfo } from "../../deploy/build-info.js";
import { createApplication } from "../../backends/server/src/app.js";
import { projectRoot, readConfig } from "../../backends/server/src/config.js";
import { temporaryDirectory, waitFor } from "../helpers.js";
import { RegressionConnector, type RegressionTransport } from "./connector.js";

const runCommand = promisify(execFile);

export type RegressionSandboxMode = "auto" | "host" | "docker";

async function canUseDockerImage(image: string): Promise<boolean> {
  try {
    await runCommand("docker", ["image", "inspect", image], {
      timeout: 5_000,
      windowsHide: true,
    });
    return true;
  } catch {
    return false;
  }
}

/**
 * Mirrors production settings (model bindings, MCP servers, builtin/plugin configs,
 * agent-mcp assignments, extension state) into an isolated SQLite database
 * without copying any real conversation history or touching real chat groups.
 */
async function copyProductionConfiguration(
  sourcePath: string,
  destination: string,
  mcpEndpointIds: string[],
  hostWorkspaceDir: string,
  sandboxMode: RegressionSandboxMode,
): Promise<{ dockerEnabled: boolean }> {
  const source = new DatabaseSync(sourcePath, { readOnly: true });
  try {
    const isolated = new PlatformStore(destination);
    try {
      const configuration = source
        .prepare("SELECT data FROM settings WHERE key = 'configuration'")
        .get();
      if (!configuration) throw new Error("没有已保存的模型配置");
      isolated.settings.set("configuration", JSON.parse(String(configuration.data)));

      const endpoints = new Set(mcpEndpointIds.map((id) => `mcp:${id}`));
      const rows = source
        .prepare(
          "SELECT key, data FROM settings WHERE key LIKE 'mcp:%' OR key LIKE 'agent-mcp:%' OR key GLOB 'builtin-*:configuration' OR key LIKE 'mcp-plugin:%:config' OR key LIKE 'extensions:%'",
        )
        .all();
      let dockerEnabled = false;
      for (const row of rows) {
        const key = String(row.key);
        if (key.startsWith("mcp:") && !endpoints.has(key)) continue;
        const data = JSON.parse(String(row.data)) as Record<string, unknown>;
        if (key === "builtin-sandbox:configuration") {
          const enabled = data.enabled === true;
          const configuredMode = data.mode === "docker" ? "docker" : "host";
          const image =
            typeof data.image === "string" && data.image.trim()
              ? data.image.trim()
              : "agent-platform-sandbox:alpine";
          let effectiveMode: "docker" | "host" = configuredMode;
          if (enabled) {
            if (sandboxMode === "host") {
              effectiveMode = "host";
            } else if (sandboxMode === "auto" && configuredMode === "docker") {
              effectiveMode = (await canUseDockerImage(image)) ? "docker" : "host";
            }
          }
          data.mode = effectiveMode;
          data.workspaceDir = effectiveMode === "host" ? hostWorkspaceDir : "";
          dockerEnabled = enabled && effectiveMode === "docker";
        }
        isolated.settings.set(key, data);
      }
      return { dockerEnabled };
    } finally {
      isolated.close();
    }
  } finally {
    source.close();
  }
}

export async function withRegressionEnvironment<T>(
  transport: RegressionTransport,
  execute: (env: {
    application: Awaited<ReturnType<typeof createApplication>>;
    connector: RegressionConnector;
    databasePath: string;
    transport: RegressionTransport;
    api: ApiClient;
  }) => Promise<T>,
  options?: {
    /** Optional persistent SQLite path so Console can inspect native runs live & post-run. */
    databasePath?: string;
    /** Optional read-only source `.data` directory (for running regression from a git worktree). */
    sourceDataDir?: string;
    sandboxMode?: RegressionSandboxMode;
  },
): Promise<T> {
  const envFile = resolve(projectRoot, ".env");
  if (existsSync(envFile)) process.loadEnvFile(envFile);
  const config = readConfig();
  const sourceDataDir = options?.sourceDataDir?.trim()
    ? resolve(options.sourceDataDir.trim())
    : undefined;
  const sourceDatabasePath = sourceDataDir
    ? join(sourceDataDir, "platform.sqlite")
    : config.databasePath;
  const keyPath = sourceDataDir ? join(sourceDataDir, "master.key") : config.keyPath;
  if (!existsSync(keyPath)) throw new Error("找不到现有主密钥，请先在调试台保存模型配置");
  if (!existsSync(sourceDatabasePath)) throw new Error(`找不到源配置数据库：${sourceDatabasePath}`);
  const directory = await temporaryDirectory("regression");
  const persistentDb = Boolean(options?.databasePath);
  const databasePath = options?.databasePath
    ? resolve(options.databasePath)
    : join(directory, "platform.sqlite");
  if (persistentDb) await mkdir(dirname(databasePath), { recursive: true });
  const hostWorkspaceDir = join(directory, "workspace");
  await mkdir(hostWorkspaceDir, { recursive: true });
  const connectorToken = crypto.randomUUID();
  const apiToken = crypto.randomUUID();
  const mcpEndpoints = config.mcpEndpoints ?? {};
  let connector: RegressionConnector | undefined;
  let application: Awaited<ReturnType<typeof createApplication>> | undefined;
  let sandboxDockerNamespace: string | undefined;
  try {
    const { dockerEnabled } = await copyProductionConfiguration(
      sourceDatabasePath,
      databasePath,
      Object.keys(mcpEndpoints),
      hostWorkspaceDir,
      options?.sandboxMode ?? "auto",
    );
    if (dockerEnabled) {
      sandboxDockerNamespace = `agent-platform-regression-${crypto.randomUUID()}`;
    }
    connector = new RegressionConnector(
      join(directory, "connector.sqlite"),
      connectorToken,
      transport,
    );
    const connectorUrl = await connector.listen();
    application = await createApplication(
      {
        ...config,
        keyPath,
        build: buildInfo(projectRoot, true),
        connectorEndpoints: {},
        builtinMock: false,
        updateNoticeGroups: [],
        host: "127.0.0.1",
        port: 0,
        databasePath,
        apiToken,
        connectorToken,
        connectorUrl,
        mcpEndpoints,
        ...(sandboxDockerNamespace ? { sandboxDockerNamespace } : {}),
      },
      undefined,
      { officialDocsMcp: true },
    );
    // Regression defaults background memory organization OFF; memory scenarios opt in explicitly.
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
        if (persistentDb && existsSync(databasePath)) {
          // Strip copied settings (including encrypted provider/MCP credentials) while keeping
          // native runs, execution_nodes, messages, and deliveries intact for ExecutionInspector.
          try {
            const cleanup = new DatabaseSync(databasePath);
            try {
              cleanup.exec("DELETE FROM settings;");
              cleanup.exec("PRAGMA wal_checkpoint(TRUNCATE);");
            } finally {
              cleanup.close();
            }
          } catch {
            // Best-effort sanitization on shutdown.
          }
        }
        if (sandboxDockerNamespace) {
          const cmdOptions = { timeout: 15_000, windowsHide: true };
          await runCommand("docker", ["rm", "-f", sandboxDockerNamespace], cmdOptions).catch(
            () => {},
          );
          await runCommand("docker", ["volume", "rm", sandboxDockerNamespace], cmdOptions).catch(
            () => {},
          );
        }
        await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
      }
    }
  }
}
