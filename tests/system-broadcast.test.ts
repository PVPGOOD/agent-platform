import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import test from "node:test";
import {
  defaultModelConfiguration,
  ModelRouter,
  type ModelEvent,
  type ModelProvider,
  type ModelRequest,
} from "@agent-platform/models";
import { conversationKey, messageText } from "@agent-platform/protocol";
import { createApplication } from "../backends/server/src/app.js";
import { TEST_API_TOKEN, attachTestAuth } from "./helpers/auth.js";
import type { ServerConfig } from "../backends/server/src/config.js";
import { BUILTIN_MOCK_CONNECTOR_ID } from "../backends/server/src/connectors/manager.js";
import { classifySemverDiff } from "../backends/server/src/system-broadcast.js";
import type { UpdateControl } from "../backends/server/src/updates.js";
import { temporaryDirectory } from "./helpers.js";

function makeConfig(directory: string): ServerConfig {
  return {
    host: "127.0.0.1",
    port: 0,
    apiToken: TEST_API_TOKEN,
    connectorUrl: "ws://127.0.0.1:1/ws",
    connectorToken: "fixture",
    connectorEndpoints: {},
    databasePath: join(directory, "platform.sqlite"),
    keyPath: join(directory, "master.key"),
    builtinMock: true,
    mcpEndpoints: {},
    updateNoticeGroups: [],
  };
}

function makeRouter(
  stream: (request: ModelRequest) => AsyncIterable<ModelEvent>,
  simulated = false,
): ModelRouter {
  const provider: ModelProvider = {
    id: "mock",
    simulated,
    health: async () => ({ ok: true }),
    stream,
  };
  return new ModelRouter(new Map([["mock", provider]]), defaultModelConfiguration);
}

test("classifySemverDiff distinguishes major, minor, patch, same, and unknown versions", () => {
  assert.equal(classifySemverDiff("v1.0.0", "v2.0.0"), "major");
  assert.equal(classifySemverDiff("v1.2.3", "v1.3.0"), "minor");
  assert.equal(classifySemverDiff("v1.2.3", "v1.2.4"), "patch");
  assert.equal(classifySemverDiff("v1.2.3", "v1.2.3"), "same");
  assert.equal(classifySemverDiff(null, "v1.2.3"), "unknown");
});

test("Agent platform tools expose token usage and MCP switch with confirmation and silent systemEvents", async () => {
  const directory = await temporaryDirectory("agent-mcp-usage");
  const app = attachTestAuth(
    await createApplication({
      ...makeConfig(directory),
      extensionsMcpCatalog: resolve("../agent-platform-extensions/mcp/catalog.json"),
    }),
  );
  let nextToolCall: { name: string; args: Record<string, unknown> } | null = null;
  let lastSeenContext = "";

  app.configuration.router = () =>
    makeRouter(async function* (request) {
      if (request.purpose === "memory") {
        yield { type: "text_delta", text: '{"items":[]}' };
        yield { type: "end", reason: "stop" };
        return;
      }
      if (request.purpose === "guard") {
        yield { type: "text_delta", text: '{"allow":true}' };
        yield { type: "end", reason: "stop" };
        return;
      }
      if (request.context) lastSeenContext = request.context;
      if (
        nextToolCall &&
        request.tools?.length &&
        !request.messages?.some((m) => m.role === "tool")
      ) {
        const call = nextToolCall;
        nextToolCall = null;
        yield { type: "usage", input: 1200, output: 80, cachedInput: 600 };
        yield {
          type: "tool_call",
          call: { id: crypto.randomUUID(), name: call.name, args: call.args },
        };
        yield { type: "end", reason: "tool_use" };
        return;
      }
      yield { type: "usage", input: 1400, output: 110, cachedInput: 700 };
      yield { type: "text_delta", text: "处理完成。" };
      yield { type: "end", reason: "stop" };
    });

  const ask = async (userId: string, text: string, conversationId = "grp-ops") => {
    const { messageId } = await app.connector.simulateBuiltinMock({
      text,
      userId,
      nickname: userId === "admin-1" ? "管理员" : "普通群友",
      conversationId,
      mentionBot: true,
    });
    await app.platform.idle();
    await app.broadcasts.idle();
    const archived = app.store.archive.messages().find((m) => m.message.messageId === messageId)!;
    const run = app.store.runs.forMessage(archived.id)!;
    return { run, nodes: app.store.executions.list(run.id), convKey: archived.conversationKey };
  };

  try {
    await app.app.ready();
    app.store.users.setAccountRole("mock", "admin-1", "admin");

    // 1. Seed a secret on GitHub builtin MCP to prove platform_mcp_status never leaks credentials.
    const builtinsBefore = (
      await app.app.inject({ method: "GET", url: "/api/v1/mcp/builtins" })
    ).json<{ id: string; revision: number }[]>();
    const gh = builtinsBefore.find((b) => b.id === "github")!;
    await app.app.inject({
      method: "PATCH",
      url: "/api/v1/mcp/builtins/github",
      payload: {
        revision: gh.revision,
        enabled: false,
        secrets: { "github.token": "ghp_super_secret_do_not_leak" },
      },
    });
    await app.broadcasts.idle();

    // 2. Member cannot invoke platform_usage_summary.
    nextToolCall = { name: "platform_usage_summary", args: { range: "7d" } };
    const memberRes = await ask("member-1", "查一下全平台 Token 用量");
    assert.equal(memberRes.nodes.find((n) => n.name === "platform_usage_summary")?.state, "failed");

    // 3. Admin queries global token usage via platform_usage_summary.
    nextToolCall = { name: "platform_usage_summary", args: { range: "7d" } };
    const usageRes = await ask("admin-1", "查一下最近 7 天的 Token 消耗");
    const usageOut = usageRes.nodes.find((n) => n.name === "platform_usage_summary")
      ?.output as Record<string, unknown>;
    assert.equal(usageOut.range, "7d");
    assert.ok((usageOut.overall as { callCount: number }).callCount >= 2);
    assert.ok(Array.isArray(usageOut.byAgent));
    assert.ok(Array.isArray(usageOut.byModel));

    // 4. Admin inspects MCP status via platform_mcp_status without secret leakage.
    nextToolCall = { name: "platform_mcp_status", args: {} };
    const mcpStatusRes = await ask("admin-1", "列出所有 MCP 开关状态");
    const mcpStatusOut = mcpStatusRes.nodes.find((n) => n.name === "platform_mcp_status")
      ?.output as { servers: { id: string; enabled: boolean }[] };
    assert.ok(!JSON.stringify(mcpStatusOut).includes("ghp_super_secret_do_not_leak"));
    const ghStatus = mcpStatusOut.servers.find((s) => s.id === "github")!;
    assert.equal(ghStatus.enabled, false);

    // 5. Admin switches GitHub MCP on via platform_mcp_switch + 2-min confirmation.
    nextToolCall = {
      name: "platform_mcp_switch",
      args: { serverId: "github", enabled: true, toolsets: ["repos"] },
    };
    const proposeRes = await ask("admin-1", "开启 github MCP，只开 repos 工具集");
    const codeMatch = /确认\s+([0-9A-F]{8})/.exec(proposeRes.run.output ?? "");
    assert.ok(codeMatch, `expected confirmation code in ${proposeRes.run.output}`);

    const confirmRes = await ask("admin-1", `确认 ${codeMatch[1]}`);
    assert.match(confirmRes.run.output ?? "", /已开启内置 MCP 服务/);
    assert.match(confirmRes.run.output ?? "", /进度与结果/);

    // Verify GitHub MCP is now enabled and silent mcp.changed event includes structured progress steps & result.
    const builtinsAfter = (
      await app.app.inject({ method: "GET", url: "/api/v1/mcp/builtins" })
    ).json<{ id: string; enabled: boolean; toolsets: { id: string; enabled: boolean }[] }[]>();
    const ghAfter = builtinsAfter.find((b) => b.id === "github")!;
    assert.equal(ghAfter.enabled, true);
    assert.equal(ghAfter.toolsets.find((t) => t.id === "repos")?.enabled, true);
    assert.equal(ghAfter.toolsets.find((t) => t.id === "issues")?.enabled, false);

    const sysEventsRes = await app.app.inject({
      method: "GET",
      url: `/api/v1/conversations/${encodeURIComponent(proposeRes.convKey)}/system-events`,
    });
    assert.equal(sysEventsRes.statusCode, 200);
    const sysEvents = sysEventsRes.json<
      {
        kind: string;
        summary: string;
        payload?: {
          outcome?: string;
          steps?: { stage: string; status: string }[];
          result?: { activeToolCount?: number };
        };
      }[]
    >();
    const mcpProgressEvent = sysEvents.find(
      (e) =>
        e.kind === "mcp.changed" &&
        e.summary.includes("github") &&
        Array.isArray(e.payload?.steps) &&
        e.payload!.steps!.length >= 3,
    );
    assert.ok(mcpProgressEvent, "expected structured progress steps on mcp.changed systemEvent");
    assert.equal(mcpProgressEvent.payload?.outcome, "ok");
    assert.ok((mcpProgressEvent.payload?.result?.activeToolCount ?? 0) > 0);

    // Next turn in this group automatically receives `systemEvents` in dynamic context!
    await ask("admin-1", "刚刚改完什么设置？");
    const parsedCtx = JSON.parse(lastSeenContext) as { systemEvents?: { kind: string }[] };
    assert.ok(parsedCtx.systemEvents?.some((e) => e.kind === "mcp.changed"));

    // 6. Admin inspects & assigns subagent MCP tools via platform_agent_mcp_status / platform_agent_mcp_assign.
    nextToolCall = { name: "platform_agent_mcp_status", args: { agentId: "research.agent" } };
    const agentMcpStat = await ask("admin-1", "查看 research.agent 工具分配");
    const agentMcpOut = agentMcpStat.nodes.find((n) => n.name === "platform_agent_mcp_status")
      ?.output as { assignedToolIds: string[]; availableTools: { id: string }[] };
    assert.ok(agentMcpOut.availableTools.some((t) => t.id === "github_repo_info"));

    nextToolCall = {
      name: "platform_agent_mcp_assign",
      args: { agentId: "research.agent", toolIds: ["github_repo_info"] },
    };
    const assignPropose = await ask("admin-1", "只给 research 保留 github_repo_info");
    const assignCode = /确认\s+([0-9A-F]{8})/.exec(assignPropose.run.output ?? "");
    assert.ok(assignCode);
    const assignConfirm = await ask("admin-1", `确认 ${assignCode[1]}`);
    assert.match(assignConfirm.run.output ?? "", /已更新 research\.agent 的 MCP 工具分配/);
    assert.match(assignConfirm.run.output ?? "", /进度与结果/);

    // 7. Admin inspects & configures system.guard via extended agent_get_settings / agent_configure.
    nextToolCall = { name: "agent_get_settings", args: { agentId: "system.guard" } };
    const guardSettings = await ask("admin-1", "查一下工具守卫配置");
    const guardOut = guardSettings.nodes.find((n) => n.name === "agent_get_settings")?.output as {
      agentId: string;
      revision: number;
      guardEnabled: boolean;
    };
    assert.equal(guardOut.agentId, "system.guard");
    assert.equal(guardOut.guardEnabled, false);

    nextToolCall = {
      name: "agent_configure",
      args: { agentId: "system.guard", revision: guardOut.revision, guardEnabled: true },
    };
    const guardPropose = await ask("admin-1", "开启工具守卫模型");
    const guardCode = /确认\s+([0-9A-F]{8})/.exec(guardPropose.run.output ?? "");
    assert.ok(guardCode);
    await ask("admin-1", `确认 ${guardCode[1]}`);
    assert.equal(app.configuration.guardEnabled(), true);

    // 8. Admin queries diagnostics & platform directory (groups + users).
    nextToolCall = {
      name: "platform_diagnostics",
      args: { limit: 5, currentConversationOnly: true },
    };
    const diagRes = await ask("admin-1", "查一下最近失败记录");
    const diagOut = diagRes.nodes.find((n) => n.name === "platform_diagnostics")?.output as {
      failedCount: number;
      failedRuns: unknown[];
    };
    assert.ok(diagOut.failedCount >= 1);

    nextToolCall = { name: "platform_directory", args: { scope: "all" } };
    const dirRes = await ask("admin-1", "列出平台群和身份组");
    const dirOut = dirRes.nodes.find((n) => n.name === "platform_directory")?.output as {
      groups: { name: string }[];
      users: { displayName: string }[];
    };
    assert.ok(dirOut.groups.length >= 1);
    assert.ok(dirOut.users.some((u) => u.displayName === "管理员"));

    // 9. Admin runs live MCP check (sandbox) and receives structured steps + result.
    nextToolCall = { name: "platform_mcp_check", args: { serverId: "sandbox" } };
    const checkRes = await ask("admin-1", "检查 sandbox 状态");
    const checkOut = checkRes.nodes.find((n) => n.name === "platform_mcp_check")?.output as {
      steps: { stage: string }[];
      result?: { serverId: string };
    };
    assert.ok(Array.isArray(checkOut.steps) && checkOut.steps.length >= 2);
    assert.equal(checkOut.result?.serverId, "sandbox");
  } finally {
    await app.app.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("SystemBroadcastService unifies announcements, identity role change notices, and dedup", async () => {
  const directory = await temporaryDirectory("sys-broadcast-events");
  const app = attachTestAuth(
    await createApplication({
      ...makeConfig(directory),
      extensionsMcpCatalog: resolve("../agent-platform-extensions/mcp/catalog.json"),
    }),
  );
  app.configuration.router = () =>
    makeRouter(async function* (request) {
      if (request.purpose === "memory") {
        yield { type: "text_delta", text: '{"items":[]}' };
        yield { type: "end", reason: "stop" };
        return;
      }
      if (request.purpose === "guard") {
        yield { type: "text_delta", text: '{"allow":true}' };
        yield { type: "end", reason: "stop" };
        return;
      }
      if (request.input.includes("系统广播")) {
        yield { type: "text_delta", text: "各位注意啦，今晚十点例行维护 5 分钟哦～" };
        yield { type: "end", reason: "stop" };
        return;
      }
      yield { type: "text_delta", text: "收到。" };
      yield { type: "end", reason: "stop" };
    });

  try {
    await app.app.ready();
    await app.connector.simulateBuiltinMock({
      text: "群A报道",
      userId: "alice",
      nickname: "Alice",
      conversationId: "grp-a",
      mentionBot: false,
    });
    await app.connector.simulateBuiltinMock({
      text: "群B报道",
      userId: "bob",
      nickname: "Bob",
      conversationId: "grp-b",
      mentionBot: false,
    });
    await app.platform.idle();

    const groups = (await app.app.inject({ method: "GET", url: "/api/v1/groups?kind=group" })).json<
      { conversationKey: string; externalGroupId: string }[]
    >();
    const grpA = groups.find((g) => g.externalGroupId === "grp-a")!;
    const grpB = groups.find((g) => g.externalGroupId === "grp-b")!;

    // Subscribe grp-a only.
    await app.app.inject({
      method: "PUT",
      url: "/api/v1/updates/notice-groups",
      payload: [grpA.conversationKey],
    });

    // 1. Broadcast announcement via REST API (agent_activate mode) + dedup check.
    const first = await app.app.inject({
      method: "POST",
      url: "/api/v1/system/broadcasts",
      payload: {
        kind: "platform.announcement",
        mode: "agent_activate",
        title: "维护公告",
        content: "今晚 22:00 维护 5 分钟",
        target: { scope: "subscribed" },
        dedupKey: "maint-2026-12-17",
      },
    });
    assert.equal(first.statusCode, 200);
    const firstBody = first.json<{
      deliveries: { conversationKey: string; state: string; text?: string }[];
    }>();
    assert.equal(firstBody.deliveries.length, 1);
    assert.equal(firstBody.deliveries[0]!.conversationKey, grpA.conversationKey);
    assert.equal(firstBody.deliveries[0]!.state, "sent");
    assert.match(firstBody.deliveries[0]!.text ?? "", /今晚十点例行维护/);

    // Duplicate dedupKey skips re-sending!
    const dup = await app.app.inject({
      method: "POST",
      url: "/api/v1/system/broadcasts",
      payload: {
        kind: "platform.announcement",
        mode: "agent_activate",
        title: "维护公告",
        content: "今晚 22:00 维护 5 分钟",
        target: { scope: "subscribed" },
        dedupKey: "maint-2026-12-17",
      },
    });
    assert.equal(dup.json<{ deliveries: { state: string }[] }>().deliveries[0]!.state, "skipped");

    // 2. Role change via PATCH /users/:id silently injects identity.role_changed ONLY into Alice's group (grp-a), not grp-b!
    const users = (await app.app.inject({ method: "GET", url: "/api/v1/users" })).json<
      { id: string; displayName: string; revision: number }[]
    >();
    const alice = users.find((u) => u.displayName === "Alice")!;
    const patched = await app.app.inject({
      method: "PATCH",
      url: `/api/v1/users/${encodeURIComponent(alice.id)}`,
      payload: { revision: alice.revision, role: "admin" },
    });
    assert.equal(patched.statusCode, 200);
    await app.broadcasts.idle();

    const eventsA = (
      await app.app.inject({
        method: "GET",
        url: `/api/v1/conversations/${encodeURIComponent(grpA.conversationKey)}/system-events`,
      })
    ).json<{ kind: string; summary: string }[]>();
    const eventsB = (
      await app.app.inject({
        method: "GET",
        url: `/api/v1/conversations/${encodeURIComponent(grpB.conversationKey)}/system-events`,
      })
    ).json<{ kind: string; summary: string }[]>();
    assert.ok(
      eventsA.some((e) => e.kind === "identity.role_changed" && e.summary.includes("Alice")),
    );
    assert.equal(
      eventsB.some((e) => e.kind === "identity.role_changed"),
      false,
    );

    // Broadcast history records both announcement and identity change.
    const history = (
      await app.app.inject({ method: "GET", url: "/api/v1/system/broadcasts?limit=10" })
    ).json<{ kind: string }[]>();
    assert.ok(history.some((r) => r.kind === "platform.announcement"));
    assert.ok(history.some((r) => r.kind === "identity.role_changed"));
  } finally {
    await app.app.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("Autonomous update evaluation skips small patch when Agent declines and enforces major upgrade with broadcast", async () => {
  const directory = await temporaryDirectory("auto-update-eval");
  let currentVersion = "v1.0.0";
  let latestVersion = "v1.0.1";
  let triggerCount = 0;

  const updates: UpdateControl = {
    status: async () => ({
      version: currentVersion,
      targetVersion: null,
      state: "current",
      checkedAt: new Date().toISOString(),
    }),
    inspect: async () => ({
      version: latestVersion,
      newer: true,
      checkedAt: new Date().toISOString(),
    }),
    requestCheck: () => {
      triggerCount++;
      return true;
    },
  };

  const app = attachTestAuth(
    await createApplication(makeConfig(directory), { updates, trial: false }),
  );
  try {
    await app.app.ready();
    await app.connector.simulateBuiltinMock({
      text: "登记订阅群",
      userId: "alice",
      nickname: "Alice",
      conversationId: "grp-updates",
      mentionBot: false,
    });
    await app.platform.idle();
    const convKey = conversationKey(BUILTIN_MOCK_CONNECTOR_ID, {
      platform: "mock",
      conversationId: "grp-updates",
      kind: "group",
    });
    await app.app.inject({
      method: "PUT",
      url: "/api/v1/updates/notice-groups",
      payload: [convKey],
    });

    // Case 1: Small patch v1.0.0 -> v1.0.1 — Agent autonomously invokes sys_skip_update.
    app.configuration.router = () =>
      makeRouter(async function* (request) {
        if (
          request.tools?.some((t) => t.name === "sys_skip_update") &&
          !request.messages?.some((m) => m.role === "tool")
        ) {
          yield {
            type: "tool_call",
            call: {
              id: "skip-1",
              name: "sys_skip_update",
              args: { reason: "仅补丁小版本，暂缓更新免打扰群友" },
            },
          };
          yield { type: "end", reason: "tool_use" };
          return;
        }
        yield { type: "text_delta", text: "已跳过小版本更新" };
        yield { type: "end", reason: "stop" };
      });

    const patchRes = await app.app.inject({
      method: "POST",
      url: "/api/v1/system/updates/evaluate",
      payload: { autoApply: true, allowBroadcast: true },
    });
    assert.equal(patchRes.statusCode, 200);
    const patchBody = patchRes.json<{
      decision: {
        semverDiff: string;
        shouldUpdate: boolean;
        shouldBroadcast: boolean;
        triggeredUpdate: boolean;
        usedModel: boolean;
      };
      broadcast: unknown;
    }>();
    assert.equal(patchBody.decision.semverDiff, "patch");
    assert.equal(patchBody.decision.shouldUpdate, false);
    assert.equal(patchBody.decision.shouldBroadcast, false);
    assert.equal(patchBody.decision.triggeredUpdate, false);
    assert.equal(patchBody.decision.usedModel, true);
    assert.equal(patchBody.broadcast, null);
    assert.equal(triggerCount, 0);

    // Case 2: Major version v1.0.0 -> v2.0.0 — Agent triggers update + broadcasts to subscribed group!
    latestVersion = "v2.0.0";
    app.configuration.router = () =>
      makeRouter(async function* (request) {
        if (
          request.tools?.some((t) => t.name === "sys_trigger_update") &&
          !request.messages?.some((m) => m.role === "tool")
        ) {
          yield {
            type: "tool_call",
            call: {
              id: "upd-2",
              name: "sys_trigger_update",
              args: {
                reason: "检测到跨大版本 v2.0.0，立即升级并通知群友",
                broadcast: true,
                broadcastText: "大版本 v2.0.0 来啦，我正在自动更新，马上回来找你们～",
              },
            },
          };
          yield { type: "end", reason: "tool_use" };
          return;
        }
        yield { type: "text_delta", text: "已发起大版本更新" };
        yield { type: "end", reason: "stop" };
      });

    const majorRes = await app.app.inject({
      method: "POST",
      url: "/api/v1/system/updates/evaluate",
      payload: { autoApply: true, allowBroadcast: true },
    });
    assert.equal(majorRes.statusCode, 200);
    const majorBody = majorRes.json<{
      decision: {
        semverDiff: string;
        shouldUpdate: boolean;
        shouldBroadcast: boolean;
        triggeredUpdate: boolean;
        usedModel: boolean;
      };
      broadcast: { deliveries: { state: string; text?: string }[] } | null;
    }>();
    assert.equal(majorBody.decision.semverDiff, "major");
    assert.equal(majorBody.decision.shouldUpdate, true);
    assert.equal(majorBody.decision.shouldBroadcast, true);
    assert.equal(majorBody.decision.triggeredUpdate, true);
    assert.equal(majorBody.decision.usedModel, true);
    assert.equal(triggerCount, 1);
    assert.equal(majorBody.broadcast?.deliveries[0]?.state, "sent");
    assert.match(majorBody.broadcast?.deliveries[0]?.text ?? "", /v2\.0\.0/);

    const selfMsgs = app.store.archive.messages().filter((m) => m.self);
    assert.equal(selfMsgs.length, 1);
    assert.match(messageText(selfMsgs[0]!.message), /v2\.0\.0/);
  } finally {
    await app.app.close();
    await rm(directory, { recursive: true, force: true });
  }
});
