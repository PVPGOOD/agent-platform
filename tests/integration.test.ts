import test from "node:test";
import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { createApplication } from "../backends/server/src/app.js";
import { TEST_API_TOKEN, attachTestAuth } from "./helpers/auth.js";
import { createMockConnector } from "../backends/mock-connector/src/app.js";
import { CredentialVault } from "../backends/server/src/credentials.js";
import { buildInfo } from "../deploy/build-info.js";
import { waitFor, temporaryDirectory } from "./helpers.js";

test("reconnect archives offline messages and sends one contextual reply per addressed conversation", async () => {
  const directory = await temporaryDirectory("reconnect");
  const token = "integration-test-connector-token";
  const mock = createMockConnector({ databasePath: join(directory, "connector.sqlite"), token });
  const address = await mock.listen({ host: "127.0.0.1", port: 0 });
  const config = {
    host: "127.0.0.1",
    port: 3100,
    connectorUrl: `${address.replace("http:", "ws:")}/ws`,
    connectorToken: token,
    databasePath: join(directory, "platform.sqlite"),
    keyPath: join(directory, "master.key"),
    apiToken: TEST_API_TOKEN,
  };
  let instance = attachTestAuth(await createApplication(config));
  const post = async (conversationId: string, text: string, mentionBot = false) => {
    const response = await mock.inject({
      method: "POST",
      url: "/messages",
      headers: { authorization: `Bearer ${token}` },
      payload: { conversationId, text, mentionBot, userId: "alice", nickname: "Alice" },
    });
    assert.equal(response.statusCode, 201);
    return response.json().messageId as string;
  };
  try {
    const first = await post("addressed", "第一条离线呼叫", true);
    await post("addressed", "离线期间讨论了周六集合");
    const latest = await post("addressed", "还在吗？", true);
    await post("quiet", "另一群的普通闲聊");

    await instance.app.ready();
    await waitFor(() => instance.connector.status().connected);
    await instance.platform.idle();
    const archived = instance.store.archive.messages();
    const runs = instance.store.runs.list();
    assert.equal(archived.filter((message) => !message.self).length, 4);
    assert.equal(runs.length, 1);
    assert.equal(
      runs[0]?.messageId,
      archived.find((item) => item.message.messageId === latest)?.id,
    );
    const firstMessage = archived.find((item) => item.message.messageId === first)!;
    assert.equal(instance.store.runs.forMessage(firstMessage.id), undefined);
    const modelCalls = instance.store.executions
      .list(runs[0]!.id)
      .filter((node) => node.kind === "llm");
    assert.equal(modelCalls.length, 1);
    const request = modelCalls[0]?.request as {
      system: string;
      messages: unknown;
      tools?: unknown;
    };
    assert.match(request.system, /连接刚恢复/);
    assert.match(JSON.stringify(request.messages), /离线期间讨论了周六集合/);
    assert.equal(request.tools, undefined);
    const [delivery] = instance.store.deliveries.list();
    assert.equal(instance.store.deliveries.list().length, 1);
    assert.equal(delivery?.state, "sent");
    assert.deepEqual(delivery?.action.payload.segments[0], { type: "quote", messageId: latest });

    await instance.app.close();
    instance = attachTestAuth(await createApplication(config));
    await instance.app.ready();
    await waitFor(() => instance.connector.status().connected);
    await instance.platform.idle();
    assert.equal(instance.store.runs.list().length, 1);

    const live = await post("addressed", "这条是恢复在线之后发的", true);
    await waitFor(
      () => instance.store.deliveries.list().filter((item) => item.state === "sent").length === 2,
    );
    const liveMessage = instance.store.archive
      .messages()
      .find((item) => item.message.messageId === live)!;
    assert.ok(instance.store.runs.forMessage(liveMessage.id));
  } finally {
    await instance.app.close();
    await mock.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("credential vault roundtrip and tamper rejection", async () => {
  const directory = await temporaryDirectory("vault");
  try {
    const vault = new CredentialVault(join(directory, "master.key"));
    const encoded = vault.encrypt("test-secret");
    assert.ok(!encoded.includes("test-secret"));
    assert.equal(vault.decrypt(encoded), "test-secret");
    const modified = Buffer.from(encoded, "base64");
    modified[modified.length - 1] = modified[modified.length - 1]! ^ 1;
    assert.throws(() => vault.decrypt(modified.toString("base64")));
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("HTTP contracts, provider configuration and real WebSocket message pipeline", async () => {
  const directory = await temporaryDirectory("e2e");
  const token = "integration-test-connector-token";
  const mock = createMockConnector({ databasePath: join(directory, "connector.sqlite"), token });
  await mock.listen({ host: "127.0.0.1", port: 0 });
  const address = mock.server.address();
  assert.ok(address && typeof address !== "string");
  const config = {
    host: "127.0.0.1",
    port: 3100,
    connectorUrl: `ws://127.0.0.1:${address.port}/ws`,
    connectorToken: token,
    build: buildInfo(process.cwd(), true),
    databasePath: join(directory, "platform.sqlite"),
    keyPath: join(directory, "master.key"),
    apiToken: TEST_API_TOKEN,
  };
  const instance = attachTestAuth(await createApplication(config));
  try {
    await instance.app.ready();
    await waitFor(() => instance.connector.status().connected);
    const call = (
      method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE",
      url: string,
      payload?: unknown,
    ) =>
      instance.app.inject({
        method,
        url: `/api/v1${url}`,
        ...(payload === undefined
          ? {}
          : { payload: JSON.stringify(payload), headers: { "content-type": "application/json" } }),
      });
    const health = await call("GET", "/health");
    assert.equal(health.statusCode, 200);
    assert.deepEqual(health.json().build, config.build);
    const invalid = await call("POST", "/providers", { name: "oops", adapter: "openai" });
    assert.equal(invalid.statusCode, 400);
    assert.equal(invalid.json().error.code, "VALIDATION_ERROR");
    const preview = await call("POST", "/providers/probe", {
      adapter: "mock",
      includeModels: true,
    });
    assert.equal(preview.statusCode, 200);
    assert.equal(preview.json().models[0].remoteModelId, "mock-chat");
    assert.equal((await call("GET", "/providers")).json().length, 1);
    const created = await call("POST", "/providers", {
      name: "private",
      adapter: "openai",
      apiKey: "never-return-this-secret",
      models: [{ name: "Selected", remoteModelId: "gpt-selected" }],
    });
    assert.equal(created.statusCode, 201);
    assert.equal(created.json().hasCredential, true);
    assert.ok(!created.body.includes("never-return"));
    assert.equal(
      (await call("GET", "/models"))
        .json()
        .find((item: { connectionId: string }) => item.connectionId === created.json().id)
        ?.remoteModelId,
      "gpt-selected",
    );
    assert.ok(
      !JSON.stringify(instance.store.settings.get("configuration")).includes(
        "never-return-this-secret",
      ),
    );
    const conflict = await call("PATCH", `/providers/${created.json().id}`, {
      revision: 20,
      name: "stale",
    });
    assert.equal(conflict.statusCode, 409);
    const updated = await call("PATCH", `/providers/${created.json().id}`, {
      revision: 1,
      name: "updated",
      enabled: false,
    });
    assert.equal(updated.json().revision, 2);
    const model = await call("POST", "/models", {
      name: "Alternate mock",
      connectionId: "mock",
      remoteModelId: "mock-alternate",
    });
    assert.equal(model.statusCode, 201);
    const patchedModel = await call("PATCH", `/models/${model.json().id}`, {
      revision: 1,
      name: "Updated alternate mock",
    });
    assert.equal(patchedModel.statusCode, 200);
    assert.equal(patchedModel.json().revision, 2);
    assert.equal(
      (await call("PATCH", `/models/${model.json().id}`, { revision: 1, name: "stale" }))
        .statusCode,
      409,
    );
    const agent = (await call("GET", "/agents")).json()[0];
    const bound = await call("PUT", `/agents/${agent.id}/model-binding`, {
      ...agent.binding,
      models: [model.json().id, "mock-chat"],
    });
    assert.equal(bound.statusCode, 200);
    assert.equal(bound.json().binding.revision, 2);
    assert.equal(
      (await call("PUT", `/agents/${agent.id}/model-binding`, agent.binding)).statusCode,
      409,
    );
    const routingFixture = (
      await call("POST", "/providers", {
        name: "Router fixture",
        adapter: "openrouter",
        baseUrl: "http://127.0.0.1:1",
        apiKey: "fake-router-key",
        models: [{ name: "Qwen", remoteModelId: "qwen/qwen3-max" }],
      })
    ).json();
    const routerPath = `/providers/${routingFixture.id}`;
    const modelRoutes = [{ model: "qwen/qwen3-max", only: ["example/fp8"] }];
    const preferences = await call("PATCH", routerPath, {
      revision: 1,
      openRouter: { modelRoutes },
    });
    assert.equal(preferences.statusCode, 200);
    assert.deepEqual(preferences.json().openRouter.modelRoutes, modelRoutes);
    assert.ok(!preferences.body.includes("fake-router-key"));
    assert.equal(
      (await call("PATCH", routerPath, { revision: 1, openRouter: {} })).statusCode,
      409,
    );
    assert.equal(
      (
        await call("PATCH", routerPath, {
          revision: 2,
          openRouter: { modelRoutes: [{ model: "other", only: ["test"] }] },
        })
      ).statusCode,
      400,
    );
    const catalog = await call("POST", routerPath + "/upstreams", {
      remoteModelId: "qwen/qwen3-max",
    });
    assert.deepEqual(catalog.json(), { endpoints: [], unavailable: true, stats: [] });
    const cleared = await call("PATCH", routerPath, { revision: 2, modelIds: [] });
    assert.deepEqual(cleared.json().openRouter.modelRoutes, []);
    assert.equal(
      (await call("DELETE", routerPath, { revision: 3, modelCount: 0 })).statusCode,
      200,
    );
    const disposable = (
      await call("POST", "/providers", {
        name: "Disposable",
        adapter: "mock",
        models: [{ name: "Disposable model", remoteModelId: "mock-chat" }],
      })
    ).json();
    const disposableModel = (await call("GET", "/models"))
      .json()
      .find((item: { connectionId: string }) => item.connectionId === disposable.id);
    const providerPath = `/providers/${disposable.id}`;
    const temporaryBinding = await call("PUT", `/agents/${agent.id}/model-binding`, {
      ...bound.json().binding,
      models: [disposableModel.id, ...bound.json().binding.models],
    });
    assert.equal(temporaryBinding.statusCode, 200);
    assert.equal(
      (await call("DELETE", providerPath, { revision: 1, modelCount: 1 })).json().error.code,
      "PROVIDER_IN_USE",
    );
    assert.equal(
      (await call("PATCH", providerPath, { revision: 1, modelIds: [] })).json().error.code,
      "PROVIDER_IN_USE",
    );
    const disabled = await call("PATCH", providerPath, { revision: 1, enabled: false });
    assert.equal(disabled.json().enabled, false);
    assert.ok(
      !instance.configuration
        .router()
        .options("synth")
        .some((item) => item.model.modelId === disposableModel.id),
    );
    const restored = await call("PUT", `/agents/${agent.id}/model-binding`, {
      ...bound.json().binding,
      revision: temporaryBinding.json().binding.revision,
    });
    assert.equal(restored.statusCode, 200);
    assert.equal(
      (await call("DELETE", providerPath, { revision: 1, modelCount: 1 })).statusCode,
      409,
    );
    assert.equal(
      (await call("DELETE", providerPath, { revision: 2, modelCount: 0 })).statusCode,
      409,
    );
    assert.equal(
      (await call("DELETE", providerPath, { revision: 2, modelCount: 1 })).json().deleted,
      true,
    );
    assert.ok(!(await call("GET", "/models")).body.includes(disposableModel.id));
    assert.ok(!(await call("GET", "/providers")).body.includes(disposable.id));
    const tested = await call("POST", "/providers/mock/test", { remoteModelId: "mock-chat" });
    assert.equal(tested.json().ok, true);
    assert.equal(
      (await call("POST", "/providers/mock/test", { remoteModelId: "unsaved" })).statusCode,
      400,
    );
    const syncProvider = (
      await call("POST", "/providers", { name: "Sync fixture", adapter: "mock" })
    ).json();
    const syncPath = `/providers/${syncProvider.id}`;
    assert.equal(
      (await call("POST", `${syncPath}/models/refresh`, { revision: 1 })).json().added,
      1,
    );
    assert.equal(
      (await call("POST", `${syncPath}/models/refresh`, { revision: 1 })).statusCode,
      409,
    );
    assert.equal(
      (await call("POST", `${syncPath}/models/refresh`, { revision: 2 })).json().added,
      0,
    );
    assert.equal((await call("PATCH", syncPath, { revision: 2, modelIds: [] })).statusCode, 200);
    assert.ok(!(await call("GET", "/models")).body.includes(syncProvider.id));
    const sent = await call("POST", "/simulator/messages", {
      userId: "alice",
      nickname: "Alice",
      conversationId: "test-group",
      text: "端到端测试",
      mentionBot: true,
    });
    assert.equal(sent.statusCode, 201);
    await waitFor(() => instance.store.runs.list()[0]?.state === "done");
    await waitFor(() => instance.store.archive.messages().length === 2);
    const runs = await call("GET", "/runs");
    assert.equal(runs.json().items.length, 1);
    assert.equal(runs.json().items[0].modelId, model.json().id);
    assert.equal(runs.json().items[0].ticketId, undefined);
    const conversations = (await call("GET", "/conversations")).json();
    assert.equal(conversations.length, 1);
    const messages = (
      await call("GET", `/conversations/${encodeURIComponent(conversations[0].id)}/messages`)
    ).json();
    assert.equal(messages.items.length, 2);
    assert.equal(messages.items[1].self, true);
    assert.equal(messages.items[1].runId, runs.json().items[0].id);
    const execution = await call("GET", `/runs/${runs.json().items[0].id}/execution`);
    assert.equal(execution.statusCode, 200);
    assert.equal(execution.json().prompts[0].kind, "initial");
    assert.match(execution.json().prompts[0].text, /端到端测试/);
    assert.ok(execution.json().nodes.some((node: { kind: string }) => node.kind === "llm"));
    assert.ok(!execution.body.includes("never-return-this-secret"));
    const usagePath = `/conversations/${encodeURIComponent(conversations[0].id)}/usage`;
    const usage = await call("GET", usagePath);
    const llm = instance.store.executions
      .list(runs.json().items[0].id)
      .find((node) => node.kind === "llm")!;
    assert.ok(llm.usage);
    assert.equal(usage.statusCode, 200);
    assert.deepEqual(usage.json(), {
      totalTokens: llm.usage.input + llm.usage.output,
      totalInputTokens: llm.usage.input,
      totalOutputTokens: llm.usage.output,
      missingCalls: 0,
      estimated: true,
      cachedInputTokens: null,
      cacheReportedInputTokens: null,
      missingCacheCalls: 1,
      contextTokens: llm.usage.input,
      latestOutputTokens: llm.usage.output,
      contextEstimated: true,
      contextBudget: Math.min(model.json().contextWindow, 256_000),
      contextWindow: model.json().contextWindow,
      llmCallCount: 1,
      mainInputTokens: llm.usage.input,
      mainOutputTokens: llm.usage.output,
      subagentInputTokens: null,
      subagentOutputTokens: null,
      subagentCallCount: 0,
      uncompactedMessages: 2,
      pollutedResearchTurns: 0,
    });
    assert.equal((await call("GET", "/conversations/missing/usage")).statusCode, 404);
    const tools = (await call("GET", "/tools")).json();
    assert.ok(
      tools.some(
        (t: { name: string; requiredRole: string }) =>
          t.name === "platform_update" && t.requiredRole === "admin",
      ),
    );
    const request = execution
      .json()
      .nodes.find((node: { kind: string }) => node.kind === "llm").request;
    // Eager request.tools exposes builtin/meta tools only; platform_* controls are lazy-loaded via tool_discover/tool_call
    // and legacy agent_* aliases stay hidden from LLM schemas when subagent_spawn is active.
    const hiddenLegacyAliases = new Set([
      "agent_delegate",
      "agent_resume",
      "agent_destroy",
      "agent_status",
      "agent_compact",
      "agent_pause",
      "agent_finalize",
    ]);
    assert.deepEqual(
      tools
        .filter(
          (tool: { name: string; requiredRole: string }) =>
            tool.requiredRole === "member" &&
            !tool.name.startsWith("platform_") &&
            !hiddenLegacyAliases.has(tool.name),
        )
        .map(({ name, description, inputSchema }: (typeof request.tools)[number]) => ({
          name,
          description,
          inputSchema,
        })),
      request.tools,
    );
    const dynamicContext = JSON.parse(request.context) as {
      availableTools?: { platform?: string[] };
    };
    assert.ok(dynamicContext.availableTools?.platform?.includes("whoami"));
    assert.ok(dynamicContext.availableTools?.platform?.includes("context_status"));
    assert.deepEqual(
      (await call("GET", "/agents")).json().map((item: { id: string }) => item.id),
      [
        "chat.main",
        "worker.fast",
        "worker.heavy",
        "system.guard",
        "system.router",
        "system.memory",
      ],
    );
    const guard = (await call("GET", "/agents"))
      .json()
      .find((entry: { id: string }) => entry.id === "system.guard");
    assert.equal(guard.binding.guardEnabled, false);
    const guardPath = "/agents/system.guard/model-binding";
    const enabled = await call("PUT", guardPath, { ...guard.binding, guardEnabled: true });
    assert.equal(enabled.statusCode, 200);
    assert.equal(instance.configuration.guardEnabled(), true);
    assert.equal((await call("PUT", guardPath, guard.binding)).statusCode, 409);
    assert.equal(
      (await call("PUT", guardPath, { ...enabled.json().binding, guardEnabled: false })).statusCode,
      200,
    );
    assert.equal(instance.configuration.guardEnabled(), false);
    const allAgents = (await call("GET", "/agents")).json() as {
      id: string;
      inheritsModels?: boolean;
      binding: { revision: number; models: string[]; temperature: number | null; budget: unknown };
    }[];
    const mainAgent = allAgents.find((entry) => entry.id === "chat.main")!;
    const organizer = allAgents.find((entry) => entry.id === "system.memory")!;
    assert.equal(organizer.inheritsModels, true);
    assert.deepEqual(organizer.binding.models, mainAgent.binding.models);
    const organizerCustom = await call("PUT", "/agents/system.memory/model-binding", {
      ...organizer.binding,
      models: [mainAgent.binding.models[0]!],
    });
    assert.equal(organizerCustom.statusCode, 200);
    assert.deepEqual(organizerCustom.json().binding.models, [mainAgent.binding.models[0]!]);
    assert.equal(organizerCustom.json().inheritsModels, false);
    const [alice] = (await call("GET", "/users")).json();
    assert.equal(alice.displayName, "Alice");
    assert.equal(alice.role, "member");
    const userPath = `/users/${encodeURIComponent(alice.id)}`;
    assert.equal(
      (await call("PATCH", userPath, { revision: alice.revision, role: "admin" })).json().role,
      "admin",
    );
    assert.equal(
      (await call("PATCH", userPath, { revision: alice.revision, role: "owner" })).statusCode,
      409,
    );
    assert.equal(
      (await call("PATCH", "/users/unknown", { revision: 1, role: "owner" })).statusCode,
      404,
    );
    assert.equal((await call("GET", "/openapi.json")).json().openapi, "3.1.0");
    const hostile = await instance.app.inject({
      method: "GET",
      url: "/api/v1/providers",
      headers: { origin: "https://evil.example" },
    });
    assert.equal(hostile.statusCode, 403);
    assert.equal((await call("GET", "/missing")).statusCode, 404);
    assert.equal(
      (
        await call("POST", "/simulator/messages", {
          userId: "bob",
          nickname: "Bob",
          conversationId: "test-group",
          text: "我住在上海。",
          mentionBot: false,
        })
      ).statusCode,
      201,
    );
    await waitFor(() => instance.store.runs.list().length === 2);
    await instance.platform.idle();
    assert.equal(instance.store.deliveries.list().length, 1);
    const key = conversations[0].id as string;
    const connectorId = conversations[0].connectorId as string;
    const path = `/conversations/${encodeURIComponent(key)}`;
    const memoryPath = `${path}/memory`;
    assert.deepEqual((await call("GET", memoryPath)).json(), []);
    const participants = (await call("GET", `${memoryPath}/participants`)).json();
    assert.deepEqual(
      participants.map((item: { name: string }) => item.name),
      ["Alice", "Bob"],
    );
    const profile = (
      await call("POST", memoryPath, {
        scope: "member",
        subject: participants[1].id,
        kind: "profile",
        slot: "所在地",
        content: "上海",
      })
    ).json();
    assert.equal(profile.content, "上海");
    const profilePath = `${memoryPath}/${profile.id}`;
    const [version] = (await call("GET", profilePath)).json();
    assert.deepEqual(version.evidence, []);
    assert.equal(
      (await call("GET", `/conversations/foreign/memory/${profile.id}`)).statusCode,
      404,
    );
    assert.equal(
      (
        await call("PATCH", profilePath, {
          revision: profile.revision,
          content: "上海",
          status: "disputed",
        })
      ).json().status,
      "disputed",
    );
    assert.equal(
      (
        await call("PATCH", profilePath, {
          revision: profile.revision,
          content: "上海",
          status: "active",
        })
      ).statusCode,
      409,
    );
    const manual = {
      scope: "member",
      kind: "preference",
      subject: participants[0].id,
      slot: "主题",
      content: "喜欢 Rust",
    };
    assert.equal((await call("POST", memoryPath, manual)).json().subjectName, "Alice");
    assert.equal(
      (await call("POST", memoryPath, { ...manual, subject: "unknown" })).statusCode,
      404,
    );
    assert.equal((await call("POST", memoryPath, { ...manual, subject: "group" })).statusCode, 404);
    const groupMemory = {
      scope: "group",
      kind: "consensus",
      slot: "构建工具",
      content: "使用 pnpm",
    };
    const consensus = await call("POST", memoryPath, groupMemory);
    assert.equal(consensus.json().kind, "consensus");
    assert.equal(
      (await call("POST", memoryPath, { ...groupMemory, content: "使用 npm" })).statusCode,
      409,
    );
    const messagesInArchive = instance.store.archive.messages(key);
    const lastIncoming = messagesInArchive.findLast((message) => !message.self)!;
    const summaryContent = "摘要".repeat(70);
    assert.equal(
      instance.store.memory.commitDigests(lastIncoming, lastIncoming, undefined, [
        {
          topic: "历史讨论",
          summary: summaryContent,
          speakers: ["alice"],
          messageCount: 1,
        },
      ]),
      true,
    );
    const digestsRes = await call("GET", `/conversations/${encodeURIComponent(key)}/digests`);
    assert.equal(digestsRes.statusCode, 200);
    assert.equal(digestsRes.json().length, 1);
    assert.equal(digestsRes.json()[0].topic, "历史讨论");
    assert.equal(digestsRes.json()[0].summary, summaryContent);
    const delDigest = await call(
      "DELETE",
      `/conversations/${encodeURIComponent(key)}/digests/${encodeURIComponent(digestsRes.json()[0].id)}`,
    );
    assert.equal(delDigest.statusCode, 200);

    const consensusPath = `${memoryPath}/${consensus.json().id}`;
    const editedContent = "使用 pnpm workspace";
    const revision = await call("PATCH", consensusPath, {
      revision: consensus.json().revision,
      content: editedContent,
      status: "active",
    });
    assert.equal(revision.statusCode, 200);
    assert.equal(revision.json().content, editedContent);
    const history = await call("GET", consensusPath);
    assert.equal(history.statusCode, 200);
    assert.deepEqual(
      history.json().map((version: { content: string }) => version.content),
      [editedContent, groupMemory.content],
    );
    const mockAck = instance.store.archive.ack(connectorId);
    const sample = messagesInArchive[0]!.message;
    const outside = instance.store.archive.ingest("fixture-external", {
      v: 1,
      kind: "event",
      seq: 1,
      ts: sample.sentAt,
      payload: {
        type: "message.created",
        message: { ...sample, conversation: { ...sample.conversation, platform: "qq" } },
        self: true,
      },
    })!;
    const running = instance.store.runs.forMessage(messagesInArchive[0]!.id)!;
    instance.store.runs.save({ ...running, state: "running" });
    assert.equal((await call("DELETE", path)).json().error.code, "CONVERSATION_BUSY");
    instance.store.runs.save(running);
    assert.deepEqual((await call("DELETE", path)).json(), { deleted: true });
    assert.equal((await call("DELETE", path)).statusCode, 404);
    assert.deepEqual((await call("GET", `${path}/messages`)).json().items, []);
    assert.deepEqual((await call("GET", memoryPath)).json(), []);
    assert.equal(instance.store.archive.ack(connectorId), mockAck);
    assert.equal(instance.store.archive.messages(outside.conversationKey).length, 1);
    assert.equal(instance.store.deliveries.list().length, 0);
    assert.equal((await call("GET", `/runs/${running.id}/execution`)).statusCode, 404);
  } finally {
    await instance.app.close();
    await mock.close();
  }
  // Restart both endpoints with persisted files: no duplicate executions or lost configuration.
  const restartedMock = createMockConnector({
    databasePath: join(directory, "connector.sqlite"),
    token,
  });
  await restartedMock.listen({ host: "127.0.0.1", port: 0 });
  const restartedAddress = restartedMock.server.address();
  assert.ok(restartedAddress && typeof restartedAddress !== "string");
  const restarted = await createApplication({
    ...config,
    connectorUrl: `ws://127.0.0.1:${restartedAddress.port}/ws`,
    apiToken: "test-api-token",
  });
  try {
    await restarted.app.ready();
    await waitFor(() => restarted.connector.status().connected);
    assert.equal((await restarted.app.inject("/api/v1/agents")).statusCode, 401);
    assert.equal(
      (
        await restarted.app.inject({
          url: "/api/v1/agents",
          headers: { authorization: "Bearer test-api-token" },
        })
      ).statusCode,
      200,
    );
    assert.equal(restarted.store.runs.list().length, 0);
    assert.equal(
      restarted.store.users
        .list()
        .find((item) => item.accounts.some((a) => a.externalUserId === "alice"))?.role,
      "admin",
    );
    assert.equal(restarted.configuration.guardEnabled(), false);
    const remainingExternal = restarted.store.archive.conversations();
    assert.deepEqual(
      remainingExternal.map((entry) => entry.platform),
      ["qq"],
    );
    // External connector conversations can also be deleted locally
    assert.equal(
      (
        await restarted.app.inject({
          method: "DELETE",
          url: `/api/v1/conversations/${encodeURIComponent(remainingExternal[0]!.id)}`,
          headers: { authorization: "Bearer test-api-token" },
        })
      ).statusCode,
      200,
    );
    assert.deepEqual(restarted.store.archive.conversations(), []);
    const fresh = await restarted.app.inject({
      method: "POST",
      url: "/api/v1/simulator/messages",
      headers: { authorization: "Bearer test-api-token" },
      payload: {
        userId: "alice",
        nickname: "Alice",
        conversationId: "test-group",
        text: "删除后重新开始",
        mentionBot: false,
      },
    });
    assert.equal(fresh.statusCode, 201);
    await waitFor(() =>
      restarted.store.archive.conversations().some((entry) => entry.platform === "mock"),
    );
    const recreated = restarted.store.archive
      .conversations()
      .find((entry) => entry.platform === "mock")!;
    assert.equal(restarted.store.archive.messages(recreated.id).length, 1);
    assert.equal(restarted.configuration.agents()[0]?.binding.revision, 4);
  } finally {
    await restarted.app.close();
    await restartedMock.close();
    await rm(directory, { recursive: true, force: true });
  }
});
