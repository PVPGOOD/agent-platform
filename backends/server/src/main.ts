import { resolve } from "node:path";
import { getCACertificates, setDefaultCACertificates } from "node:tls";
import { createApplication } from "./app.js";
import { projectRoot, readConfig } from "./config.js";

try {
  process.loadEnvFile(resolve(projectRoot, ".env"));
} catch (error) {
  if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
}
// Provider HTTPS calls use the platform's trusted roots as well as Node's existing CA bundle.
setDefaultCACertificates([
  ...new Set([...getCACertificates("default"), ...getCACertificates("system")]),
]);
const config = readConfig();
const { app } = await createApplication(config);
await app.listen({ host: config.host, port: config.port });
console.log(`Agent Platform: http://${config.host}:${config.port}`);
for (const signal of ["SIGINT", "SIGTERM"] as const)
  process.once(signal, () => {
    void app.close();
  });
