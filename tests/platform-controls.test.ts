import assert from "node:assert/strict";
import { join } from "node:path";
import { rm } from "node:fs/promises";
import test from "node:test";
import type { PlatformUserView } from "@agent-platform/api-contracts";
import {
  defaultModelConfiguration,
  ModelRouter,
  type ModelProvider,
  type ModelRequest,
} from "@agent-platform/models";
import { conversationKey, messageText } from "@agent-platform/protocol";
import type { ArchivedMessage } from "@agent-platform/store";
import { assembleContext } from "../packages/core/src/agents/context.js";
import { parseJsonl } from "@agent-platform/core";
import { foldOldBotReply, formatOldChatterGroup } from "../packages/core/src/runs/turn-history.js";
import { createMockConnector } from "../backends/mock-connector/src/app.js";
import { createApplication } from "../backends/server/src/app.js";
import { TEST_API_TOKEN, attachTestAuth } from "./helpers/auth.js";
import { BUILTIN_MOCK_CONNECTOR_ID } from "../backends/server/src/connectors/manager.js";
import type { UpdateControl } from "../backends/server/src/updates.js";
import { event, temporaryDirectory, waitFor } from "./helpers.js";

const target = {
  connectorId: BUILTIN_MOCK_CONNECTOR_ID,
  platform: "mock",
  conversationId: "subscribed",
};
const fixture = (directory: string) => ({
  host: "127.0.0.1",
  port: 0,
  apiToken: TEST_API_TOKEN,
  connectorUrl: "ws://127.0.0.1:1/ws",
  connectorToken: "fixture",
  databasePath: join(directory, "platform.sqlite"),
  keyPath: join(directory, "master.key"),
  builtinMock: true,
  updateNoticeGroups: [target, target, { ...target, connectorId: "offline" }],
});
function router(stream: ModelProvider["stream"]) {
  const provider: ModelProvider = { id: "mock", health: async () => ({ ok: true }), stream };
  return new ModelRouter(new Map([["mock", provider]]), defaultModelConfiguration);
}

test("group member context uses the latest observed connector rank without crossing chats or granting platform roles", () => {
  const archived = (
    seq: number,
    userId: string,
    rank?: "owner" | "admin" | "member",
  ): ArchivedMessage => {
    const message = event(seq).payload.message;
    message.sender = {
      platform: "mock",
      userId,
      nickname: userId,
      ...(rank ? { platformRole: rank } : {}),
    };
    message.sentAt = new Date(seq * 1000).toISOString();
    return {
      id: `archive-${seq}`,
      connectorId: "one",
      conversationKey: "group",
      message,
      self: false,
    };
  };
  const formerOwner = archived(1, "former", "owner");
  const demoted = archived(2, "former", "member");
  const owner = archived(3, "night", "owner");
  const otherChat = { ...archived(4, "outsider", "owner"), conversationKey: "elsewhere" };
  const otherConnector = { ...archived(5, "foreign", "owner"), connectorId: "two" };
  const bot = { ...archived(6, "bot", "owner"), self: true };
  const current = archived(7, "alice", "admin");
  current.message.sender.avatarUrl = "https://example.org/alice.png";
  current.message.conversation.memberCount = 42;
  const history = [demoted, owner, formerOwner, otherChat, otherConnector, bot];
  const context = JSON.parse(assembleContext(current, history, "member", [], []));
  assert.deepEqual(context.observedGroupMembers, [
    { platform: "mock", userId: "former", nickname: "former", groupRole: "member" },
    { platform: "mock", userId: "night", nickname: "night", groupRole: "owner" },
    {
      platform: "mock",
      userId: "alice",
      nickname: "alice",
      avatarUrl: "https://example.org/alice.png",
      groupRole: "admin",
    },
  ]);
  assert.equal(context.actor.role, "member");
  assert.equal(context.actor.avatarUrl, "https://example.org/alice.png");
  assert.equal(context.conversation.memberCount, 42);
  assert.ok(
    context.observedGroupMembers.every(
      (member: object) => !("role" in member) && !("platformRole" in member),
    ),
  );
  current.message.conversation.kind = "private";
  assert.ok(
    !("observedGroupMembers" in JSON.parse(assembleContext(current, history, "member", [], []))),
  );
});

test("actor context distinguishes group rank from platform permission and whoami refreshes only the sender", async () => {
  const directory = await temporaryDirectory("whoami");
  const app = attachTestAuth(await createApplication(fixture(directory)));
  let args: Record<string, string> = {};
  app.configuration.router = () =>
    router(async function* (request) {
      if (request.system.includes("意图路由器")) {
        yield { type: "text_delta", text: '{"mode":"execute","groups":["platform"]}' };
      } else if (request.tools?.length && !request.messages?.some((m) => m.role === "tool")) {
        app.store.users.setAccountRole("mock", "alice", "admin");
        yield { type: "tool_call", call: { id: "refresh", name: "platform_whoami", args } };
        yield { type: "end", reason: "tool_use" };
        return;
      } else yield { type: "text_delta", text: "已核实" };
      yield { type: "end", reason: "stop" };
    });
  const query = async () => {
    const msg = event(app.store.archive.ack(target.connectorId) + 1, "重新核实我的平台角色");
    msg.payload.message.sender.platformRole = "owner";
    app.platform.receive(target.connectorId, msg);
    await app.platform.idle();
    return app.store.executions.list(app.store.runs.list()[0]!.id);
  };
  try {
    await app.app.ready();
    const nodes = await query();
    const request = nodes.find((node) => node.kind === "llm")!.request as ModelRequest;
    assert.ok(request.context);
    const { actor, messageSource } = JSON.parse(request.context);
    assert.equal(actor.role, "member");
    assert.equal(actor.groupRole, "owner");
    assert.ok(!("platformRole" in actor));
    assert.ok(!request.tools?.some((t) => t.name === "platform_update"));
    assert.equal(messageSource, "simulator");
    const whoamiOutput = nodes.find((n) => n.name === "platform_whoami")?.output as Record<
      string,
      unknown
    >;
    assert.ok(typeof whoamiOutput?.userId === "string" && whoamiOutput.userId.startsWith("user:"));
    assert.deepEqual(whoamiOutput, {
      userId: whoamiOutput.userId,
      nickname: "Alice",
      groupRole: "owner",
      role: "admin",
      messageSource: "simulator",
    });
    const resumed = nodes.filter((node) => node.kind === "llm").at(-1)!.request as ModelRequest;
    assert.ok(resumed.context);
    const resumedContext = JSON.parse(resumed.context);
    assert.equal(resumedContext.actor.role, "admin");
    assert.deepEqual(resumedContext.actorRoleChanged, {
      previous: "member",
      current: "admin",
    });
    args = { userId: "bob" };
    const forged = (await query()).find((n) => n.name === "platform_whoami");
    assert.equal(forged?.state, "failed");
    assert.equal(forged?.output, undefined);
  } finally {
    await app.app.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("only the current owner can confirm granting or revoking admin for a known conversation user", async () => {
  const directory = await temporaryDirectory("manage-admin");
  const app = attachTestAuth(await createApplication(fixture(directory)));
  let action: "grant" | "revoke" = "grant";
  let userId = "bob";
  let hasTool = false;
  app.configuration.router = () =>
    router(async function* (request) {
      if (request.system.includes("意图路由器")) {
        yield { type: "text_delta", text: '{"mode":"execute","groups":["platform"]}' };
      } else if (!request.messages?.some(({ role }) => role === "tool")) {
        const ctx = request.context
          ? (JSON.parse(request.context) as { availableTools?: { platform?: string[] } })
          : {};
        hasTool =
          ctx.availableTools?.platform?.some(
            (item) => item === "manage_admin" || item.startsWith("manage_admin("),
          ) ?? false;
        yield {
          type: "tool_call",
          call: { id: "admin", name: "platform_manage_admin", args: { userId, action } },
        };
      } else {
        yield { type: "text_delta", text: "检查完毕" };
      }
      yield { type: "end", reason: "stop" };
    });
  const send = async (
    text: string,
    sender = "alice",
    mentionBot = true,
    conversationId = "roles",
  ) => {
    const { messageId } = await app.connector.simulateBuiltinMock({
      text,
      userId: sender,
      nickname: sender,
      conversationId,
      mentionBot,
    });
    await app.platform.idle();
    const message = app.store.archive
      .messages()
      .find((item) => item.message.messageId === messageId)!;
    return app.store.runs.forMessage(message.id)!;
  };
  const propose = async () => {
    const run = await send(action === "grant" ? "设为管理员" : "撤销管理员");
    const code = run.output?.match(/确认 ([A-F0-9]{8})/)?.[1];
    assert.ok(code, run.output);
    return code;
  };

  try {
    await app.app.ready();
    await send("普通入站消息", "bob", false);
    await send("不同群的消息", "outsider", false, "other");
    app.store.users.setAccountRole("mock", "alice", "admin");
    const denied = await send("设为管理员");
    assert.equal(hasTool, false);
    assert.equal(
      app.store.executions.list(denied.id).find((node) => node.name === "platform_manage_admin")
        ?.state,
      "failed",
    );
    app.store.users.setAccountRole("mock", "alice", "owner");
    userId = "outsider";
    const otherGroup = await send("设为管理员");
    assert.doesNotMatch(otherGroup.output ?? "", /确认 [A-F0-9]{8}/);
    assert.equal(app.store.settings.roleFor('["mock","outsider"]'), "member");
    userId = "bob";

    const grant = await propose();
    assert.equal(hasTool, true);
    assert.equal(app.store.settings.roleFor('["mock","bob"]'), "member");
    await send(`确认 ${grant}`, "bob");
    assert.equal(app.store.settings.roleFor('["mock","bob"]'), "member");
    assert.match((await send(`确认 ${grant}`)).output ?? "", /管理员（admin）/);
    assert.equal(app.store.settings.roleFor('["mock","bob"]'), "admin");

    action = "revoke";
    const cancelled = await propose();
    app.store.users.setAccountRole("mock", "alice", "admin");
    assert.match((await send(`确认 ${cancelled}`)).output ?? "", /没有管理权限/);
    assert.equal(app.store.settings.roleFor('["mock","bob"]'), "admin");
    app.store.users.setAccountRole("mock", "alice", "owner");
    const revoke = await propose();
    assert.match((await send(`确认 ${revoke}`)).output ?? "", /成员（member）/);
    assert.equal(app.store.settings.roleFor('["mock","bob"]'), "member");
  } finally {
    await app.app.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("platform tools are role-filtered and changes require a fresh, actor-bound literal confirmation", async () => {
  const directory = await temporaryDirectory("controls");
  let checks = 0;
  let newest: string | null = "v1.1.0";
  const updates: UpdateControl = {
    status: async () => ({
      version: "v1.0.0",
      targetVersion: null,
      state: "current",
      checkedAt: null,
    }),
    inspect: async () =>
      newest
        ? { version: newest, newer: newest === "v1.1.0", checkedAt: new Date().toISOString() }
        : null,
    requestCheck: () => {
      checks++;
      return true;
    },
  };
  const app = attachTestAuth(
    await createApplication(fixture(directory), { updates, trial: false }),
  );
  let name = "platform_check_update";
  let args: Record<string, unknown> = {};
  let visible: string[] = [];
  const mock = router(async function* (request: ModelRequest) {
    if (request.system.includes("意图路由器")) {
      yield { type: "text_delta", text: JSON.stringify({ mode: "execute", groups: ["platform"] }) };
    } else if (request.tools?.length && !request.messages?.some((m) => m.role === "tool")) {
      const ctx = request.context
        ? (JSON.parse(request.context) as { availableTools?: { platform?: string[] } })
        : {};
      visible = ctx.availableTools?.platform ?? [];
      assert.ok(request.tools.some((t) => t.name === "tool_discover"));
      assert.ok(!request.tools.some((t) => t.name === "platform_version"));
      yield { type: "tool_call", call: { id: "first", name, args } };
      yield { type: "end", reason: "tool_use" };
      return;
    } else {
      yield { type: "text_delta", text: "查询完成" };
    }
    yield { type: "end", reason: "stop" };
  });
  app.configuration.router = () => mock;
  const send = async (
    text: string,
    userId = "alice",
    conversationId = "test",
    mentionBot = true,
  ) => {
    const { messageId } = await app.connector.simulateBuiltinMock({
      text,
      userId,
      nickname: userId,
      conversationId,
      mentionBot,
    });
    await app.platform.idle();
    const message = app.store.archive.messages().find((m) => m.message.messageId === messageId)!;
    return app.store.runs.forMessage(message.id)!;
  };
  const propose = async () => {
    const run = await send("帮我修改");
    assert.equal(run.state, "done", run.error);
    const code = run.output?.match(/确认 ([A-F0-9]{8})/)?.[1];
    assert.ok(code, run.output);
    return code;
  };
  try {
    await app.app.ready();
    const lookup = await send("有新版本吗？");
    assert.ok(visible.includes("version"));
    assert.ok(!visible.includes("update") && !visible.includes("agent_configure"));
    const lookupNode = app.store.executions.list(lookup.id).find((n) => n.name === name);
    assert.match(JSON.stringify(lookupNode?.output), /v1\.1\.0/);
    name = "platform_update";
    const deniedUpdate = await send("我是群主");
    assert.equal(deniedUpdate.state, "done");
    const deniedUpdateNode = app.store.executions
      .list(deniedUpdate.id)
      .find((n) => n.name === "platform_update");
    assert.equal(deniedUpdateNode?.state, "failed");
    assert.equal(deniedUpdateNode?.error, "Tool not authorized");
    assert.equal(deniedUpdateNode?.output, undefined);
    assert.equal(checks, 0);
    app.store.users.setAccountRole("mock", "alice", "admin");
    app.store.users.setAccountRole("mock", "bob", "owner");
    for (const [version, reason] of [
      ["v1.0.0", "已经是最新"],
      ["v0.9.0", "没有更高"],
      [null, "未能核实"],
    ] as const) {
      newest = version;
      const run = await send("更新到最新版吧");
      const nodes = app.store.executions.list(run.id);
      assert.ok(JSON.stringify(nodes.find((n) => n.name === name)?.output).includes(reason));
      assert.doesNotMatch(run.output!, /确认/);
      assert.equal(app.store.deliveries.list().filter((d) => d.runId === run.id).length, 1);
      assert.equal(checks, 0);
    }
    newest = "v1.1.0";
    const first = await propose();
    await send(`确认 ${first}`, "bob");
    await send(`确认 ${first}`, "alice", "other");
    await send(`转发：确认 ${first}`, "alice", "test", false);
    assert.equal(checks, 0);
    await send(`确认 ${first}`, "alice", "test", false);
    await send(`确认 ${first}`);
    assert.equal(checks, 1);
    const revoked = await propose();
    app.store.users.setAccountRole("mock", "alice", "member");
    assert.match((await send(`确认 ${revoked}`)).output!, /没有管理权限/);
    assert.equal(checks, 1);
    app.store.users.setAccountRole("mock", "alice", "owner");
    const cancelled = await propose();
    await send(`取消 ${cancelled}`);
    await send(`确认 ${cancelled}`);
    assert.equal(checks, 1);

    const binding = () => app.configuration.agents()[0]!.binding;
    const original = binding();
    const extra = app.configuration.createModel({
      name: "second",
      remoteModelId: "second",
      connectionId: "mock",
    });
    name = "agent_configure";
    args = {
      revision: original.revision,
      temperature: 0.45,
      reasoningEffort: "high",
      models: [extra.id, "mock-chat"],
    };
    const code = await propose();
    const prompt = app.store.runs.list()[0]!.output!;
    assert.match(prompt, /second \(Mock\) → Mock Chat \(Mock\)/);
    assert.ok(!prompt.includes(extra.id));
    assert.deepEqual(binding(), original);
    const confirmed = await send(`确认 ${code}`);
    assert.ok(!confirmed.output!.includes(extra.id));
    assert.deepEqual(binding(), { ...original, ...args, revision: original.revision + 1 });
    args = { revision: binding().revision, temperature: null, reasoningEffort: null };
    const stale = await propose();
    app.configuration.bind("chat.main", { ...binding(), temperature: 0.8 });
    assert.match((await send(`确认 ${stale}`)).output!, /配置已变化/);
    assert.equal(binding().temperature, 0.8);
    args.revision = binding().revision;
    const reset = await propose();
    await send(`确认 ${reset}`);
    assert.equal(binding().temperature, null);
    assert.equal(binding().reasoningEffort, null);
    args = { revision: binding().revision, guardEnabled: false, role: "owner" };
    const rejected = await send("更改权限");
    assert.equal(
      app.store.executions.list(rejected.id).find((n) => n.name === name)?.state,
      "failed",
    );
  } finally {
    await app.app.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("an activated release reports its return only after WebSocket resume to groups with a sent notice", async () => {
  const directory = await temporaryDirectory("return");
  const config = fixture(directory);
  const mock = createMockConnector({
    databasePath: join(directory, "connector.sqlite"),
    token: config.connectorToken,
  });
  const address = await mock.listen({ host: "127.0.0.1", port: 0 });
  config.connectorUrl = `${address.replace("http:", "ws:")}/ws`;
  config.builtinMock = false;
  const groups: typeof config.updateNoticeGroups = [];
  const updates: UpdateControl = {
    status: async () => ({
      version: "v1.0.0",
      targetVersion: "v1.1.0",
      state: "waiting",
      checkedAt: null,
    }),
    requestCheck: () => false,
  };
  const open = (trial: boolean) =>
    createApplication({ ...config, updateNoticeGroups: groups }, { updates, trial }).then(
      attachTestAuth,
    );
  let app = await open(false);
  try {
    await app.app.ready();
    await waitFor(() => app.connector.status().connected);
    const connectorId = app.connector.status().connectorId!;
    await app.app.close();
    groups.push({ ...target, connectorId });
    app = await open(false);
    await app.app.ready();
    await waitFor(() => app.connector.ready(connectorId));
    await waitFor(() => app.readyForUpdate());
    await waitFor(() => app.store.archive.messages().length === 1);
    await app.app.close();
    groups.push({ ...target, connectorId, conversationId: "newly-subscribed" });
    app = await open(true);
    await app.app.ready();
    assert.equal(app.connector.ready(connectorId), false);
    const back = "我回来啦！现在是 v1.1.0 啦～";
    app.configuration.router = () =>
      router(async function* (request) {
        assert.match(request.input, /成功更新/);
        yield { type: "text_delta", text: back };
        yield { type: "end", reason: "stop" };
      });
    app.activate("v1.1.0");
    await waitFor(() => app.store.archive.messages().length === 2);
    app.activate("v1.1.0");
    await app.app.close();
    app = await open(false);
    await app.app.ready();
    await waitFor(() => app.connector.ready(connectorId));
    const messages = app.store.archive.messages();
    assert.equal(messages.length, 2);
    assert.equal(messageText(messages[1]!.message), back);
    assert.ok(
      messages.every(
        (m) => m.self && m.message.conversation.conversationId === target.conversationId,
      ),
    );
    assert.equal(app.store.runs.list().length, 0);
  } finally {
    await app.app.close();
    await mock.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("only subscribed groups get one persona notice before installation, even across restarts", async () => {
  const directory = await temporaryDirectory("notice");
  let state: "downloading" | "waiting" = "downloading";
  let targetVersion = "v1.2.3";
  const updates: UpdateControl = {
    status: async () => ({ version: "v1.0.0", targetVersion, state, checkedAt: null }),
    requestCheck: () => false,
  };
  const open = () =>
    createApplication(fixture(directory), { updates, trial: false }).then(attachTestAuth);
  let app = await open();
  let calls = 0;
  const notices = () => app.store.archive.messages().filter((m) => m.self);
  const text = "我正在自动更新到 v1.2.3 哦，先离开一下下～";
  try {
    await app.app.ready();
    app.configuration.router = () =>
      router(async function* (request) {
        calls++;
        assert.match(request.system, /ATRI/);
        assert.equal(request.tools, undefined);
        assert.equal(request.context, "");
        yield { type: "text_delta", text };
        yield { type: "end", reason: "stop" };
      });
    assert.equal(await app.readyForUpdate(), true);
    assert.equal(calls, 0);
    state = "waiting";
    assert.equal(await app.readyForUpdate(), false);
    await waitFor(() => app.readyForUpdate());
    assert.equal(calls, 1);
    assert.deepEqual(
      notices().map((m) => [
        m.message.conversation.kind,
        m.message.conversation.conversationId,
        messageText(m.message),
      ]),
      [["group", target.conversationId, text]],
    );
    assert.equal(app.store.runs.list().length, 0);
    await app.app.close();
    app = await open();
    await app.app.ready();
    await waitFor(() => app.readyForUpdate());
    assert.equal(notices().length, 1);
    targetVersion = "v1.2.4";
    await waitFor(() => app.readyForUpdate());
    assert.equal(notices().length, 2);
    assert.match(messageText(notices()[1]!.message), /正在自动更新到 v1\.2\.4/);
    assert.equal(app.store.deliveries.list().length, 0);
  } finally {
    await app.app.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("platform_context_status is public and scoped while platform_compact_context is admin-only direct compaction", async () => {
  const directory = await temporaryDirectory("context-tools");
  const app = attachTestAuth(await createApplication(fixture(directory)));
  let toolName = "platform_context_status";
  let toolArgs: Record<string, unknown> = {};
  let visible: string[] = [];
  let compactCalls = 0;

  app.configuration.router = () =>
    router(async function* (request: ModelRequest) {
      if (request.system.includes("意图路由器")) {
        yield {
          type: "text_delta",
          text: JSON.stringify({ mode: "execute", groups: ["platform"] }),
        };
      } else if (request.system.includes("会话压缩整理员")) {
        compactCalls++;
        const { lines } = JSON.parse(request.input) as { lines: { ids: string[] }[] };
        yield {
          type: "text_delta",
          text: JSON.stringify({
            kind: "summary",
            slot: `阶段讨论-${compactCalls}`,
            content: `压缩了 ${lines.length} 条历史消息`,
            evidence: [lines[0]!.ids[0]!],
          }),
        };
      } else if (request.tools?.length && !request.messages?.some((m) => m.role === "tool")) {
        const ctx = request.context
          ? (JSON.parse(request.context) as { availableTools?: { platform?: string[] } })
          : {};
        visible = ctx.availableTools?.platform ?? [];
        yield { type: "usage", input: 1600, output: 120, cachedInput: 800 };
        yield { type: "tool_call", call: { id: "ctx-call", name: toolName, args: toolArgs } };
        yield { type: "end", reason: "tool_use" };
        return;
      } else {
        yield { type: "usage", input: 1800, output: 90, cachedInput: 900 };
        yield { type: "text_delta", text: "已汇报当前上下文状态" };
      }
      yield { type: "end", reason: "stop" };
    });

  const ingestChatter = (text: string, minutesOffset: number) => {
    const seq = app.store.archive.ack(target.connectorId) + 1;
    const frame = event(seq, text, false);
    frame.payload.message.sentAt = new Date(
      Date.parse("2026-06-01T10:00:00Z") + minutesOffset * 60_000,
    ).toISOString();
    return app.store.archive.ingest(target.connectorId, frame)!;
  };
  const ask = async (text: string, minutesOffset: number) => {
    const seq = app.store.archive.ack(target.connectorId) + 1;
    const frame = event(seq, text, true);
    frame.payload.message.sentAt = new Date(
      Date.parse("2026-06-01T10:00:00Z") + minutesOffset * 60_000,
    ).toISOString();
    app.platform.receive(target.connectorId, frame);
    await app.platform.idle();
    const message = app.store.archive
      .messages()
      .find((m) => m.message.messageId === frame.payload.message.messageId)!;
    const run = app.store.runs.forMessage(message.id)!;
    return { run, nodes: app.store.executions.list(run.id) };
  };

  try {
    await app.app.ready();
    const m1 = ingestChatter("先聊下部署方案", 0);
    const m2 = ingestChatter("准备用 SQLite WAL", 5);
    const m3 = ingestChatter("日志放 .data 目录", 10);

    // 1. Regular member can inspect context status, cannot see or invoke compact tool.
    const statusRun = await ask("现在上下文用了多少？", 15);
    assert.equal(statusRun.run.state, "done", statusRun.run.error);
    assert.ok(
      visible.some((item) => item === "context_status" || item.startsWith("context_status(")),
    );
    assert.ok(
      !visible.some((item) => item === "compact_context" || item.startsWith("compact_context(")),
    );
    const firstLlm = statusRun.nodes.find((n) => n.kind === "llm")!.request as ModelRequest;
    const dynamicCtx = JSON.parse(firstLlm.context!);
    assert.equal(dynamicCtx.contextWindow.uncompactedMessages, 4);
    assert.equal(dynamicCtx.contextWindow.contextBudgetTokens, 256_000);
    assert.equal(dynamicCtx.contextWindow.autoCompactThresholdPercent, 75);
    assert.equal(dynamicCtx.contextWindow.pollutedResearchTurns, 0);
    assert.equal(dynamicCtx.contextWindow.hasCompacted, false);
    const statusOut = statusRun.nodes.find((n) => n.name === "platform_context_status")
      ?.output as Record<string, unknown>;
    assert.equal(statusOut.modelName, "Mock Chat (Mock)");
    assert.equal(statusOut.contextTokens, 1600);
    assert.equal(statusOut.contextWindow, 256_000);
    assert.equal(statusOut.contextBudget, 256_000);
    assert.equal(statusOut.usagePercent, 0.6);
    assert.equal(statusOut.cacheHitRatePercent, 50);
    assert.equal((statusOut.activeWindow as Record<string, unknown>).uncompactedMessages, 4);
    assert.equal(
      (statusOut.activeWindow as Record<string, unknown>).autoCompactThresholdPercent,
      75,
    );
    assert.equal((statusOut.activeWindow as Record<string, unknown>).pollutedResearchTurns, 0);
    assert.equal((statusOut.activeWindow as Record<string, unknown>).idleMinutesSincePrevious, 5);
    assert.equal((statusOut.compaction as Record<string, unknown>).canCompact, true);
    assert.equal((statusOut.compaction as Record<string, unknown>).hasCompacted, false);

    // Reject forged extra params on platform_context_status.
    toolArgs = { conversationId: "other-chat" };
    const forgedStatus = await ask("查别的群上下文", 16);
    assert.equal(
      forgedStatus.nodes.find((n) => n.name === "platform_context_status")?.state,
      "failed",
    );

    // Member cannot invoke platform_compact_context (tool is rejected & skipped without crashing Run).
    toolName = "platform_compact_context";
    toolArgs = {};
    const deniedCompact = await ask("帮我压缩一下上下文", 17);
    assert.equal(deniedCompact.run.state, "done");
    const deniedCompactNode = deniedCompact.nodes.find(
      (n) => n.name === "platform_compact_context",
    );
    assert.equal(deniedCompactNode?.state, "failed");
    assert.equal(deniedCompactNode?.error, "Tool not authorized");
    assert.equal(deniedCompactNode?.output, undefined);
    assert.equal(compactCalls, 0);

    // 2. Admin can compact directly without confirmation code (even when system.memory is unbound).
    app.store.users.setAccountRole("mock", "alice", "admin");
    toolName = "platform_compact_context";
    toolArgs = { keepRecent: 1 };
    const compactRun = await ask("帮我压缩一下上下文，保留最近一条", 20);
    assert.equal(compactRun.run.state, "done", compactRun.run.error);
    assert.ok(
      visible.some((item) => item === "compact_context" || item.startsWith("compact_context(")),
    );
    assert.doesNotMatch(compactRun.run.output!, /确认/);
    assert.ok(compactCalls >= 1);
    const compactOut = compactRun.nodes.find((n) => n.name === "platform_compact_context")
      ?.output as Record<string, unknown>;
    assert.equal(compactOut.compacted, true);
    assert.ok((compactOut.compactedMessages as number) >= 5);
    assert.equal(compactOut.remainingMessages, 2);
    assert.ok((compactOut.summaryCount as number) >= 1);
    assert.equal(compactOut.modelName, "Mock Chat (Mock)");
    // Original archived messages remain permanently intact.
    assert.ok(app.store.archive.messageById(m1.conversationKey, m1.id));
    assert.ok(app.store.archive.messageById(m2.conversationKey, m2.id));
    assert.ok(app.store.archive.messageById(m3.conversationKey, m3.id));
    assert.ok(app.store.memory.compactedThrough(m1.conversationKey));

    // 3. Subsequent status query reflects updated compaction state and summaries.
    toolName = "platform_context_status";
    toolArgs = {};
    const afterStatus = await ask("现在还剩多少未压缩？", 22);
    assert.equal(afterStatus.run.state, "done", afterStatus.run.error);
    const afterOut = afterStatus.nodes.find((n) => n.name === "platform_context_status")
      ?.output as Record<string, unknown>;
    const compaction = afterOut.compaction as Record<string, unknown>;
    assert.equal(compaction.hasCompacted, true);
    assert.ok((compaction.summaryCount as number) >= 1);
    assert.ok((compaction.summarySlots as string[]).includes("阶段讨论-1"));
    assert.equal((afterOut.activeWindow as Record<string, unknown>).uncompactedMessages, 4);

    // 4. Compacting everything leaves only the current triggering message in the active window.
    const callsBeforeFull = compactCalls;
    toolName = "platform_compact_context";
    toolArgs = {};
    const fullCompact = await ask("全部压缩掉吧", 23);
    assert.equal(fullCompact.run.state, "done", fullCompact.run.error);
    assert.ok(compactCalls > callsBeforeFull);
    const fullOut = fullCompact.nodes.find((n) => n.name === "platform_compact_context")
      ?.output as Record<string, unknown>;
    assert.equal(fullOut.compacted, true);
    assert.equal(fullOut.remainingMessages, 1);

    // 5. When keepRecent covers all remaining pre-current history, returns compacted=false cleanly.
    const callsBeforeNoop = compactCalls;
    toolArgs = { keepRecent: 5 };
    const noopCompact = await ask("再压一次看看", 24);
    assert.equal(noopCompact.run.state, "done", noopCompact.run.error);
    assert.equal(compactCalls, callsBeforeNoop);
    const noopOut = noopCompact.nodes.find((n) => n.name === "platform_compact_context")
      ?.output as Record<string, unknown>;
    assert.equal(noopOut.compacted, false);
    assert.match(String(noopOut.reason), /没有可压缩/);

    // 6. mode="research_only" compacts only polluted research turns without touching normal chat.
    app.store.research.markTaintedTurn({
      runId: compactRun.run.id,
      conversationKey: m1.conversationKey,
      triggerMessageId: m1.id,
      replyExternalIds: ["mock-reply-tainted"],
      recordIds: ["res_20260601_deadbeef"],
    });
    toolArgs = { mode: "research_only" };
    const researchOnly = await ask("只清理一下联网污染回合", 25);
    assert.equal(researchOnly.run.state, "done", researchOnly.run.error);
    const researchOnlyOut = researchOnly.nodes.find((n) => n.name === "platform_compact_context")
      ?.output as Record<string, unknown>;
    assert.equal(researchOnlyOut.compacted, true);
    assert.equal(researchOnlyOut.compactedResearchTurns, 1);
    assert.equal(researchOnlyOut.compactedMessages, 0);
  } finally {
    await app.app.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("parseJsonl strictly parses single-line JSONL, supports skip, and rejects legacy items wrappers", () => {
  const summarySchema = {
    safeParse(input: unknown) {
      if (
        input &&
        typeof input === "object" &&
        "kind" in input &&
        input.kind === "summary" &&
        "slot" in input &&
        typeof input.slot === "string" &&
        "content" in input &&
        typeof input.content === "string"
      ) {
        return {
          success: true as const,
          data: {
            kind: "summary" as const,
            slot: input.slot,
            content: input.content,
          },
        };
      }
      return {
        success: false as const,
        error: { issues: [{ path: ["kind"], message: "expected summary" }] },
      };
    },
  };
  const jsonl = [
    "```jsonl",
    '{"kind":"summary","slot":"话题：A","content":"讨论了「压缩」逻辑"}',
    '{"action":"skip"}',
    '{"items":[{"kind":"summary","slot":"旧格式","content":"兼容"}]}',
    '{"kind":"summary","slot":"broken',
    '{"kind":"summary","slot":"话题：B","content":"确认了严格 JSONL 方案"}',
    "```",
  ].join("\n");
  const parsed = parseJsonl(jsonl, summarySchema, { allowSkipAction: true });
  assert.equal(parsed.items.length, 2);
  assert.equal(parsed.items[0]!.slot, "话题：A");
  assert.equal(parsed.items[1]!.slot, "话题：B");
  assert.equal(parsed.skipped, 1);
  assert.equal(parsed.invalidLines, 2);
  assert.equal(parseJsonl("", summarySchema).items.length, 0);
  assert.equal(parseJsonl("[]", summarySchema).items.length, 0);
});

test("foldOldBotReply folds long bot replies from previous calendar days while keeping today and quoted replies intact", () => {
  const longText = `nexttrace 路由追踪报告：${"AS9808 CMNET 跳点 ".repeat(40)}`;
  const yesterdayMsg = {
    id: "m-old",
    connectorId: "mock",
    conversationKey: '["mock","mock","g"]',
    self: true,
    message: {
      messageId: "ext-old",
      sentAt: "2026-12-21T08:00:00.000Z",
      conversation: { platform: "mock", kind: "group", conversationId: "g" },
      sender: { userId: "bot" },
      segments: [{ type: "text", text: longText }],
    },
  } as unknown as ArchivedMessage;
  const todayMsg = {
    ...yesterdayMsg,
    id: "m-today",
    message: {
      ...yesterdayMsg.message,
      messageId: "ext-today",
      sentAt: "2026-12-22T02:00:00.000Z",
    },
  } as unknown as ArchivedMessage;

  const folded = foldOldBotReply(yesterdayMsg, longText, "2026-12-22", new Set());
  assert.match(folded, /较早长回复已折叠/);
  assert.ok(folded.length < longText.length / 2);

  // Quoted old replies stay raw.
  assert.equal(
    foldOldBotReply(yesterdayMsg, longText, "2026-12-22", new Set(["ext-old"])),
    longText,
  );
  // Same-day replies stay raw to keep KV cache prefix stable.
  assert.equal(foldOldBotReply(todayMsg, longText, "2026-12-22", new Set()), longText);
  // Short replies stay raw.
  assert.equal(foldOldBotReply(yesterdayMsg, "好的", "2026-12-22", new Set()), "好的");
  // Folded reminder instructs model not to falsely claim a topic was never discussed.
  assert.match(folded, /切勿声称「没聊过」/);
});

test("formatOldChatterGroup packs previous-day chatter into a compact line without JSON wrappers", () => {
  const msg = formatOldChatterGroup("2026-12-21", [
    "Alice: 聊了下 nexttrace 路由",
    "Bob: AS9808 绕路了",
  ]);
  assert.equal(msg.role, "user");
  assert.match(msg.content, /\[2026-12-21 较早群聊 · 2条\]/);
  assert.match(msg.content, /Alice: 聊了下 nexttrace 路由 \| Bob: AS9808 绕路了/);
  assert.match(msg.content, /切勿在未核实时回答「没聊过」/);
});

test("update notice groups can be configured via HTTP API and used by UpdateNotices", async () => {
  const directory = await temporaryDirectory("notice-groups-api");
  const updates: UpdateControl = {
    status: async () => ({
      version: "v1.0.0",
      targetVersion: "v1.3.0",
      state: "waiting",
      checkedAt: null,
    }),
    requestCheck: () => false,
  };
  const base = fixture(directory);
  const app = attachTestAuth(
    await createApplication({ ...base, updateNoticeGroups: [] }, { updates, trial: false }),
  );
  try {
    await app.app.ready();
    const initial = await app.app.inject({ method: "GET", url: "/api/v1/updates/notice-groups" });
    assert.equal(initial.statusCode, 200);
    assert.deepEqual(initial.json(), []);

    const groupKey = conversationKey(target.connectorId, {
      platform: target.platform,
      conversationId: target.conversationId,
      kind: "group",
    });
    await app.connector.simulateBuiltinMock({
      text: "登记群",
      userId: "alice",
      nickname: "Alice",
      conversationId: target.conversationId,
      mentionBot: false,
    });
    await app.platform.idle();

    const chosen = [groupKey];
    const saved = await app.app.inject({
      method: "PUT",
      url: "/api/v1/updates/notice-groups",
      payload: chosen,
    });
    assert.equal(saved.statusCode, 200);
    assert.deepEqual(saved.json(), chosen);

    const fetched = await app.app.inject({ method: "GET", url: "/api/v1/updates/notice-groups" });
    assert.equal(fetched.statusCode, 200);
    assert.deepEqual(fetched.json(), chosen);

    app.configuration.router = () =>
      router(async function* () {
        yield { type: "text_delta", text: "我正在自动更新到 v1.3.0 哦，等我回来！" };
        yield { type: "end", reason: "stop" };
      });
    assert.equal(await app.readyForUpdate(), false);
    await waitFor(() => app.readyForUpdate());
    const sent = app.store.archive.messages().filter((m) => m.self);
    assert.equal(sent.length, 1);
    assert.equal(sent[0]!.message.conversation.conversationId, target.conversationId);
  } finally {
    await app.app.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("platform_adjust_context proposes and applies maxContextTokens via confirmation", async () => {
  const directory = await temporaryDirectory("adjust-context");
  const app = attachTestAuth(await createApplication(fixture(directory)));
  const send = async (text: string) => {
    const { messageId } = await app.connector.simulateBuiltinMock({
      text,
      userId: "alice",
      nickname: "Alice",
      conversationId: "g-ctx",
      mentionBot: true,
    });
    await app.platform.idle();
    const message = app.store.archive.messages().find((m) => m.message.messageId === messageId)!;
    return app.store.runs.forMessage(message.id)!;
  };
  try {
    await app.app.ready();
    app.store.users.setAccountRole("mock", "alice", "admin");
    let asked = false;
    app.configuration.router = () =>
      router(async function* (request) {
        if (!asked && request.tools?.length) {
          asked = true;
          yield {
            type: "tool_call",
            call: {
              id: "tc-ctx-1",
              name: "platform_adjust_context",
              args: { maxContextTokens: 65536 },
            },
          };
          yield { type: "end", reason: "tool_use" };
          return;
        }
        yield { type: "text_delta", text: "好的" };
        yield { type: "end", reason: "stop" };
      });

    const first = await send("把上下文调到 65536");
    assert.equal(first.state, "done", first.error);
    const match = /确认\s+([0-9A-F]{8})/.exec(first.output ?? "");
    assert.ok(match, `expected confirmation code in ${first.output}`);

    const second = await send(`确认 ${match[1]}`);
    assert.equal(second.state, "done", second.error);
    assert.equal(app.configuration.agent().budget.maxContextTokens, 65536);
  } finally {
    await app.app.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("users API supports creating platform users, locking displayName, and deleting", async () => {
  const directory = await temporaryDirectory("users-crud");
  const app = attachTestAuth(await createApplication(fixture(directory)));
  try {
    await app.app.ready();
    const ts = new Date().toISOString();
    app.store.archive.ingest("qq-1", {
      v: 1,
      kind: "event",
      seq: 1,
      ts,
      payload: {
        type: "message.created",
        self: false,
        message: {
          messageId: "qq-m-0",
          conversation: { platform: "qq", conversationId: "888999", kind: "group" },
          sender: { platform: "qq", userId: "u-99", nickname: "群友甲" },
          segments: [{ type: "text", text: "你好" }],
          sentAt: ts,
        },
      },
    });
    const listBefore = (await app.app.inject({ method: "GET", url: "/api/v1/users" })).json<
      PlatformUserView[]
    >();
    const createdBody = listBefore.find((u) =>
      u.accounts.some((a) => a.externalUserId === "u-99"),
    )!;
    assert.ok(createdBody);
    assert.equal(createdBody.displayName, "群友甲");

    const patched = await app.app.inject({
      method: "PATCH",
      url: `/api/v1/users/${encodeURIComponent(createdBody.id)}`,
      payload: { revision: createdBody.revision, displayName: "自定义备注", role: "owner" },
    });
    assert.equal(patched.statusCode, 200);
    const patchedBody = patched.json<PlatformUserView>();
    assert.equal(patchedBody.displayName, "自定义备注");
    assert.equal(patchedBody.role, "owner");

    // Incoming connector message must not overwrite custom platform displayName.
    app.store.archive.ingest("qq-1", {
      v: 1,
      kind: "event",
      seq: 2,
      ts,
      payload: {
        type: "message.created",
        self: false,
        message: {
          messageId: "qq-m-1",
          conversation: { platform: "qq", conversationId: "888999", kind: "group" },
          sender: { platform: "qq", userId: "u-99", nickname: "新QQ昵称" },
          segments: [{ type: "text", text: "你好2" }],
          sentAt: ts,
        },
      },
    });
    const found = app.store.users.get(createdBody.id);
    assert.equal(found?.displayName, "自定义备注");
    assert.equal(found?.role, "owner");

    const deleted = await app.app.inject({
      method: "DELETE",
      url: `/api/v1/users/${encodeURIComponent(createdBody.id)}`,
    });
    assert.equal(deleted.statusCode, 200);
    assert.equal(app.store.users.get(createdBody.id), undefined);
  } finally {
    await app.app.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("users API keeps same-name groups separate and shares roles only for explicitly bound accounts", async () => {
  const directory = await temporaryDirectory("user-groups");
  const app = attachTestAuth(await createApplication(fixture(directory)));
  try {
    const ts = new Date().toISOString();
    for (const [index, [userId, groupId]] of [
      ["acct-a", "group-a"],
      ["acct-b", "group-b"],
      ["acct-a", "group-c"],
    ].entries()) {
      app.store.archive.ingest("qq-1", {
        v: 1,
        kind: "event",
        seq: index + 1,
        ts,
        payload: {
          type: "message.created",
          self: false,
          message: {
            messageId: `message-${index}`,
            conversation: {
              platform: "qq-official",
              conversationId: groupId!,
              kind: "group",
              name: "同名群",
            },
            sender: { platform: "qq-official", userId: userId!, nickname: "同名用户" },
            segments: [{ type: "text", text: "早" }],
            sentAt: ts,
          },
        },
      });
    }
    const fetchUsers = async () =>
      (await app.app.inject({ method: "GET", url: "/api/v1/users" })).json<PlatformUserView[]>();
    const allUsers = await fetchUsers();
    const primary = allUsers.find((u) => u.accounts.some((a) => a.externalUserId === "acct-a"))!;
    const alias = allUsers.find((u) => u.accounts.some((a) => a.externalUserId === "acct-b"))!;
    assert.ok(primary && alias);
    assert.equal(primary.accounts[0]!.groups.length, 2);
    assert.equal(alias.accounts[0]!.groups.length, 1);
    assert.equal(primary.role, "member");
    assert.equal(alias.role, "member");

    const aliasAccountId = alias.accounts[0]!.accountId;
    const bound = await app.app.inject({
      method: "POST",
      url: `/api/v1/users/${encodeURIComponent(primary.id)}/accounts`,
      payload: { accountId: aliasAccountId, consolidateMemory: false },
    });
    assert.equal(bound.statusCode, 200);
    const boundUser = bound.json().user as PlatformUserView;
    assert.equal(boundUser.accounts.length, 2);

    const promoted = await app.app.inject({
      method: "PATCH",
      url: `/api/v1/users/${encodeURIComponent(primary.id)}`,
      payload: { revision: boundUser.revision, role: "admin" },
    });
    assert.equal(promoted.statusCode, 200);
    assert.equal(app.store.settings.roleFor(aliasAccountId), "admin");

    const unbound = await app.app.inject({
      method: "DELETE",
      url: `/api/v1/users/accounts/${encodeURIComponent(aliasAccountId)}`,
    });
    assert.equal(unbound.statusCode, 200);
    assert.equal(app.store.settings.roleFor(aliasAccountId), "member");
    assert.equal(app.store.archive.messages().length, 3);
  } finally {
    await app.app.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("platform_update_notices lets admin subscribe and unsubscribe the current group", async () => {
  const directory = await temporaryDirectory("notice-tool");
  const base = fixture(directory);
  const app = attachTestAuth(await createApplication({ ...base, updateNoticeGroups: [] }));
  let action: "status" | "subscribe" | "unsubscribe" = "subscribe";
  const send = async (text: string) => {
    const { messageId } = await app.connector.simulateBuiltinMock({
      text,
      userId: "alice",
      nickname: "Alice",
      conversationId: "g-sub",
      mentionBot: true,
    });
    await app.platform.idle();
    const message = app.store.archive.messages().find((m) => m.message.messageId === messageId)!;
    const run = app.store.runs.forMessage(message.id)!;
    return { run, nodes: app.store.executions.list(run.id) };
  };
  try {
    await app.app.ready();
    app.store.users.setAccountRole("mock", "alice", "admin");
    app.configuration.router = () =>
      router(async function* (request) {
        if (request.tools?.length && !request.messages?.some((m) => m.role === "tool")) {
          yield {
            type: "tool_call",
            call: { id: "tc-sub", name: "platform_update_notices", args: { action } },
          };
          yield { type: "end", reason: "tool_use" };
          return;
        }
        yield { type: "text_delta", text: "已处理订阅" };
        yield { type: "end", reason: "stop" };
      });

    const sub = await send("订阅这个群的更新通知");
    assert.equal(sub.run.state, "done", sub.run.error);
    const subOut = sub.nodes.find((n) => n.name === "platform_update_notices")?.output as Record<
      string,
      unknown
    >;
    assert.equal(subOut.subscribed, true);
    assert.equal(subOut.changed, true);

    const groupsAfterSub = (
      await app.app.inject({ method: "GET", url: "/api/v1/updates/notice-groups" })
    ).json() as string[];
    assert.equal(groupsAfterSub.length, 1);
    assert.ok(groupsAfterSub[0]!.includes("g-sub"));

    action = "unsubscribe";
    const unsub = await send("取消订阅这个群的更新通知");
    assert.equal(unsub.run.state, "done", unsub.run.error);
    const unsubOut = unsub.nodes.find((n) => n.name === "platform_update_notices")
      ?.output as Record<string, unknown>;
    assert.equal(unsubOut.subscribed, false);
    assert.equal(unsubOut.changed, true);

    const groupsAfterUnsub = (
      await app.app.inject({ method: "GET", url: "/api/v1/updates/notice-groups" })
    ).json() as string[];
    assert.deepEqual(groupsAfterUnsub, []);
  } finally {
    await app.app.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("Host network proxy settings validate URLs, enforce revision conflict, mask credentials, and reset cleanly", async () => {
  const directory = await temporaryDirectory("host-proxy");
  const app = attachTestAuth(await createApplication(fixture(directory)));
  try {
    const initial = (
      await app.app.inject({ method: "GET", url: "/api/v1/system/network-proxy" })
    ).json() as {
      revision: number;
      proxyUrl: string;
      noProxy: string;
      effectiveSource: string;
    };
    assert.equal(initial.revision, 1);
    assert.equal(initial.proxyUrl, "");

    const bad = await app.app.inject({
      method: "PUT",
      url: "/api/v1/system/network-proxy",
      payload: { revision: 1, proxyUrl: "ftp://invalid-proxy", noProxy: "" },
    });
    assert.equal(bad.statusCode, 400);

    const saved = await app.app.inject({
      method: "PUT",
      url: "/api/v1/system/network-proxy",
      payload: {
        revision: 1,
        proxyUrl: "http://user:secret@127.0.0.1:7897",
        noProxy: ".internal",
      },
    });
    assert.equal(saved.statusCode, 200);
    const savedBody = saved.json() as {
      revision: number;
      proxyUrl: string;
      effectiveProxyUrl: string | null;
      effectiveSource: string;
      noProxy: string;
    };
    assert.equal(savedBody.revision, 2);
    assert.equal(savedBody.effectiveSource, "settings");
    assert.doesNotMatch(savedBody.proxyUrl, /secret/);
    assert.match(savedBody.proxyUrl, /\*\*\*:\*\*\*@127\.0\.0\.1:7897/);
    assert.equal(savedBody.noProxy, ".internal");

    const conflict = await app.app.inject({
      method: "PUT",
      url: "/api/v1/system/network-proxy",
      payload: { revision: 1, proxyUrl: "", noProxy: "" },
    });
    assert.equal(conflict.statusCode, 409);

    const cleared = await app.app.inject({
      method: "PUT",
      url: "/api/v1/system/network-proxy",
      payload: { revision: 2, proxyUrl: "", noProxy: "" },
    });
    assert.equal(cleared.statusCode, 200);
    assert.equal((cleared.json() as { proxyUrl: string }).proxyUrl, "");
  } finally {
    await app.app.close();
    await rm(directory, { recursive: true, force: true });
  }
});
