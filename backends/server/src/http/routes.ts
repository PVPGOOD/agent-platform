import type { FastifyInstance } from "fastify";
import { createRouteContext, type RouteDependencies } from "./routes/shared.js";
import { registerSystemUpdateRoutes } from "./routes/system-updates.js";
import { registerProviderAgentRoutes } from "./routes/providers-agents.js";
import { registerIdentityRoutes } from "./routes/identities.js";
import { registerMemoryRoutes } from "./routes/memory.js";
import { registerUsageMaintenanceRoutes } from "./routes/usage-maintenance.js";
import { registerWorkbenchRoutes } from "./routes/workbench.js";
import { registerMcpRoutes } from "./routes/mcp.js";
import { registerKnowledgeRoutes } from "./routes/knowledge.js";

export type { RouteDependencies };

export function registerRoutes(app: FastifyInstance, dependencies: RouteDependencies): void {
  const ctx = createRouteContext(app, dependencies);

  registerSystemUpdateRoutes(ctx);
  registerProviderAgentRoutes(ctx);
  registerIdentityRoutes(ctx);
  registerMemoryRoutes(ctx);
  registerUsageMaintenanceRoutes(ctx);
  registerWorkbenchRoutes(ctx);
  registerMcpRoutes(ctx);
  registerKnowledgeRoutes(ctx);

  app.get("/api/v1/openapi.json", () => ({
    openapi: "3.1.0",
    info: { title: "Agent Platform API", version: "0.1.0" },
    paths: ctx.paths,
  }));
}
