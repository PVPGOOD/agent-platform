import { randomUUID } from "node:crypto";
import type { StoreDatabase } from "./database.js";

export type SecurityEventType =
  | "owner.initialized"
  | "login.success"
  | "login.failure"
  | "brute_force.detected"
  | "password.changed"
  | "logout"
  | "api.unauthorized";

export type SecuritySeverity = "info" | "warning" | "critical";

export interface ApiRequestLogInput {
  method: string;
  path: string;
  route: string;
  statusCode: number;
  durationMs: number;
  ip?: string;
  userAgent?: string;
  authMethod?: string;
  actor?: string;
  errorCode?: string;
}

export interface ApiRequestLogRecord {
  id: number;
  ts: string;
  method: string;
  path: string;
  route: string;
  statusCode: number;
  durationMs: number;
  ip: string;
  userAgent: string;
  authMethod: string;
  actor: string;
  errorCode: string;
}

export interface SecurityEventInput {
  eventType: SecurityEventType;
  severity: SecuritySeverity;
  ip?: string;
  actor?: string;
  userAgent?: string;
  detail: string;
  meta?: Record<string, unknown>;
}

export interface SecurityEventRecord {
  id: string;
  ts: string;
  eventType: SecurityEventType;
  severity: SecuritySeverity;
  ip: string;
  actor: string;
  userAgent: string;
  detail: string;
  meta: Record<string, unknown>;
}

export type AuditRange = "1h" | "24h" | "7d" | "30d";

function rangeStartIso(range: AuditRange): string {
  const now = Date.now();
  const ms =
    range === "1h"
      ? 3600_000
      : range === "24h"
        ? 24 * 3600_000
        : range === "7d"
          ? 7 * 24 * 3600_000
          : 30 * 24 * 3600_000;
  return new Date(now - ms).toISOString();
}

export class AuditRepository {
  private writesSincePrune = 0;

  constructor(private readonly db: StoreDatabase) {}

  recordRequest(input: ApiRequestLogInput): void {
    const ts = new Date().toISOString();
    this.db.sql
      .prepare(
        `INSERT INTO audit_api_requests
          (ts, method, path, route, status_code, duration_ms, ip, user_agent, auth_method, actor, error_code)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        ts,
        input.method.slice(0, 16),
        input.path.slice(0, 512),
        input.route.slice(0, 256),
        Math.trunc(input.statusCode),
        Math.round(input.durationMs * 100) / 100,
        (input.ip ?? "").slice(0, 128),
        (input.userAgent ?? "").slice(0, 256),
        (input.authMethod ?? "anonymous").slice(0, 32),
        (input.actor ?? "").slice(0, 128),
        (input.errorCode ?? "").slice(0, 64),
      );
    this.writesSincePrune += 1;
    if (this.writesSincePrune >= 500) {
      this.writesSincePrune = 0;
      this.pruneOlderThan(30);
    }
  }

  recordSecurityEvent(input: SecurityEventInput): SecurityEventRecord {
    const id = randomUUID();
    const ts = new Date().toISOString();
    const meta = input.meta ?? {};
    this.db.sql
      .prepare(
        `INSERT INTO security_events
          (id, ts, event_type, severity, ip, actor, user_agent, detail, meta)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        ts,
        input.eventType,
        input.severity,
        (input.ip ?? "").slice(0, 128),
        (input.actor ?? "").slice(0, 128),
        (input.userAgent ?? "").slice(0, 256),
        input.detail.slice(0, 1024),
        JSON.stringify(meta),
      );
    return {
      id,
      ts,
      eventType: input.eventType,
      severity: input.severity,
      ip: input.ip ?? "",
      actor: input.actor ?? "",
      userAgent: input.userAgent ?? "",
      detail: input.detail,
      meta,
    };
  }

  countRecentFailedLogins(ip: string, windowSec: number): number {
    const since = new Date(Date.now() - Math.max(10, windowSec) * 1000).toISOString();
    const row = this.db.sql
      .prepare(
        `SELECT COUNT(*) AS count FROM security_events
         WHERE event_type = 'login.failure' AND ip = ? AND ts >= ?`,
      )
      .get(ip, since) as { count: number } | undefined;
    return Number(row?.count ?? 0);
  }

  hasRecentBruteForceAlert(ip: string, windowSec: number): boolean {
    const since = new Date(Date.now() - Math.max(10, windowSec) * 1000).toISOString();
    const row = this.db.sql
      .prepare(
        `SELECT 1 AS ok FROM security_events
         WHERE event_type = 'brute_force.detected' AND ip = ? AND ts >= ? LIMIT 1`,
      )
      .get(ip, since);
    return Boolean(row);
  }

  stats(range: AuditRange = "24h") {
    const since = rangeStartIso(range);
    const summary = this.db.sql
      .prepare(
        `SELECT
           COUNT(*) AS total,
           SUM(CASE WHEN status_code >= 200 AND status_code < 400 THEN 1 ELSE 0 END) AS okCount,
           SUM(CASE WHEN status_code = 401 THEN 1 ELSE 0 END) AS unauthorizedCount,
           SUM(CASE WHEN status_code = 403 THEN 1 ELSE 0 END) AS forbiddenCount,
           SUM(CASE WHEN status_code >= 400 AND status_code < 500 THEN 1 ELSE 0 END) AS clientErrorCount,
           SUM(CASE WHEN status_code >= 500 THEN 1 ELSE 0 END) AS serverErrorCount,
           AVG(duration_ms) AS avgDurationMs,
           MAX(duration_ms) AS maxDurationMs
         FROM audit_api_requests
         WHERE ts >= ?`,
      )
      .get(since) as Record<string, number | null> | undefined;

    const durations = this.db.sql
      .prepare(
        `SELECT duration_ms FROM audit_api_requests
         WHERE ts >= ? ORDER BY duration_ms ASC LIMIT 5000`,
      )
      .all(since) as Array<{ duration_ms: number }>;
    const p95DurationMs =
      durations.length > 0
        ? durations[Math.min(durations.length - 1, Math.floor(durations.length * 0.95))]!
            .duration_ms
        : 0;

    const topRoutes = this.db.sql
      .prepare(
        `SELECT
           method,
           route,
           COUNT(*) AS count,
           SUM(CASE WHEN status_code >= 400 THEN 1 ELSE 0 END) AS errorCount,
           AVG(duration_ms) AS avgDurationMs
         FROM audit_api_requests
         WHERE ts >= ?
         GROUP BY method, route
         ORDER BY count DESC
         LIMIT 20`,
      )
      .all(since) as Array<{
      method: string;
      route: string;
      count: number;
      errorCount: number;
      avgDurationMs: number;
    }>;

    const statusBuckets = this.db.sql
      .prepare(
        `SELECT status_code AS statusCode, COUNT(*) AS count
         FROM audit_api_requests
         WHERE ts >= ?
         GROUP BY status_code
         ORDER BY count DESC
         LIMIT 15`,
      )
      .all(since) as Array<{ statusCode: number; count: number }>;

    const topIps = this.db.sql
      .prepare(
        `SELECT
           CASE WHEN ip = '' THEN 'unknown' ELSE ip END AS ip,
           COUNT(*) AS count,
           SUM(CASE WHEN status_code >= 400 THEN 1 ELSE 0 END) AS errorCount,
           SUM(CASE WHEN status_code = 401 OR status_code = 403 THEN 1 ELSE 0 END) AS unauthorizedCount
         FROM audit_api_requests
         WHERE ts >= ?
         GROUP BY CASE WHEN ip = '' THEN 'unknown' ELSE ip END
         ORDER BY count DESC
         LIMIT 20`,
      )
      .all(since) as Array<{
      ip: string;
      count: number;
      errorCount: number;
      unauthorizedCount: number;
    }>;

    const topUserAgents = this.db.sql
      .prepare(
        `SELECT
           CASE WHEN user_agent = '' THEN 'unknown' ELSE user_agent END AS userAgent,
           COUNT(*) AS count,
           SUM(CASE WHEN status_code >= 400 THEN 1 ELSE 0 END) AS errorCount
         FROM audit_api_requests
         WHERE ts >= ?
         GROUP BY CASE WHEN user_agent = '' THEN 'unknown' ELSE user_agent END
         ORDER BY count DESC
         LIMIT 20`,
      )
      .all(since) as Array<{
      userAgent: string;
      count: number;
      errorCount: number;
    }>;

    const securitySummary = this.db.sql
      .prepare(
        `SELECT
           SUM(CASE WHEN event_type = 'login.success' THEN 1 ELSE 0 END) AS loginSuccessCount,
           SUM(CASE WHEN event_type = 'login.failure' THEN 1 ELSE 0 END) AS loginFailureCount,
           SUM(CASE WHEN event_type = 'brute_force.detected' THEN 1 ELSE 0 END) AS bruteForceCount,
           COUNT(*) AS totalSecurityEvents
         FROM security_events
         WHERE ts >= ?`,
      )
      .get(since) as Record<string, number | null> | undefined;

    const total = Number(summary?.total ?? 0);
    return {
      range,
      since,
      totalRequests: total,
      okCount: Number(summary?.okCount ?? 0),
      unauthorizedCount: Number(summary?.unauthorizedCount ?? 0),
      forbiddenCount: Number(summary?.forbiddenCount ?? 0),
      clientErrorCount: Number(summary?.clientErrorCount ?? 0),
      serverErrorCount: Number(summary?.serverErrorCount ?? 0),
      avgDurationMs: Math.round(Number(summary?.avgDurationMs ?? 0) * 100) / 100,
      p95DurationMs: Math.round(p95DurationMs * 100) / 100,
      maxDurationMs: Math.round(Number(summary?.maxDurationMs ?? 0) * 100) / 100,
      loginSuccessCount: Number(securitySummary?.loginSuccessCount ?? 0),
      loginFailureCount: Number(securitySummary?.loginFailureCount ?? 0),
      bruteForceCount: Number(securitySummary?.bruteForceCount ?? 0),
      totalSecurityEvents: Number(securitySummary?.totalSecurityEvents ?? 0),
      topRoutes: topRoutes.map((r) => ({
        method: r.method,
        route: r.route,
        count: Number(r.count),
        errorCount: Number(r.errorCount),
        avgDurationMs: Math.round(Number(r.avgDurationMs) * 100) / 100,
      })),
      statusBuckets: statusBuckets.map((b) => ({
        statusCode: Number(b.statusCode),
        count: Number(b.count),
      })),
      topIps: topIps.map((row) => ({
        ip: row.ip,
        count: Number(row.count),
        errorCount: Number(row.errorCount),
        unauthorizedCount: Number(row.unauthorizedCount),
      })),
      topUserAgents: topUserAgents.map((row) => ({
        userAgent: row.userAgent,
        count: Number(row.count),
        errorCount: Number(row.errorCount),
      })),
    };
  }

  recentRequests(options?: {
    limit?: number;
    statusGroup?: "all" | "2xx" | "4xx" | "5xx" | "401";
    search?: string;
  }): ApiRequestLogRecord[] {
    const clauses: string[] = [];
    const params: Array<string | number> = [];
    if (options?.statusGroup === "2xx") clauses.push("status_code >= 200 AND status_code < 400");
    if (options?.statusGroup === "4xx") clauses.push("status_code >= 400 AND status_code < 500");
    if (options?.statusGroup === "5xx") clauses.push("status_code >= 500");
    if (options?.statusGroup === "401") clauses.push("(status_code = 401 OR status_code = 403)");
    if (options?.search?.trim()) {
      clauses.push("(path LIKE ? OR route LIKE ? OR actor LIKE ? OR ip LIKE ?)");
      const like = `%${options.search.trim()}%`;
      params.push(like, like, like, like);
    }
    const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
    const limit = Math.min(200, Math.max(1, options?.limit ?? 100));
    params.push(limit);
    const rows = this.db.sql
      .prepare(
        `SELECT id, ts, method, path, route, status_code, duration_ms, ip, user_agent, auth_method, actor, error_code
         FROM audit_api_requests ${where}
         ORDER BY id DESC LIMIT ?`,
      )
      .all(...params) as Array<{
      id: number;
      ts: string;
      method: string;
      path: string;
      route: string;
      status_code: number;
      duration_ms: number;
      ip: string;
      user_agent: string;
      auth_method: string;
      actor: string;
      error_code: string;
    }>;
    return rows.map((r) => ({
      id: r.id,
      ts: r.ts,
      method: r.method,
      path: r.path,
      route: r.route,
      statusCode: r.status_code,
      durationMs: r.duration_ms,
      ip: r.ip,
      userAgent: r.user_agent,
      authMethod: r.auth_method,
      actor: r.actor,
      errorCode: r.error_code,
    }));
  }

  recentSecurityEvents(options?: {
    limit?: number;
    eventType?: SecurityEventType;
  }): SecurityEventRecord[] {
    const clauses: string[] = [];
    const params: Array<string | number> = [];
    if (options?.eventType) {
      clauses.push("event_type = ?");
      params.push(options.eventType);
    }
    const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
    const limit = Math.min(200, Math.max(1, options?.limit ?? 100));
    params.push(limit);
    const rows = this.db.sql
      .prepare(
        `SELECT id, ts, event_type, severity, ip, actor, user_agent, detail, meta
         FROM security_events ${where}
         ORDER BY ts DESC LIMIT ?`,
      )
      .all(...params) as Array<{
      id: string;
      ts: string;
      event_type: string;
      severity: string;
      ip: string;
      actor: string;
      user_agent: string;
      detail: string;
      meta: string;
    }>;
    return rows.map((r) => ({
      id: r.id,
      ts: r.ts,
      eventType: r.event_type as SecurityEventType,
      severity: r.severity as SecuritySeverity,
      ip: r.ip,
      actor: r.actor,
      userAgent: r.user_agent,
      detail: r.detail,
      meta: safeJsonObject(r.meta),
    }));
  }

  pruneOlderThan(days: number): { deletedRequests: number; deletedSecurityEvents: number } {
    const cutoff = new Date(Date.now() - Math.max(1, days) * 24 * 3600_000).toISOString();
    const deletedRequests = Number(
      this.db.sql.prepare("DELETE FROM audit_api_requests WHERE ts < ?").run(cutoff).changes,
    );
    const deletedSecurityEvents = Number(
      this.db.sql.prepare("DELETE FROM security_events WHERE ts < ?").run(cutoff).changes,
    );
    return { deletedRequests, deletedSecurityEvents };
  }

  auditEventsBreakdown(): Array<{
    kind: string;
    count: number;
    bytes: number;
    oldestAt: string | null;
    newestAt: string | null;
  }> {
    const rows = this.db.sql
      .prepare(
        `SELECT kind, count(*) AS cnt, coalesce(sum(octet_length(data)), 0) AS bytes,
                min(at) AS oldestAt, max(at) AS newestAt
         FROM audit_events
         GROUP BY kind
         ORDER BY bytes DESC`,
      )
      .all() as Array<{
      kind: string;
      cnt: number;
      bytes: number;
      oldestAt: string | null;
      newestAt: string | null;
    }>;
    return rows.map((row) => ({
      kind: String(row.kind),
      count: Number(row.cnt),
      bytes: Number(row.bytes),
      oldestAt: row.oldestAt ? String(row.oldestAt) : null,
      newestAt: row.newestAt ? String(row.newestAt) : null,
    }));
  }

  pruneAuditEvents(options: {
    olderThanDays: number;
    kinds?: readonly string[];
    dryRun?: boolean;
  }): { matched: number; deleted: number; estimatedBytes: number; cutoffIso: string } {
    const olderThanDays = Math.max(0, Math.floor(options.olderThanDays));
    const cutoffIso = new Date(Date.now() - olderThanDays * 24 * 3600_000).toISOString();
    const defaultNoisyKinds = [
      "memory.organized",
      "memory.organize_failed",
      "memory.compact_failed",
      "memory.write",
      "tool.call",
    ];
    const targetKinds = options.kinds?.length ? [...options.kinds] : defaultNoisyKinds;
    const placeholders = targetKinds.map(() => "?").join(",");
    const stats = this.db.sql
      .prepare(
        `SELECT count(*) AS cnt, coalesce(sum(octet_length(data)), 0) AS bytes
         FROM audit_events WHERE at < ? AND kind IN (${placeholders})`,
      )
      .get(cutoffIso, ...targetKinds) as { cnt: number; bytes: number };
    const matched = Number(stats.cnt ?? 0);
    const estimatedBytes = Number(stats.bytes ?? 0);
    if (options.dryRun) {
      return { matched, deleted: 0, estimatedBytes, cutoffIso };
    }
    const deleted = Number(
      this.db.sql
        .prepare(`DELETE FROM audit_events WHERE at < ? AND kind IN (${placeholders})`)
        .run(cutoffIso, ...targetKinds).changes,
    );
    return { matched, deleted, estimatedBytes, cutoffIso };
  }

  pruneApiRequests(options: { olderThanDays: number; dryRun?: boolean }): {
    matched: number;
    deleted: number;
    estimatedBytes: number;
    cutoffIso: string;
  } {
    const olderThanDays = Math.max(0, Math.floor(options.olderThanDays));
    const cutoffIso = new Date(Date.now() - olderThanDays * 24 * 3600_000).toISOString();
    const stats = this.db.sql
      .prepare(
        `SELECT count(*) AS cnt,
                coalesce(sum(octet_length(path) + octet_length(route) + octet_length(user_agent) + 64), 0) AS bytes
         FROM audit_api_requests WHERE ts < ?`,
      )
      .get(cutoffIso) as { cnt: number; bytes: number };
    const matched = Number(stats.cnt ?? 0);
    const estimatedBytes = Number(stats.bytes ?? 0);
    if (options.dryRun) {
      return { matched, deleted: 0, estimatedBytes, cutoffIso };
    }
    const deleted = Number(
      this.db.sql.prepare("DELETE FROM audit_api_requests WHERE ts < ?").run(cutoffIso).changes,
    );
    return { matched, deleted, estimatedBytes, cutoffIso };
  }
}

function safeJsonObject(raw: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}
