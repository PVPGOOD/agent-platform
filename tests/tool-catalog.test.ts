import assert from "node:assert/strict";
import test from "node:test";
import { agentToolCatalog } from "@agent-platform/core";
import { agentCatalog, delegationTemplates } from "@agent-platform/domains";
import { ToolPolicyError, ToolRegistry, type ToolContext } from "@agent-platform/tools";

test("the tool catalog advertises only registered templates allowed for the caller", async () => {
  assert.deepEqual(
    agentCatalog.map(({ agent, kind }) => [agent.id, kind]),
    [
      ["chat.main", "main"],
      ["research.summarizer", "subagent"],
      ["research.web", "subagent"],
      ["research.dig", "subagent"],
      ["research.math", "subagent"],
      ["coding.specialist", "subagent"],
      ["system.guard", "internal"],
      ["system.memory", "background"],
    ],
  );
  assert.equal(delegationTemplates("chat.main")[0]?.agent.id, "research.summarizer");
  for (const id of ["research.summarizer", "system.guard", "unregistered"]) {
    assert.deepEqual(delegationTemplates(id), []);
    assert.ok(!agentToolCatalog(id).some(({ contract }) => contract.name === "agent_delegate"));
  }

  const audit: boolean[] = [];
  const registry = new ToolRegistry((entry) => audit.push(entry.ok));
  let calls = 0;
  for (const entry of agentToolCatalog("chat.main")) {
    registry.register(
      entry.bind({
        read: () => [],
        delegate: async (template, tasks) => {
          calls++;
          return { template, tasks };
        },
      }),
    );
  }
  const context: ToolContext = {
    actorId: "test-user",
    role: "admin",
    conversationId: "test-conversation",
    runId: "test-run",
    allowedTools: ["agent_delegate"],
    signal: new AbortController().signal,
  };
  const allowed = { template: "summarizer", tasks: ["summary"] };
  await assert.rejects(
    registry.call("agent_delegate", { ...allowed, template: "system.guard" }, context),
  );
  await assert.rejects(
    registry.call("agent_delegate", allowed, { ...context, allowedTools: [] }),
    ToolPolicyError,
  );
  assert.equal(calls, 0);
  assert.deepEqual(await registry.call("agent_delegate", allowed, context), allowed);
  assert.equal(calls, 1);
  assert.deepEqual(audit, [false, false, true]);
});
