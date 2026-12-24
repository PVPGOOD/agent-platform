import { z } from "zod";
import {
  auditRangeSchema,
  auditRequestLogSchema,
  auditStatsSchema,
  securityEventSchema,
  securityEventTypeSchema,
} from "@agent-platform/api-contracts";
import type { RouteContext } from "./shared.js";

export function registerAuditRoutes(ctx: RouteContext): void {
  const { route, deps } = ctx;
  const { store } = deps;

  route(
    "GET",
    "/audit/stats",
    auditStatsSchema,
    (request) => {
      const q = z.object({ range: auditRangeSchema.optional() }).parse(request.query);
      return store.audit.stats(q.range ?? "24h");
    },
    undefined,
    z.object({ range: auditRangeSchema.optional() }),
  );

  route(
    "GET",
    "/audit/requests",
    z.array(auditRequestLogSchema),
    (request) => {
      const q = z
        .object({
          limit: z.coerce.number().int().min(1).max(200).optional(),
          statusGroup: z.enum(["all", "2xx", "4xx", "5xx", "401"]).optional(),
          search: z.string().max(128).optional(),
        })
        .parse(request.query);
      return store.audit.recentRequests({
        ...(q.limit ? { limit: q.limit } : {}),
        ...(q.statusGroup ? { statusGroup: q.statusGroup } : {}),
        ...(q.search ? { search: q.search } : {}),
      });
    },
    undefined,
    z.object({
      limit: z.coerce.number().int().min(1).max(200).optional(),
      statusGroup: z.enum(["all", "2xx", "4xx", "5xx", "401"]).optional(),
      search: z.string().max(128).optional(),
    }),
  );

  route(
    "GET",
    "/audit/security-events",
    z.array(securityEventSchema),
    (request) => {
      const q = z
        .object({
          limit: z.coerce.number().int().min(1).max(200).optional(),
          eventType: securityEventTypeSchema.optional(),
        })
        .parse(request.query);
      return store.audit.recentSecurityEvents({
        ...(q.limit ? { limit: q.limit } : {}),
        ...(q.eventType ? { eventType: q.eventType } : {}),
      });
    },
    undefined,
    z.object({
      limit: z.coerce.number().int().min(1).max(200).optional(),
      eventType: securityEventTypeSchema.optional(),
    }),
  );
}
