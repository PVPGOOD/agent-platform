import { resolve } from "node:path";
import { readFile } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import { getCACertificates, setDefaultCACertificates } from "node:tls";
import { buildInfoSchema } from "@agent-platform/api-contracts";
import { createApplication } from "./app.js";
import { projectRoot, readConfig } from "./config.js";
import { managedUpdates } from "./updates.js";

const updateDirectory = process.connected ? process.env.AGENT_UPDATE_DIRECTORY : undefined;
if (!updateDirectory) {
  try {
    process.loadEnvFile(resolve(projectRoot, ".env"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}
// Provider HTTPS calls use the platform's trusted roots as well as Node's existing CA bundle.
setDefaultCACertificates([
  ...new Set([...getCACertificates("default"), ...getCACertificates("system")]),
]);
const config = readConfig();
config.build = buildInfoSchema.parse(
  import.meta.url.endsWith(".ts")
    ? (await import(new URL("../../../deploy/build-info.ts", import.meta.url).href)).buildInfo(
        projectRoot,
        true,
      )
    : JSON.parse(await readFile(new URL("./build-info.json", import.meta.url), "utf8")),
);
const processLock = updateDirectory
  ? new DatabaseSync(resolve(updateDirectory, "platform-process.sqlite"))
  : undefined;
// The updater takes the same lock before restoring a backup after a crash.
processLock?.exec("PRAGMA busy_timeout=10000; BEGIN IMMEDIATE");
const version = updateDirectory
  ? (await readFile(resolve(projectRoot, "VERSION"), "utf8")).trim()
  : undefined;
const application = await createApplication(
  config,
  updateDirectory && version
    ? {
        updates: managedUpdates(updateDirectory, version),
        trial: process.env.AGENT_UPDATE_TRIAL === "1",
      }
    : undefined,
);
const { app, connector } = application;
let closing = false;
const shutdown = async () => {
  if (closing) return;
  closing = true;
  connector.stop();
  await app.close();
  processLock?.close();
  if (process.connected) process.disconnect();
};
for (const signal of ["SIGINT", "SIGTERM", "disconnect"] as const)
  process.once(signal, () => void shutdown());
await app.listen({ host: config.host, port: config.port });
console.log(`Agent Platform: http://${config.host}:${config.port}`);
if (updateDirectory && version) {
  process.on("message", (message: { type?: string }) => {
    if (message.type === "activate" && !closing) application.activate(version);
    if (message.type === "stop") void shutdown();
    if (message.type === "stop-if-idle" && !closing) {
      void application.readyForUpdate().then((ready) => {
        if (ready) void shutdown();
        else if (!closing) process.send?.({ type: "busy" });
      });
    }
  });
  const health = await app.inject({
    url: "/api/v1/health",
    headers: {
      host: "localhost",
      ...(config.apiToken ? { authorization: `Bearer ${config.apiToken}` } : {}),
    },
  });
  if (health.statusCode !== 200 || !health.json().ok) await shutdown();
  else process.send?.({ type: "ready", version });
}
