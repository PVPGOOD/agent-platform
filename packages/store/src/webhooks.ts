import { randomUUID } from "node:crypto";
import type { StoreDatabase } from "./database.js";
import type { SecurityEventType } from "./audit.js";

export type WebhookFormat = "generic" | "feishu" | "dingtalk" | "wecom" | "shirobot";

export interface WebhookEndpointRecord {
  id: string;
  name: string;
  url: string;
  format: WebhookFormat;
  hasSecret: boolean;
  secret: string;
  enabled: boolean;
  events: SecurityEventType[];
  bruteForceThreshold: number;
  bruteForceWindowSec: number;
  createdAt: string;
  updatedAt: string;
}

export interface WebhookDeliveryRecord {
  id: string;
  webhookId: string;
  eventType: string;
  status: "sent" | "failed";
  httpStatus: number | null;
  error: string;
  createdAt: string;
}

export interface WebhookUpsertInput {
  name: string;
  url: string;
  format: WebhookFormat;
  secret?: string;
  enabled: boolean;
  events: SecurityEventType[];
  bruteForceThreshold: number;
  bruteForceWindowSec: number;
}

interface RawWebhookRow {
  id: string;
  name: string;
  url: string;
  format: string;
  secret: string;
  enabled: number;
  events: string;
  brute_force_threshold: number;
  brute_force_window_sec: number;
  created_at: string;
  updated_at: string;
}

function mapWebhook(row: RawWebhookRow): WebhookEndpointRecord {
  let events: SecurityEventType[] = [];
  try {
    const parsed = JSON.parse(row.events);
    if (Array.isArray(parsed)) events = parsed as SecurityEventType[];
  } catch {
    events = [];
  }
  return {
    id: row.id,
    name: row.name,
    url: row.url,
    format: row.format as WebhookFormat,
    hasSecret: Boolean(row.secret),
    secret: row.secret,
    enabled: row.enabled === 1,
    events,
    bruteForceThreshold: Number(row.brute_force_threshold),
    bruteForceWindowSec: Number(row.brute_force_window_sec),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export class WebhookRepository {
  constructor(private readonly db: StoreDatabase) {}

  list(): WebhookEndpointRecord[] {
    const rows = this.db.sql
      .prepare("SELECT * FROM webhook_endpoints ORDER BY created_at DESC")
      .all() as unknown as RawWebhookRow[];
    return rows.map(mapWebhook);
  }

  get(id: string): WebhookEndpointRecord | undefined {
    const row = this.db.sql
      .prepare("SELECT * FROM webhook_endpoints WHERE id = ?")
      .get(id) as unknown as RawWebhookRow | undefined;
    return row ? mapWebhook(row) : undefined;
  }

  create(input: WebhookUpsertInput): WebhookEndpointRecord {
    const id = randomUUID();
    const now = new Date().toISOString();
    this.db.sql
      .prepare(
        `INSERT INTO webhook_endpoints
          (id, name, url, format, secret, enabled, events, brute_force_threshold, brute_force_window_sec, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.name,
        input.url,
        input.format,
        input.secret ?? "",
        input.enabled ? 1 : 0,
        JSON.stringify(input.events),
        input.bruteForceThreshold,
        input.bruteForceWindowSec,
        now,
        now,
      );
    return this.get(id)!;
  }

  update(id: string, input: Partial<WebhookUpsertInput>): WebhookEndpointRecord | undefined {
    const current = this.get(id);
    if (!current) return undefined;
    const now = new Date().toISOString();
    this.db.sql
      .prepare(
        `UPDATE webhook_endpoints
         SET name = ?, url = ?, format = ?, secret = ?, enabled = ?, events = ?,
             brute_force_threshold = ?, brute_force_window_sec = ?, updated_at = ?
         WHERE id = ?`,
      )
      .run(
        input.name ?? current.name,
        input.url ?? current.url,
        input.format ?? current.format,
        input.secret !== undefined ? input.secret : current.secret,
        (input.enabled ?? current.enabled) ? 1 : 0,
        JSON.stringify(input.events ?? current.events),
        input.bruteForceThreshold ?? current.bruteForceThreshold,
        input.bruteForceWindowSec ?? current.bruteForceWindowSec,
        now,
        id,
      );
    return this.get(id);
  }

  delete(id: string): boolean {
    const res = this.db.sql.prepare("DELETE FROM webhook_endpoints WHERE id = ?").run(id);
    return Number(res.changes ?? 0) > 0;
  }

  recordDelivery(input: {
    webhookId: string;
    eventType: string;
    status: "sent" | "failed";
    httpStatus: number | null;
    error?: string;
  }): WebhookDeliveryRecord {
    const id = randomUUID();
    const createdAt = new Date().toISOString();
    this.db.sql
      .prepare(
        `INSERT INTO webhook_deliveries
          (id, webhook_id, event_type, status, http_status, error, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.webhookId,
        input.eventType,
        input.status,
        input.httpStatus,
        (input.error ?? "").slice(0, 512),
        createdAt,
      );
    return {
      id,
      webhookId: input.webhookId,
      eventType: input.eventType,
      status: input.status,
      httpStatus: input.httpStatus,
      error: input.error ?? "",
      createdAt,
    };
  }

  recentDeliveries(limit = 50): WebhookDeliveryRecord[] {
    const rows = this.db.sql
      .prepare(
        `SELECT id, webhook_id, event_type, status, http_status, error, created_at
         FROM webhook_deliveries ORDER BY created_at DESC LIMIT ?`,
      )
      .all(Math.min(200, Math.max(1, limit))) as Array<{
      id: string;
      webhook_id: string;
      event_type: string;
      status: string;
      http_status: number | null;
      error: string;
      created_at: string;
    }>;
    return rows.map((r) => ({
      id: r.id,
      webhookId: r.webhook_id,
      eventType: r.event_type,
      status: r.status as "sent" | "failed",
      httpStatus: r.http_status,
      error: r.error,
      createdAt: r.created_at,
    }));
  }
}
