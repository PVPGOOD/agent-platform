import {
  authChangePasswordResultSchema,
  authChangePasswordSchema,
  authLoginSchema,
  authLogoutResultSchema,
  authSessionSchema,
  authSettingsSchema,
  authSettingsUpdateSchema,
  authSetupSchema,
} from "@agent-platform/api-contracts";
import type { RouteContext } from "./shared.js";

export function registerAuthRoutes(ctx: RouteContext): void {
  const { app, deps } = ctx;
  const { auth } = deps;

  app.get("/api/v1/auth/session", async (request) => {
    return authSessionSchema.parse(auth.sessionView(request.authPrincipal));
  });

  app.post("/api/v1/auth/setup", async (request, reply) => {
    const input = authSetupSchema.parse(request.body);
    const result = await auth.setupOwner(request, reply, input);
    return authSessionSchema.parse(result);
  });

  app.post("/api/v1/auth/login", async (request, reply) => {
    const input = authLoginSchema.parse(request.body);
    const result = await auth.login(request, reply, input);
    return authSessionSchema.parse(result);
  });

  app.post("/api/v1/auth/logout", async (request, reply) => {
    await auth.logout(request, reply);
    return authLogoutResultSchema.parse({ ok: true as const });
  });

  app.post("/api/v1/auth/password", async (request, reply) => {
    const input = authChangePasswordSchema.parse(request.body);
    await auth.changePassword(request, reply, input);
    return authChangePasswordResultSchema.parse({ ok: true as const });
  });

  app.get("/api/v1/auth/settings", async () => {
    return authSettingsSchema.parse(auth.getSettings());
  });

  app.put("/api/v1/auth/settings", async (request) => {
    const input = authSettingsUpdateSchema.parse(request.body);
    return authSettingsSchema.parse(auth.setPublicOrigins(input.publicOrigins));
  });
}
