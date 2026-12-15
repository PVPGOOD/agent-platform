import test from "node:test";
import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { healthSchema } from "@agent-platform/api-contracts";
import { createApplication } from "../backends/server/src/app.js";
import { createMockConnector } from "../backends/mock-connector/src/app.js";
import { temporaryDirectory, waitFor } from "./helpers.js";

test("connectors stay online independently and keep same-named conversations separate", async () => {
  const directory = await temporaryDirectory("multi-connector");
  const primary = createMockConnector({
    databasePath: join(directory, "one.sqlite"),
    token: "one",
  });
  const extraConfig = { databasePath: join(directory, "two.sqlite"), token: "two" };
  let extra = createMockConnector(extraConfig);
  const mediaId = "1234567890abcdef";
  for (const [mock, token] of [
    [primary, "one"],
    [extra, "two"],
  ] as const) {
    mock.get(`/ws/media/${mediaId}`, (request, reply) =>
      request.headers.authorization === `Bearer ${token}` ? token : reply.code(403).send(),
    );
  }
  let instance: Awaited<ReturnType<typeof createApplication>> | undefined;
  try {
    const [first, second] = await Promise.all([
      primary.listen({ host: "127.0.0.1", port: 0 }),
      extra.listen({ host: "127.0.0.1", port: 0 }),
    ]);
    const extraUrl = `${second.replace("http:", "ws:")}/ws`;
    const active = (instance = await createApplication({
      host: "127.0.0.1",
      port: 3100,
      apiToken: "",
      connectorUrl: `${first.replace("http:", "ws:")}/ws`,
      connectorToken: "one",
      connectorEndpoints: { "Mock 2": { url: extraUrl, token: "two" } },
      databasePath: join(directory, "platform.sqlite"),
      keyPath: join(directory, "master.key"),
    }));
    await active.app.ready();
    await waitFor(() => active.connector.statuses().every(({ connected }) => connected));
    const health = healthSchema.parse((await active.app.inject("/api/v1/health")).json());
    const [primaryStatus, extraStatus] = health.connectors;
    assert.equal(health.connectors.length, 2);
    assert.ok(primaryStatus?.connectorId && extraStatus?.connectorId);
    const { connectorId: extraId } = extraStatus;
    assert.notEqual(primaryStatus.connectorId, extraId);
    assert.equal(extraStatus.name, "Mock 2");
    assert.equal(health.connector.connectorId, primaryStatus.connectorId);
    for (const [path, contents] of [
      [`/api/v1/media/${mediaId}`, "one"],
      [`/api/v1/media/${extraId}/${mediaId}`, "two"],
    ] as const) {
      const attachment = await active.app.inject(path);
      assert.equal(attachment.statusCode, 200);
      assert.equal(attachment.body, contents);
    }

    const send = (text: string, connectorId?: string) =>
      active.app.inject({
        method: "POST",
        url: "/api/v1/simulator/messages",
        payload: {
          connectorId,
          conversationId: "same-room",
          userId: "alice",
          nickname: "Alice",
          text,
        },
      });
    const results = await Promise.all([send("primary"), send("extra", extraId)]);
    for (const response of results) assert.equal(response.statusCode, 201);
    await waitFor(() => active.store.archive.messages().filter((item) => item.self).length === 2);
    for (const [index, status] of [primaryStatus, extraStatus].entries()) {
      const archived = active.store.archive
        .messages()
        .filter((item) => item.connectorId === status.connectorId);
      assert.equal(archived.length, 2);
      assert.equal(archived[0]?.message.messageId, results[index]?.json().messageId);
      assert.equal(archived[1]?.self, true);
    }
    assert.equal(active.store.archive.conversations().length, 2);

    await extra.close();
    await waitFor(() => !active.connector.ready(extraId));
    assert.equal((await send("offline", extraId)).statusCode, 503);
    assert.equal((await send("unaffected", primaryStatus.connectorId)).statusCode, 201);
    assert.equal(active.connector.ready(primaryStatus.connectorId), true);

    extra = createMockConnector(extraConfig);
    await extra.listen({ host: "127.0.0.1", port: Number(new URL(second).port) });
    await waitFor(() => active.connector.ready(extraId));
    assert.equal((await send("reconnected", extraId)).statusCode, 201);
    await waitFor(
      () =>
        active.store.archive.messages().filter((item) => item.connectorId === extraId).length === 4,
    );
  } finally {
    await instance?.app.close();
    await Promise.all([primary.close(), extra.close()]);
    await rm(directory, { recursive: true, force: true });
  }
});
