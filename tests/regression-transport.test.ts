import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { createApplication } from "../backends/server/src/app.js";
import { PlatformStore } from "@agent-platform/store";
import { event, temporaryDirectory, waitFor } from "./helpers.js";
import { runScenario } from "./regression/run-scenario.js";
import { scenarios } from "./regression/scenarios.js";
import { RegressionConnector } from "./regression/connector.js";

test("regression finds older echoes by external ID within the original conversation", () => {
  const store = new PlatformStore(":memory:");
  try {
    const echo = event(1);
    echo.payload.self = true;
    const first = store.archive.ingest("fixture", echo)!;
    for (let seq = 2; seq <= 201; seq++) store.archive.ingest("fixture", event(seq));
    const other = event(202);
    other.payload.message.messageId = first.message.messageId;
    other.payload.message.conversation.conversationId = "other";
    const second = store.archive.ingest("fixture", other)!;
    assert.ok(!store.archive.messages(first.conversationKey).some(({ id }) => id === first.id));
    const lookup = (key: string, connector = "fixture") =>
      store.archive.messageByExternalId(connector, key, first.message.messageId);
    assert.equal(lookup(first.conversationKey)?.id, first.id);
    assert.equal(lookup(second.conversationKey)?.id, second.id);
    assert.equal(lookup(first.conversationKey, "unrelated"), undefined);
  } finally {
    store.close();
  }
});

test("Group regression exercises silent, mentioned and quoted turns through WebSocket; Mock cannot pass quality", async () => {
  const directory = await temporaryDirectory("regression-transport");
  const token = crypto.randomUUID();
  const connector = new RegressionConnector(join(directory, "connector.sqlite"), token, "qq");
  let application: Awaited<ReturnType<typeof createApplication>> | undefined;
  try {
    const connectorUrl = await connector.listen();
    const databasePath = join(directory, "platform.sqlite");
    const active = (application = await createApplication({
      host: "127.0.0.1",
      port: 0,
      connectorUrl,
      connectorToken: token,
      databasePath,
      keyPath: join(directory, "master.key"),
      apiToken: "",
      builtinMock: false,
    }));
    await active.app.ready();
    await waitFor(() => active.connector.ready("group-regression"));
    const scenario = scenarios.find(({ id }) => id === "group-quote-reply-without-mention")!;
    const result = await runScenario(
      { ...scenario, checkAnswer: () => [] },
      { application: active, connector, databasePath, transport: "qq" },
      false,
    );
    const [silent, mentioned, quoted] = result.turns;
    assert.deepEqual(
      result.turns.map(({ expected }) => expected),
      ["silence", "reply", "reply"],
    );
    assert.deepEqual(silent!.modelCalls, []);
    assert.deepEqual(silent!.deliveryStates, []);
    assert.equal(mentioned!.echoIds.length, 1);
    assert.equal(quoted!.echoIds.length, 1);
    assert.equal(silent!.visibleReplyCount, 0);
    assert.equal(mentioned!.visibleReplyCount, 1);
    assert.ok(
      typeof mentioned!.firstVisibleWaitMs === "number" && mentioned!.firstVisibleWaitMs >= 0,
    );
    assert.ok(
      typeof mentioned!.finalAnswerWaitMs === "number" &&
        mentioned!.finalAnswerWaitMs >= mentioned!.firstVisibleWaitMs,
    );
    assert.ok(typeof mentioned!.maxSilenceGapMs === "number" && mentioned!.maxSilenceGapMs >= 0);
    assert.equal(result.metrics.userWait.turnCount, 2);
    assert.ok(typeof result.metrics.userWait.avgFirstVisibleWaitMs === "number");
    assert.ok(typeof result.metrics.userWait.avgFinalAnswerWaitMs === "number");
    assert.ok(typeof result.metrics.userWait.maxFinalAnswerWaitMs === "number");
    const inputs = active.store.archive.messages().filter(({ self }) => !self);
    assert.deepEqual(
      inputs.map(({ message }) => message.sender.userId),
      ["10021", "10022", "10021"],
    );
    assert.equal(inputs[0]!.message.conversation.platform, "qq");
    assert.deepEqual(inputs[2]!.message.segments[0], {
      type: "quote",
      messageId: mentioned!.echoIds[0],
    });
    const request = active.store.executions.list(quoted!.runId!).find(({ kind }) => kind === "llm");
    assert.match(
      JSON.stringify(request?.request),
      /"messageSource"\s*:\s*"connector"|messageSource\\+":\\+"connector/,
    );
    assert.equal(result.passed, false);
    assert.ok(result.failures.some((failure) => failure.includes("没有成功的真实模型请求")));
  } finally {
    await application?.app.close();
    await connector.close();
    await rm(directory, { recursive: true, force: true });
  }
});
