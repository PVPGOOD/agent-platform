import { z } from "zod";
import {
  agentBindingSchema,
  agentViewSchema,
  modelCreateSchema,
  modelPatchSchema,
  modelViewSchema,
  providerCreateSchema,
  providerDeleteResultSchema,
  providerDeleteSchema,
  providerPatchSchema,
  providerProbeResultSchema,
  providerProbeSchema,
  providerRefreshResultSchema,
  providerRefreshSchema,
  providerTestResultSchema,
  openRouterUpstreamsSchema,
  providerTestSchema,
  providerViewSchema,
  resetDefaultsRequestSchema,
  resetDefaultsResultSchema,
  revealedSecretSchema,
} from "@agent-platform/api-contracts";
import type { RouteContext } from "./shared.js";

export function registerProviderAgentRoutes(ctx: RouteContext): void {
  const { route, id, deps } = ctx;
  const { configuration, agentMcp, builtinMcps } = deps;

  route("GET", "/providers", z.array(providerViewSchema), () => configuration.providers());
  route(
    "POST",
    "/providers/probe",
    providerProbeResultSchema,
    (request) => configuration.probeProvider(providerProbeSchema.parse(request.body)),
    providerProbeSchema,
  );
  route(
    "POST",
    "/providers",
    providerViewSchema,
    (request) => configuration.createProvider(request.body),
    providerCreateSchema,
  );
  route(
    "PATCH",
    "/providers/:id",
    providerViewSchema,
    (request) => configuration.patchProvider(id(request), request.body),
    providerPatchSchema,
  );
  route(
    "DELETE",
    "/providers/:id",
    providerDeleteResultSchema,
    (request) => configuration.deleteProvider(id(request), request.body),
    providerDeleteSchema,
  );
  route("POST", "/providers/:id/check-key", providerProbeResultSchema, (request) =>
    configuration.checkProviderKey(id(request)),
  );
  route("POST", "/providers/:id/reveal-key", revealedSecretSchema, (request) =>
    configuration.revealProviderKey(id(request)),
  );
  route(
    "POST",
    "/providers/:id/test",
    providerTestResultSchema,
    (request) =>
      configuration.testProvider(id(request), providerTestSchema.parse(request.body).remoteModelId),
    providerTestSchema,
  );
  route(
    "POST",
    "/providers/:id/models/refresh",
    providerRefreshResultSchema,
    (request) =>
      configuration.refreshProviderModels(
        id(request),
        providerRefreshSchema.parse(request.body).revision,
      ),
    providerRefreshSchema,
  );
  route(
    "POST",
    "/providers/:id/upstreams",
    openRouterUpstreamsSchema,
    (request) =>
      configuration.upstreams(id(request), providerTestSchema.parse(request.body).remoteModelId),
    providerTestSchema,
  );
  route("GET", "/models", z.array(modelViewSchema), () => configuration.models());
  route(
    "POST",
    "/models",
    modelViewSchema,
    (request) => configuration.createModel(request.body),
    modelCreateSchema,
  );
  route(
    "PATCH",
    "/models/:id",
    modelViewSchema,
    (request) => configuration.patchModel(id(request), request.body),
    modelPatchSchema,
  );
  route("GET", "/agents", z.array(agentViewSchema), () => configuration.agents());
  route(
    "PUT",
    "/agents/:id/model-binding",
    agentViewSchema,
    (request) => configuration.bind(id(request), request.body),
    agentBindingSchema,
  );
  route(
    "POST",
    "/configuration/reset-defaults",
    resetDefaultsResultSchema,
    (request) => {
      const { scope } = resetDefaultsRequestSchema.parse(request.body);
      if (scope === "persona") {
        return { scope, agents: configuration.resetDefaults("persona") };
      }
      if (scope === "agents") {
        return { scope, agents: configuration.resetDefaults("agents") };
      }
      if (scope === "mcp") {
        agentMcp.resetDefaults();
        builtinMcps.resetDefaults();
        return { scope, agents: configuration.agents() };
      }
      const agents = configuration.resetDefaults("all");
      agentMcp.resetDefaults();
      builtinMcps.resetDefaults();
      return { scope, agents };
    },
    resetDefaultsRequestSchema,
  );
}
