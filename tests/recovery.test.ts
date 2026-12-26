import test from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { rm } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import { AgentPlatform } from "@agent-platform/core";
import { PlatformStore, type DeliveryRecord } from "@agent-platform/store";
import { now } from "@agent-platform/protocol";
import { event, temporaryDirectory } from "./helpers.js";

test("current stores persist membership without rebuilding it from messages on reads or restart", async () => {
  const directory = await temporaryDirectory("store-membership");
  const path = join(directory, "platform.sqlite");
  try {
    const original = new PlatformStore(path);
    const message = original.archive.ingest("mock", event(1))!;
    original.close();
    const db = new DatabaseSync(path);
    try {
      assert.equal(
        db
          .prepare(
            "SELECT count(*) AS n FROM sqlite_master WHERE name IN ('observed_identities','identities')",
          )
          .get()?.n,
        0,
      );
      db.exec(
        "CREATE TRIGGER reject_rebuild BEFORE INSERT ON group_members BEGIN SELECT RAISE(ABORT, 'unexpected backfill'); END;",
      );
    } finally {
      db.close();
    }
    const store = new PlatformStore(path);
    try {
      assert.equal(store.groups.list()[0]?.memberCount, 1);
      assert.equal(
        store.users.resolveInConversation(message.conversationKey, "alice")?.id,
        message.userId,
      );
      assert.ok(store.users.hasMemberInConversation(message.conversationKey, message.userId!));
      assert.equal(store.users.resolveInConversation("another-group", "alice"), undefined);
    } finally {
      store.close();
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("legacy databases without schema_migrations are rejected before writing new schema markers", async () => {
  const directory = await temporaryDirectory("store-old");
  const path = join(directory, "platform.sqlite");
  const db = new DatabaseSync(path);
  try {
    db.exec(
      "CREATE TABLE schema_version(version INTEGER PRIMARY KEY); INSERT INTO schema_version VALUES(6)",
    );
    assert.throws(() => new PlatformStore(path), /v0\.17\.1/);
    assert.equal(db.prepare("SELECT max(version) AS v FROM schema_version").get()?.v, 6);
  } finally {
    db.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("restart preserves pending output and marks in-flight work honestly", async () => {
  const directory = await temporaryDirectory("recovery");
  const path = join(directory, "platform.sqlite");
  const original = new PlatformStore(path);
  const runIds: string[] = [];
  for (let seq = 1; seq <= 3; seq++) {
    const archived = original.archive.ingest("mock", event(seq))!;
    const run = original.runs.create(archived);
    run.state = "running";
    runIds.push(run.id);
    original.runs.save(run);
    if (seq > 1) {
      run.output = "Already generated";
      const id = crypto.randomUUID();
      const delivery: DeliveryRecord = {
        id,
        runId: run.id,
        connectorId: "mock",
        state: seq === 2 ? "pending" : "sending",
        action: {
          v: 1,
          kind: "action",
          id,
          ts: now(),
          payload: {
            type: "message.send",
            conversation: archived.message.conversation,
            segments: [{ type: "text", text: run.output }],
          },
        },
      };
      original.commitOutput(run, delivery);
    }
  }
  original.close();
  const store = new PlatformStore(path);
  let online = false;
  let sent = 0;
  const platform = new AgentPlatform(
    store,
    () => {
      throw new Error("Must not regenerate committed output");
    },
    {
      ready: () => online,
      send: async () => {
        sent++;
        return { messageId: "restored-reply" };
      },
    },
  );
  try {
    platform.recover();
    await platform.idle();
    assert.equal(store.runs.get(runIds[0]!)?.state, "failed");
    assert.equal(store.runs.get(runIds[1]!)?.state, "running");
    assert.equal(store.runs.get(runIds[2]!)?.state, "failed");
    assert.equal(store.deliveries.list()[1]?.state, "unknown");
    online = true;
    await platform.flush("mock");
    await platform.flush("mock");
    assert.equal(sent, 1);
    assert.equal(store.runs.get(runIds[1]!)?.state, "done");
  } finally {
    await platform.stop();
    store.close();
    await rm(directory, { recursive: true, force: true });
  }
});
