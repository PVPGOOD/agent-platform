import type { FastifyInstance } from "fastify";
import { createRouteContext, type RouteDependencies } from "./routes/shared.js";
import { registerAuthRoutes } from "./routes/auth.js";
import { registerAuditRoutes } from "./routes/audit.js";
import { registerWebhookRoutes } from "./routes/webhooks.js";
import { registerSystemUpdateRoutes } from "./routes/system-updates.js";
import { registerProviderAgentRoutes } from "./routes/providers-agents.js";
import { registerIdentityRoutes } from "./routes/identities.js";
import { registerMemoryRoutes } from "./routes/memory.js";
import { registerUsageRoutes } from "./routes/usage.js";
import { registerWorkbenchRoutes } from "./routes/workbench.js";
import { registerMcpRoutes } from "./routes/mcp.js";
import { registerKnowledgeRoutes } from "./routes/knowledge.js";
import { registerDataRoutes } from "./routes/data.js";
import { registerExtensionRoutes } from "./routes/extensions.js";
import { registerRegressionRoutes } from "./routes/regression.js";

export type { RouteDependencies };

export function registerRoutes(app: FastifyInstance, dependencies: RouteDependencies): void {
  const ctx = createRouteContext(app, dependencies);

  registerAuthRoutes(ctx);
  registerAuditRoutes(ctx);
  registerWebhookRoutes(ctx);
  registerSystemUpdateRoutes(ctx);
  registerProviderAgentRoutes(ctx);
  registerIdentityRoutes(ctx);
  registerMemoryRoutes(ctx);
  registerUsageRoutes(ctx);
  registerWorkbenchRoutes(ctx);
  registerMcpRoutes(ctx);
  registerKnowledgeRoutes(ctx);
  registerDataRoutes(ctx);
  registerExtensionRoutes(ctx);
  registerRegressionRoutes(ctx);

  app.get("/api/v1/openapi.json", () => ({
    openapi: "3.1.0",
    info: { title: "Agent Platform API", version: "0.1.0" },
    paths: ctx.paths,
  }));
}
