import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";

export const projectRoot = fileURLToPath(new URL("../../../", import.meta.url));
const envSchema = z.object({
  HOST: z.string().default("127.0.0.1"),
  PORT: z.coerce.number().int().min(1).max(65535).default(3100),
  CONNECTOR_URL: z.url().default("ws://127.0.0.1:3101/ws"),
  CONNECTOR_TOKEN: z.string().default("local-development-only"),
  DATABASE_PATH: z.string().default(".data/platform.sqlite"),
  API_TOKEN: z.string().default(""),
});
export interface ServerConfig {
  host: string;
  port: number;
  connectorUrl: string;
  connectorToken: string;
  databasePath: string;
  apiToken: string;
  keyPath: string;
}
export function readConfig(): ServerConfig {
  const env = envSchema.parse(process.env);
  if (!["127.0.0.1", "localhost", "::1"].includes(env.HOST) && env.API_TOKEN.length < 24)
    throw new Error("Non-loopback HOST requires an API_TOKEN of at least 24 characters");
  const databasePath = resolve(projectRoot, env.DATABASE_PATH);
  return {
    host: env.HOST,
    port: env.PORT,
    connectorUrl: env.CONNECTOR_URL,
    connectorToken: env.CONNECTOR_TOKEN,
    databasePath,
    apiToken: env.API_TOKEN,
    keyPath: resolve(projectRoot, ".data/master.key"),
  };
}
