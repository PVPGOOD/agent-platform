import assert from "node:assert/strict";
import test from "node:test";
import { agentToolCatalog } from "@agent-platform/core";
import { agentCatalog, delegationTemplates } from "@agent-platform/domains";
import {
  extractParamAnnotations,
  formatToolParam,
  sandboxPatchFileSchema,
  ToolPolicyError,
  ToolRegistry,
  type SubagentSpawnInput,
  type ToolContext,
} from "@agent-platform/tools";

test("the tool catalog advertises only registered templates allowed for the caller", async () => {
  assert.deepEqual(
    agentCatalog.map(({ agent, kind }) => [agent.id, kind]),
    [
      ["chat.main", "main"],
      ["worker.fast", "subagent"],
      ["worker.heavy", "subagent"],
      ["system.guard", "internal"],
      ["system.router", "internal"],
      ["system.memory", "background"],
    ],
  );
  assert.deepEqual(
    delegationTemplates("chat.main").map((entry) => entry.agent.id),
    ["worker.fast", "worker.heavy"],
  );
  for (const id of ["worker.fast", "worker.heavy", "system.guard", "unregistered"]) {
    assert.deepEqual(delegationTemplates(id), []);
    assert.ok(!agentToolCatalog(id).some(({ contract }) => contract.name === "subagent_spawn"));
  }

  const audit: boolean[] = [];
  const registry = new ToolRegistry((entry) => audit.push(entry.ok));
  let calls = 0;
  let lastInput: SubagentSpawnInput | undefined;
  for (const entry of agentToolCatalog("chat.main")) {
    registry.register(
      entry.bind({
        read: () => [],
        subagentSpawn: async (input) => {
          calls++;
          lastInput = input;
          return { tier: input.tier, tasks: input.tasks };
        },
      }),
    );
  }
  const context: ToolContext = {
    actorId: "test-user",
    role: "admin",
    conversationId: "test-conversation",
    runId: "test-run",
    allowedTools: ["subagent_spawn"],
    signal: new AbortController().signal,
  };
  const allowed = { tier: "fast", tasks: ["verify official docs"] };
  await assert.rejects(
    registry.call("subagent_spawn", { ...allowed, tier: "system.guard" }, context),
  );
  await assert.rejects(
    registry.call("subagent_spawn", allowed, { ...context, allowedTools: [] }),
    ToolPolicyError,
  );
  assert.equal(calls, 0);
  assert.deepEqual(await registry.call("subagent_spawn", allowed, context), allowed);
  assert.equal(calls, 1);
  assert.deepEqual(
    await registry.call(
      "subagent_spawn",
      { ...allowed, budget: { wallMs: 90_000, maxOutputTokens: 16_384, reasoningEffort: "high" } },
      context,
    ),
    allowed,
  );
  assert.deepEqual(lastInput?.budget, {
    wallMs: 90_000,
    maxOutputTokens: 16_384,
    reasoningEffort: "high",
  });
  await assert.rejects(
    registry.call(
      "subagent_spawn",
      { ...allowed, depth: "quick", maxToolCalls: 16, maxToolRounds: 6 },
      context,
    ),
  );
  assert.deepEqual(audit, [false, false, true, true, false]);
});

test("compact patch signatures show required edit fields without copying nested schemas", () => {
  const params = extractParamAnnotations(sandboxPatchFileSchema);
  assert.equal(formatToolParam("edits", params.edits!), "edits?:{target,replacement}[]");
  for (const required of [[], ["a", "b", "c", "d", "e"], ["bad}field"], [null]]) {
    const schema = { properties: { rows: { type: "array", items: { type: "object", required } } } };
    assert.equal(formatToolParam("rows", extractParamAnnotations(schema).rows!), "rows?:object[]");
  }
});
