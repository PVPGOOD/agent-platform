import { z } from "zod";
import {
  webhookCreateSchema,
  webhookDeleteResultSchema,
  webhookDeliverySchema,
  webhookEndpointSchema,
  webhookPatchSchema,
  webhookTestDraftSchema,
} from "@agent-platform/api-contracts";
import { HttpError } from "../../errors.js";
import { assertSafeWebhookUrl } from "../../webhooks.js";
import type { RouteContext } from "./shared.js";

function toView(record: {
  id: string;
  name: string;
  url: string;
  format: "generic" | "feishu" | "dingtalk" | "wecom" | "shirobot";
  hasSecret: boolean;
  enabled: boolean;
  events: Array<
    | "owner.initialized"
    | "login.success"
    | "login.failure"
    | "brute_force.detected"
    | "password.changed"
    | "logout"
    | "api.unauthorized"
  >;
  bruteForceThreshold: number;
  bruteForceWindowSec: number;
  createdAt: string;
  updatedAt: string;
}) {
  return {
    id: record.id,
    name: record.name,
    url: record.url,
    format: record.format,
    hasSecret: record.hasSecret,
    enabled: record.enabled,
    events: record.events,
    bruteForceThreshold: record.bruteForceThreshold,
    bruteForceWindowSec: record.bruteForceWindowSec,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
  };
}

export function registerWebhookRoutes(ctx: RouteContext): void {
  const { route, id, deps } = ctx;
  const { store, webhooks } = deps;

  route("GET", "/webhooks", z.array(webhookEndpointSchema), () =>
    store.webhooks.list().map(toView),
  );

  route(
    "POST",
    "/webhooks",
    webhookEndpointSchema,
    (request) => {
      const input = webhookCreateSchema.parse(request.body);
      try {
        assertSafeWebhookUrl(input.url, input.format);
      } catch (err) {
        throw new HttpError(400, "INVALID_WEBHOOK_URL", (err as Error).message);
      }
      return toView(
        store.webhooks.create({
          name: input.name,
          url: input.url,
          format: input.format,
          ...(input.secret !== undefined ? { secret: input.secret } : {}),
          enabled: input.enabled,
          events: input.events,
          bruteForceThreshold: input.bruteForceThreshold,
          bruteForceWindowSec: input.bruteForceWindowSec,
        }),
      );
    },
    webhookCreateSchema,
  );

  route(
    "PATCH",
    "/webhooks/:id",
    webhookEndpointSchema,
    (request) => {
      const input = webhookPatchSchema.parse(request.body);
      const targetId = id(request);
      if (input.url !== undefined || input.format !== undefined) {
        const existing = store.webhooks.get(targetId);
        if (!existing) throw new HttpError(404, "NOT_FOUND", "Webhook 不存在");
        try {
          assertSafeWebhookUrl(input.url ?? existing.url, input.format ?? existing.format);
        } catch (err) {
          throw new HttpError(400, "INVALID_WEBHOOK_URL", (err as Error).message);
        }
      }
      const updated = store.webhooks.update(targetId, {
        ...(input.name !== undefined ? { name: input.name } : {}),
        ...(input.url !== undefined ? { url: input.url } : {}),
        ...(input.format !== undefined ? { format: input.format } : {}),
        ...(input.secret !== undefined ? { secret: input.secret } : {}),
        ...(input.enabled !== undefined ? { enabled: input.enabled } : {}),
        ...(input.events !== undefined ? { events: input.events } : {}),
        ...(input.bruteForceThreshold !== undefined
          ? { bruteForceThreshold: input.bruteForceThreshold }
          : {}),
        ...(input.bruteForceWindowSec !== undefined
          ? { bruteForceWindowSec: input.bruteForceWindowSec }
          : {}),
      });
      if (!updated) throw new HttpError(404, "NOT_FOUND", "Webhook 不存在");
      return toView(updated);
    },
    webhookPatchSchema,
  );

  route("DELETE", "/webhooks/:id", webhookDeleteResultSchema, (request) => {
    const deleted = store.webhooks.delete(id(request));
    if (!deleted) throw new HttpError(404, "NOT_FOUND", "Webhook 不存在");
    return { ok: true as const };
  });

  route(
    "POST",
    "/webhooks/test",
    webhookDeliverySchema,
    async (request) => {
      const input = webhookTestDraftSchema.parse(request.body);
      try {
        assertSafeWebhookUrl(input.url, input.format);
      } catch (err) {
        throw new HttpError(400, "INVALID_WEBHOOK_URL", (err as Error).message);
      }
      return webhooks.sendAdHocTest({
        name: input.name,
        url: input.url,
        format: input.format,
        ...(input.secret !== undefined ? { secret: input.secret } : {}),
      });
    },
    webhookTestDraftSchema,
  );

  route("POST", "/webhooks/:id/test", webhookDeliverySchema, async (request) => {
    const target = store.webhooks.get(id(request));
    if (!target) throw new HttpError(404, "NOT_FOUND", "Webhook 不存在");
    return webhooks.sendTest(target);
  });

  route(
    "GET",
    "/webhooks/deliveries",
    z.array(webhookDeliverySchema),
    (request) => {
      const q = z
        .object({ limit: z.coerce.number().int().min(1).max(200).optional() })
        .parse(request.query);
      return store.webhooks.recentDeliveries(q.limit ?? 50);
    },
    undefined,
    z.object({ limit: z.coerce.number().int().min(1).max(200).optional() }),
  );
}
