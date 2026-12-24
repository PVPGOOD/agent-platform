import test from "node:test";
import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { healthSchema } from "@agent-platform/api-contracts";
import { createApplication } from "../backends/server/src/app.js";
import { TEST_API_TOKEN, attachTestAuth } from "./helpers/auth.js";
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
    const active = (instance = attachTestAuth(
      await createApplication({
        host: "127.0.0.1",
        port: 3100,
        apiToken: TEST_API_TOKEN,
        connectorUrl: `${first.replace("http:", "ws:")}/ws`,
        connectorToken: "one",
        connectorEndpoints: { "Mock 2": { url: extraUrl, token: "two" } },
        databasePath: join(directory, "platform.sqlite"),
        keyPath: join(directory, "master.key"),
      }),
    ));
    await active.app.ready();
    await waitFor(() => active.connector.statuses().every(({ connected }) => connected));
    const health = healthSchema.parse((await active.app.inject("/api/v1/health")).json());
    assert.ok(health.connectors && health.connector);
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

test("builtin mock connector coexists with external connectors and persists conversations", async () => {
  const directory = await temporaryDirectory("builtin-mock");
  const external = createMockConnector({
    databasePath: join(directory, "external.sqlite"),
    token: "ext-token",
  });
  let instance: Awaited<ReturnType<typeof createApplication>> | undefined;
  try {
    const extUrl = await external.listen({ host: "127.0.0.1", port: 0 });
    const config = {
      host: "127.0.0.1",
      port: 3100,
      apiToken: TEST_API_TOKEN,
      connectorUrl: `${extUrl.replace("http:", "ws:")}/ws`,
      connectorToken: "ext-token",
      builtinMock: true,
      databasePath: join(directory, "platform.sqlite"),
      keyPath: join(directory, "master.key"),
    };
    const active = (instance = attachTestAuth(await createApplication(config)));
    await active.app.ready();
    await waitFor(() => active.connector.statuses().every(({ connected }) => connected));
    const health = healthSchema.parse((await active.app.inject("/api/v1/health")).json());
    assert.ok(health.connectors && health.connector);
    assert.equal(health.connectors.length, 2);
    const builtin = health.connectors.find((c) => c.connectorId === "mock-builtin");
    assert.ok(builtin && builtin.connected && builtin.name === "本地 Mock");

    const simulate = (app: typeof active.app) =>
      app.inject({
        method: "POST",
        url: "/api/v1/simulator/messages",
        payload: {
          connectorId: "mock-builtin",
          conversationId: "local-debug-room",
          userId: "alice",
          nickname: "Alice",
          text: "hello builtin mock",
        },
      });
    const res = await simulate(active.app);
    assert.equal(res.statusCode, 201);
    await waitFor(
      () =>
        active.store.archive.messages().filter((m) => m.connectorId === "mock-builtin" && m.self)
          .length === 1,
    );
    const extRes = await active.app.inject({
      method: "POST",
      url: "/api/v1/simulator/messages",
      payload: {
        connectorId: health.connector.connectorId!,
        conversationId: "external-room",
        userId: "bob",
        nickname: "Bob",
        text: "hello external",
      },
    });
    assert.equal(extRes.statusCode, 201);
    await waitFor(() => active.store.archive.conversations().length === 2);

    await active.platform.idle();
    const room = active.store.archive
      .conversations()
      .find((c) => c.connectorId === "mock-builtin")!;
    const ack = active.store.archive.ack("mock-builtin");
    const deleted = await active.app.inject({
      method: "DELETE",
      url: `/api/v1/conversations/${encodeURIComponent(room.id)}`,
    });
    assert.equal(deleted.statusCode, 200);
    await active.app.close();

    const restarted = (instance = attachTestAuth(await createApplication(config)));
    await restarted.app.ready();
    const next = await simulate(restarted.app);
    assert.equal(next.statusCode, 201);
    await restarted.platform.idle();
    const messages = restarted.store.archive.messages(room.id);
    assert.deepEqual(
      messages.map((m) => m.self),
      [false, true],
    );
    assert.equal(messages[0]?.message.messageId, next.json().messageId);
    assert.equal(restarted.store.archive.ack("mock-builtin"), ack + 2);
  } finally {
    await instance?.app.close();
    await external.close();
    await rm(directory, { recursive: true, force: true });
  }
});
