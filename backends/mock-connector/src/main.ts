import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createMockConnector } from "./app.js";

const root = fileURLToPath(new URL("../../../", import.meta.url));
try {
  process.loadEnvFile(resolve(root, ".env"));
} catch (error) {
  if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
}
const port = Number(process.env.MOCK_CONNECTOR_PORT ?? 3101);
if (!Number.isInteger(port) || port < 1 || port > 65535)
  throw new Error("Invalid MOCK_CONNECTOR_PORT");
const app = createMockConnector({
  databasePath: resolve(root, ".data/mock-connector.sqlite"),
  token: process.env.CONNECTOR_TOKEN ?? "local-development-only",
});
await app.listen({ host: "127.0.0.1", port });
console.log(`Mock connector: ws://127.0.0.1:${port}/ws`);
for (const signal of ["SIGINT", "SIGTERM"] as const)
  process.once(signal, () => {
    void app.close();
  });
