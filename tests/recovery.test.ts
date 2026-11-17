import test from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { rm } from "node:fs/promises";
import { AgentPlatform } from "@agent-platform/core";
import { PlatformStore, type DeliveryRecord } from "@agent-platform/store";
import { now } from "@agent-platform/protocol";
import { event, temporaryDirectory } from "./helpers.js";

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
