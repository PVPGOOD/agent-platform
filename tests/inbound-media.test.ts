import { loadConversationMedia } from "@agent-platform/core";
import { PlatformStore } from "@agent-platform/store";
import test from "node:test";
import assert from "node:assert/strict";
import { readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { maxUploadBytes, maxUploadBase64Length } from "@agent-platform/api-contracts";
import { createApplication } from "../backends/server/src/app.js";
import { TEST_API_TOKEN, attachTestAuth } from "./helpers/auth.js";
import { SandboxMcpConfiguration } from "../backends/server/src/sandbox-mcp.js";
import { createMockConnector } from "../backends/mock-connector/src/app.js";
import { temporaryDirectory, waitFor, event } from "./helpers.js";

test("a short follow-up resolves the speaker's file after 63 seconds, never another speaker's", async () => {
  const store = new PlatformStore(":memory:");
  try {
    const file = event(1, "这个呢", false);
    file.payload.message.segments.push({
      type: "media",
      kind: "file",
      mediaId: "own",
      fileName: "project.zip",
    });
    const first = store.archive.ingest("mock", file)!;
    const second = event(2, "", false);
    second.payload.message.sender.userId = "bob";
    second.payload.message.segments.push({ type: "media", kind: "file", mediaId: "other" });
    const other = store.archive.ingest("mock", second)!;
    const message = event(3, "这个呢");
    const at = (seconds: number) =>
      new Date(Date.parse(first.message.sentAt) + seconds * 1000).toISOString();
    message.payload.message.sentAt = at(63);
    const current = store.archive.ingest("mock", message)!;
    const load = () =>
      loadConversationMedia(
        current,
        [],
        [first, other, current],
        new AbortController().signal,
        async (_, seg) => ({ path: "uploads/" + seg.mediaId }),
      );
    const media = await load();
    assert.deepEqual(media.sandboxPaths, ["uploads/own"]);
    assert.equal(media.attachmentOnly, true);
    current.message.sentAt = at(125);
    assert.deepEqual((await load()).sandboxPaths, []);
    current.message.sentAt = at(63);
    current.message.sender.userId = "charlie";
    assert.deepEqual((await load()).sandboxPaths, []);
    current.message.sender.userId = "alice";
    current.message.segments = [{ type: "text", text: "今天吃什么" }];
    assert.deepEqual((await load()).sandboxPaths, []);
  } finally {
    store.close();
  }
});

test("workbench allows 100 MiB after Base64 expansion", () => {
  assert.equal(maxUploadBytes, 100 * 1024 * 1024);
  assert.equal(maxUploadBase64Length, 139810136);
});

test("workbench and authenticated connector files reach the workspace without inline model payloads", async () => {
  const dir = await temporaryDirectory("media");
  const mock = createMockConnector({ databasePath: join(dir, "mock.sqlite"), token: "fixture" });
  const secret = "private-content-" + "x".repeat(70000);
  const mediaId = "aabbccdd12345678";
  let downloads = 0;
  mock.get("/ws/media/" + mediaId, (req, reply) => {
    if (req.headers.authorization !== "Bearer fixture") return reply.code(403).send();
    downloads++;
    return secret;
  });
  const address = await mock.listen({ host: "127.0.0.1", port: 0 });
  const active = attachTestAuth(
    await createApplication({
      host: "127.0.0.1",
      port: 3100,
      apiToken: TEST_API_TOKEN,
    connectorUrl: address.replace("http:", "ws:") + "/ws",
    connectorToken: "fixture",
    builtinMock: true,
    databasePath: join(dir, "db.sqlite"),
    keyPath: join(dir, "master.key"),
  }),
  );
  try {
    await active.app.ready();
    await waitFor(() => active.connector.statuses().every((c) => c.connected));
    const sender = (connectorId: string, uploads: { fileName: string; dataBase64: string }[]) =>
      active.app.inject({
        method: "POST",
        url: "/api/v1/simulator/messages",
        payload: {
          connectorId,
          userId: "alice",
          nickname: "Alice",
          conversationId: "files",
          text: "请检查附件",
          uploads,
        },
      });
    const file = { fileName: "../unsafe.pdf", dataBase64: Buffer.from(secret).toString("base64") };
    const png = {
      fileName: "test.png",
      dataBase64:
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=",
    };
    assert.equal((await sender("mock-builtin", [file])).statusCode, 409);
    assert.equal((await sender("mock-builtin", [{ ...file, dataBase64: "!!!!" }])).statusCode, 400);
    const sandbox = new SandboxMcpConfiguration(active.store);
    sandbox.patchBuiltin({ revision: 1, enabled: true });
    const verify = async (id: string, hasImage = false) => {
      await waitFor(() => active.store.archive.messages().some((m) => m.message.messageId === id));
      await active.platform.idle();
      const msg = active.store.archive.messages().find((m) => m.message.messageId === id)!;
      const run = active.store.runs.forMessage(msg.id)!;
      const request = JSON.stringify(
        active.store.executions
          .list(run.id)
          .filter((n) => n.kind === "llm")
          .map((n) => n.request),
      );
      assert.ok(!request.includes("private-content-"));
      assert.ok(!request.includes(file.dataBase64.slice(0, 48)));
      assert.ok(!JSON.stringify(msg).includes(file.dataBase64.slice(0, 48)));
      const path = request.match(/uploads\/[a-f0-9-]+\/input-[\w.-]+/)?.[0];
      assert.ok(path, JSON.stringify(run.trace.map((t) => t.stage)));
      assert.equal(await readFile(join(dir, "workspace", path), "utf8"), secret);
      assert.equal(request.includes(png.dataBase64), hasImage);
      return path;
    };
    const res = await sender("mock-builtin", [file, png]);
    assert.equal(res.statusCode, 201, res.body);
    const first = await verify(res.json().messageId, true);
    const ext = await sender(active.connector.status().connectorId!, [file]);
    assert.equal(ext.statusCode, 201, ext.body);
    assert.notEqual(await verify(ext.json().messageId), first);
    const msg = event().payload.message;
    msg.segments.push({
      type: "media",
      kind: "file",
      mediaId,
      fileName: "bundle.zip",
      mimeType: "image/png",
    });
    mock.publishMessage(msg);
    await verify(msg.messageId);
    assert.equal(downloads, 1);
    const missing = event(2).payload.message;
    missing.segments.push({
      type: "media",
      kind: "file",
      mediaId: "f".repeat(16),
      fileName: "absent.pdf",
      localPath: join(dir, "master.key"),
    });
    mock.publishMessage(missing);
    await waitFor(() =>
      active.store.archive.messages().some((m) => m.message.messageId === missing.messageId),
    );
    await active.platform.idle();
    const archived = active.store.archive
      .messages()
      .find((m) => m.message.messageId === missing.messageId)!;
    const run = active.store.runs.forMessage(archived.id)!;
    const requests = JSON.stringify(
      active.store.executions
        .list(run.id)
        .filter((n) => n.kind === "llm")
        .map((n) => n.request),
    );
    assert.match(requests, /未能加载/);
    assert.doesNotMatch(requests, /master\.key|dataBase64/);
  } finally {
    await active.app.close();
    await mock.close();
    await rm(dir, { recursive: true, force: true });
  }
});
