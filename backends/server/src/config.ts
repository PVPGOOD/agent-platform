import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import type { BuildInfo } from "@agent-platform/api-contracts";

export const projectRoot = fileURLToPath(new URL("../../../", import.meta.url));
const envSchema = z.object({
  HOST: z.string().default("127.0.0.1"),
  PORT: z.coerce.number().int().min(1).max(65535).default(3100),
  CONNECTOR_URL: z.url().default("ws://127.0.0.1:3101/ws"),
  CONNECTOR_TOKEN: z.string().default("local-development-only"),
  CONNECTOR_ENDPOINTS: z.string().default("{}"),
  DATABASE_PATH: z.string().default(".data/platform.sqlite"),
  API_TOKEN: z.string().default(""),
  BETTER_AUTH_SECRET: z.string().default(""),
  PUBLIC_ORIGINS: z.string().default(""),
  SESSION_TTL_DAYS: z.coerce.number().int().min(1).max(90).default(14),
  MCP_ENDPOINTS: z.string().default("{}"),
  BUILTIN_MOCK_CONNECTOR: z.string().default("1"),
  AGENT_UPDATE_NOTICE_GROUPS: z.string().default("[]"),
  EXTENSIONS_REPO: z.string().default("PVPGOOD/agent-platform-extensions"),
  EXTENSIONS_PUBLIC_KEY: z.string().default(""),
  EXTENSIONS_SKILLS_DIR: z.string().default(""),
  EXTENSIONS_MCP_CATALOG: z.string().default(""),
  EXTENSIONS_AUTO_CHECK: z.string().default("1"),
});
const groupId = z.string().trim().min(1).max(128);
export const noticeGroupsSchema = z
  .array(
    z.strictObject({
      connectorId: groupId,
      platform: groupId,
      conversationId: groupId,
    }),
  )
  .max(32);
export type NoticeGroup = z.infer<typeof noticeGroupsSchema>[number];
const connectorEndpointsSchema = z.record(
  z.string().trim().min(1).max(80),
  z.strictObject({
    url: z.url({ protocol: /^wss?$/ }),
    token: z.string().min(1),
  }),
);
export type ConnectorEndpoint = z.infer<typeof connectorEndpointsSchema>[string];
export const mcpEndpointsSchema = z
  .record(
    z.string().regex(/^[a-z][a-z0-9_-]{0,31}$/),
    z
      .url()
      .max(512)
      .refine((value) => {
        const url = new URL(value);
        return (
          !url.username &&
          !url.password &&
          !url.search &&
          !url.hash &&
          (url.protocol === "https:" ||
            (url.protocol === "http:" && ["127.0.0.1", "[::1]"].includes(url.hostname)))
        );
      }),
  )
  .refine((value) => Object.keys(value).length <= 8);
export interface ServerConfig {
  build?: BuildInfo;
  host: string;
  port: number;
  connectorUrl: string;
  connectorToken: string;
  connectorEndpoints?: Record<string, ConnectorEndpoint>;
  databasePath: string;
  apiToken: string;
  betterAuthSecret?: string;
  publicOrigins?: string[];
  sessionTtlDays?: number;
  keyPath: string;
  mcpEndpoints?: Record<string, string>;
  builtinMock?: boolean;
  sandboxDockerNamespace?: string;
  updateNoticeGroups?: NoticeGroup[];
  extensionsRepo?: string;
  extensionsPublicKey?: string;
  extensionsSkillsDir?: string;
  extensionsMcpCatalog?: string;
  extensionsAutoCheck?: boolean;
}
export function assertApiAccessConfig(host: string, apiToken: string): void {
  if (!["127.0.0.1", "localhost", "::1"].includes(host) && apiToken.trim().length < 24)
    throw new Error("Non-loopback HOST requires an API_TOKEN of at least 24 characters");
}

export function readConfig(): ServerConfig {
  const env = envSchema.parse(process.env);
  assertApiAccessConfig(env.HOST, env.API_TOKEN);
  const databasePath = resolve(projectRoot, env.DATABASE_PATH);
  return {
    host: env.HOST,
    port: env.PORT,
    connectorUrl: env.CONNECTOR_URL,
    connectorToken: env.CONNECTOR_TOKEN,
    connectorEndpoints: connectorEndpointsSchema.parse(JSON.parse(env.CONNECTOR_ENDPOINTS)),
    databasePath,
    apiToken: env.API_TOKEN,
    ...(env.BETTER_AUTH_SECRET.trim() ? { betterAuthSecret: env.BETTER_AUTH_SECRET.trim() } : {}),
    publicOrigins: env.PUBLIC_ORIGINS.split(",")
      .map((item) => item.trim())
      .filter(Boolean)
      .map((raw) => {
        const parsed = new URL(raw);
        if (!["http:", "https:"].includes(parsed.protocol)) {
          throw new Error(`PUBLIC_ORIGINS only allows http/https origins: ${raw}`);
        }
        return parsed.origin;
      }),
    sessionTtlDays: env.SESSION_TTL_DAYS,
    keyPath: resolve(
      process.env.AGENT_PLATFORM_DATA_DIR ?? resolve(projectRoot, ".data"),
      "master.key",
    ),
    mcpEndpoints: mcpEndpointsSchema.parse(JSON.parse(env.MCP_ENDPOINTS)),
    updateNoticeGroups: noticeGroupsSchema.parse(JSON.parse(env.AGENT_UPDATE_NOTICE_GROUPS)),
    builtinMock: !["0", "false", "off", "no"].includes(
      env.BUILTIN_MOCK_CONNECTOR.trim().toLowerCase(),
    ),
    ...(env.EXTENSIONS_REPO.trim() ? { extensionsRepo: env.EXTENSIONS_REPO.trim() } : {}),
    ...(env.EXTENSIONS_PUBLIC_KEY.trim()
      ? { extensionsPublicKey: env.EXTENSIONS_PUBLIC_KEY.trim() }
      : {}),
    ...(env.EXTENSIONS_SKILLS_DIR.trim()
      ? { extensionsSkillsDir: resolve(projectRoot, env.EXTENSIONS_SKILLS_DIR.trim()) }
      : {}),
    ...(env.EXTENSIONS_MCP_CATALOG.trim()
      ? { extensionsMcpCatalog: resolve(projectRoot, env.EXTENSIONS_MCP_CATALOG.trim()) }
      : {}),
    extensionsAutoCheck: ["1", "true", "on", "yes"].includes(
      env.EXTENSIONS_AUTO_CHECK.trim().toLowerCase(),
    ),
  };
}
