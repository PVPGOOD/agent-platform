import assert from "node:assert/strict";
import test from "node:test";
import type { ExecutionNode, RunRecord } from "@agent-platform/store";
import { compare, evaluate } from "./regression/report.js";
import { scenarios } from "./regression/scenarios.js";
import { parseToolMappings, resolveTool } from "./regression/tools.js";

const startedAt = "2026-01-01T00:00:00.000Z";
const run: RunRecord = {
  id: "run",
  ticketId: "ticket",
  conversationKey: "test",
  messageId: "message",
  actorId: "member",
  createdAt: startedAt,
  updatedAt: startedAt,
  state: "done",
  modelId: "configured-model",
  trace: [],
};
const root: ExecutionNode = {
  id: "agent",
  runId: run.id,
  parentId: null,
  kind: "agent",
  agentId: "chat.main",
  name: "chat.main",
  state: "done",
  startedAt,
  durationMs: 100,
};
const model: ExecutionNode = {
  ...root,
  id: "model",
  parentId: root.id,
  kind: "llm",
  modelId: "configured-model",
  remoteModelId: "remote-model",
  providerId: "provider",
  simulated: false,
  request: { tools: [{ name: "math_calculate" }] },
};

test("basic regression covers inventory and a self-introduction without tools", () => {
  assert.deepEqual(
    scenarios.filter(({ basic }) => basic).map(({ id }) => id),
    ["tool-discovery", "self-introduction"],
  );
  const intro = scenarios.find(({ id }) => id === "self-introduction")!;
  const answer = { ...run, output: "我是群聊助手，可以帮你总结消息、回答问题。" };
  assert.equal(evaluate(intro, answer, [root, model], 100).passed, true);
  assert.equal(evaluate(intro, { ...answer, output: "你好！" }, [root, model], 100).passed, false);
  const tool: ExecutionNode = {
    ...root,
    id: "tool",
    parentId: model.id,
    kind: "tool",
    name: "conversation_read",
  };
  assert.equal(evaluate(intro, answer, [root, model, tool], 100).passed, false);
});

test("tool discovery uses the request snapshot and keeps missing TTFT unknown", () => {
  const discovery = scenarios.find(({ id }) => id === "tool-discovery")!;
  const result = evaluate(discovery, { ...run, output: '["math_calculate"]' }, [root, model], 123);
  assert.equal(result.passed, true);
  assert.equal(result.metrics.firstModelTokenMs, null);
  assert.equal(compare(result, result).deliveryDeltaMs, 0);
  assert.equal(compare(result, result).firstModelTokenDeltaMs, null);
  assert.equal(compare(result, result, false).deliveryDeltaMs, null);
  assert.equal(
    evaluate(discovery, { ...run, output: '["prefabricated"]' }, [root, model], 123).passed,
    false,
  );
  assert.equal(
    evaluate(
      discovery,
      { ...run, output: '["math_calculate"]' },
      [root, { ...model, simulated: true }],
      123,
    ).passed,
    false,
  );
});

test("a model claiming the right answer does not substitute for guarded tool execution", () => {
  const calculation = scenarios.find(({ id }) => id === "guarded-calculation")!;
  const tool: ExecutionNode = {
    ...root,
    id: "tool",
    parentId: model.id,
    kind: "tool",
    name: "math_calculate",
  };
  const guard: ExecutionNode = { ...root, id: "guard", parentId: tool.id, agentId: "system.guard" };
  const success = { ...run, output: "3973" };
  assert.equal(evaluate(calculation, success, [root, model], 100).passed, false);
  assert.equal(evaluate(calculation, success, [root, model, tool, guard], 100).passed, true);
  const failed = evaluate(
    calculation,
    { ...run, state: "failed" },
    [root, model, { ...tool, state: "failed" }, { ...guard, state: "failed" }],
    null,
  );
  assert.equal(failed.passed, false);
  assert.equal(failed.tools[0]?.guard, "failed");
  assert.ok(failed.failures.includes("守卫请求失败：math_calculate"));
});

test("live search requires an approved tool and a citation from its actual result", () => {
  const mapping = parseToolMappings(["web-search=search/query"]);
  const toolView = {
    id: "mcp_query",
    remoteName: "query",
    description: "",
    inputSchema: {},
    supported: true,
    approval: null,
  };
  const catalog = {
    agentIds: ["chat.main"],
    servers: [{ id: "search", revision: 1, tools: [toolView] }],
  };
  assert.ok("reason" in resolveTool("web-search", "chat.main", mapping, catalog));
  const approved = {
    ...catalog,
    servers: [
      {
        ...catalog.servers[0]!,
        tools: [
          {
            ...toolView,
            approval: { readOnly: true as const, agentId: "chat.main", allowedArguments: [] },
          },
        ],
      },
    ],
  };
  const target = resolveTool("web-search", "chat.main", mapping, approved);
  if ("reason" in target) assert.fail(target.reason);
  const scenario = scenarios.find(({ id }) => id === "fresh-web-search")!;
  const answer = { ...run, output: "v24.12.0 https://nodejs.org/example" };
  const tool: ExecutionNode = {
    ...root,
    id: "tool",
    parentId: model.id,
    kind: "tool",
    name: target.id,
    output: { text: ["v24.12.0 https://nodejs.org/example"] },
  };
  const guard: ExecutionNode = { ...root, id: "guard", parentId: tool.id, agentId: "system.guard" };
  const nodes = [root, model, tool, guard];
  assert.equal(evaluate(scenario, answer, nodes, 100, target).passed, true);
  assert.equal(evaluate(scenario, answer, [root, model], 100, target).passed, false);
  assert.equal(
    evaluate(
      scenario,
      { ...answer, output: "v24.12.0 https://example.org/unrelated" },
      nodes,
      100,
      target,
    ).passed,
    false,
  );
});
