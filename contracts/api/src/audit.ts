import { z } from "zod";

export const auditRangeSchema = z.enum(["1h", "24h", "7d", "30d"]);
export type AuditRange = z.infer<typeof auditRangeSchema>;

export const securityEventTypeSchema = z.enum([
  "owner.initialized",
  "login.success",
  "login.failure",
  "brute_force.detected",
  "password.changed",
  "logout",
  "api.unauthorized",
]);
export type SecurityEventType = z.infer<typeof securityEventTypeSchema>;

export const securitySeveritySchema = z.enum(["info", "warning", "critical"]);
export type SecuritySeverity = z.infer<typeof securitySeveritySchema>;

export const auditRouteStatSchema = z.object({
  method: z.string(),
  route: z.string(),
  count: z.number(),
  errorCount: z.number(),
  avgDurationMs: z.number(),
});

export const auditStatusBucketSchema = z.object({
  statusCode: z.number(),
  count: z.number(),
});

export const auditIpStatSchema = z.object({
  ip: z.string(),
  count: z.number(),
  errorCount: z.number(),
  unauthorizedCount: z.number(),
});

export const auditUserAgentStatSchema = z.object({
  userAgent: z.string(),
  count: z.number(),
  errorCount: z.number(),
});

export const auditStatsSchema = z.object({
  range: auditRangeSchema,
  since: z.string(),
  totalRequests: z.number(),
  okCount: z.number(),
  unauthorizedCount: z.number(),
  forbiddenCount: z.number(),
  clientErrorCount: z.number(),
  serverErrorCount: z.number(),
  avgDurationMs: z.number(),
  p95DurationMs: z.number(),
  maxDurationMs: z.number(),
  loginSuccessCount: z.number(),
  loginFailureCount: z.number(),
  bruteForceCount: z.number(),
  totalSecurityEvents: z.number(),
  topRoutes: z.array(auditRouteStatSchema),
  statusBuckets: z.array(auditStatusBucketSchema),
  topIps: z.array(auditIpStatSchema),
  topUserAgents: z.array(auditUserAgentStatSchema),
});
export type AuditStats = z.infer<typeof auditStatsSchema>;

export const auditRequestLogSchema = z.object({
  id: z.number(),
  ts: z.string(),
  method: z.string(),
  path: z.string(),
  route: z.string(),
  statusCode: z.number(),
  durationMs: z.number(),
  ip: z.string(),
  userAgent: z.string(),
  authMethod: z.string(),
  actor: z.string(),
  errorCode: z.string(),
});
export type AuditRequestLog = z.infer<typeof auditRequestLogSchema>;

export const securityEventSchema = z.object({
  id: z.string(),
  ts: z.string(),
  eventType: securityEventTypeSchema,
  severity: securitySeveritySchema,
  ip: z.string(),
  actor: z.string(),
  userAgent: z.string(),
  detail: z.string(),
  meta: z.record(z.string(), z.unknown()),
});
export type SecurityEventView = z.infer<typeof securityEventSchema>;
