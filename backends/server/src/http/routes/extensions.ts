import {
  extensionPackSchema,
  extensionPackStatusSchema,
  extensionSettingsPatchSchema,
  extensionsOverviewSchema,
  skillsCatalogSchema,
} from "@agent-platform/api-contracts";
import type { RouteContext } from "./shared.js";

export function registerExtensionRoutes({ route, id, deps: { extensions } }: RouteContext): void {
  route("GET", "/extensions", extensionsOverviewSchema, () => extensions.overview());

  route(
    "PATCH",
    "/extensions/settings",
    extensionsOverviewSchema,
    (request) => extensions.patchSettings(extensionSettingsPatchSchema.parse(request.body)),
    extensionSettingsPatchSchema,
  );

  route("POST", "/extensions/:id/check", extensionPackStatusSchema, (request) =>
    extensions.check(extensionPackSchema.parse(id(request))),
  );

  route("POST", "/extensions/:id/download", extensionPackStatusSchema, (request) =>
    extensions.download(extensionPackSchema.parse(id(request))),
  );

  route("POST", "/extensions/:id/apply", extensionPackStatusSchema, async (request) => {
    const pack = extensionPackSchema.parse(id(request));
    const status = extensions.apply(pack);
    if (pack === "mcp") {
      await extensions.reloadMcpPlugins();
      return extensions.healthCheck("mcp");
    }
    return status;
  });

  route("POST", "/extensions/:id/rollback", extensionPackStatusSchema, async (request) => {
    const pack = extensionPackSchema.parse(id(request));
    const status = extensions.rollback(pack);
    if (pack === "mcp") {
      await extensions.reloadMcpPlugins();
    }
    return status;
  });

  route("POST", "/extensions/:id/health", extensionPackStatusSchema, (request) =>
    extensions.healthCheck(extensionPackSchema.parse(id(request))),
  );

  route("GET", "/skills", skillsCatalogSchema, () => extensions.skillsCatalog());
}
