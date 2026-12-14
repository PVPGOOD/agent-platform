import assert from "node:assert/strict";
import test from "node:test";
import { AgentPlatform, agentToolCatalog } from "@agent-platform/core";
import { defaultModelConfiguration, ModelRouter, type ModelProvider } from "@agent-platform/models";
import { PlatformStore } from "@agent-platform/store";
import type { ToolCatalogEntry } from "@agent-platform/tools";
import { event, waitFor } from "./helpers.js";

test("research uses its own model and guarded evidence, then resumes the original Run once", async () => {
  const store = new PlatformStore(":memory:");
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tool: ToolCatalogEntry = {
    assigned: true,
    contract: {
      name: "mcp_prices",
      description: "Read sample prices",
      requiredRole: "member",
      risk: "read",
      scope: "conversation",
      idempotent: true,
      sideEffects: false,
      timeoutMs: 10_000,
    },
    bind() {
      return {
        contract: this.contract,
        parseInput: (input) => input,
        handler: async () => {
          await gate;
          return { text: ["Sample price 100, https://example.org/prices"] };
        },
      };
    },
  };
  let n = 0;
  const provider: ModelProvider = {
    id: "mock",
    simulated: true,
    async health() {
      return { ok: true };
    },
    async *stream(request) {
      const result = request.messages?.find(({ role }) => role === "tool")?.content;
      if (request.purpose === "guard") {
        assert.equal(request.modelId, "mock-chat");
        yield { type: "text_delta", text: '{"allow":true}' };
      } else if (request.purpose === "extract") {
        assert.equal(request.modelId, "worker");
        assert.equal(request.context, "");
        assert.deepEqual(
          request.tools?.map(({ name }) => name),
          ["artifact_grep", "artifact_read", "mcp_prices"],
        );
        if (!result) {
          yield { type: "tool_call", call: { id: "price", name: "mcp_prices", args: {} } };
        } else {
          const { evidenceId } = JSON.parse(result) as { evidenceId: string };
          yield {
            type: "text_delta",
            text: JSON.stringify({
              findings: "Sample price 100",
              evidenceIds: [request.input.includes("unfounded") ? "fake" : evidenceId],
              gaps: [],
            }),
          };
        }
      } else {
        assert.equal(request.modelId, "mock-chat");
        if (result) {
          n++;
          assert.match(result, /Sample price 100/);
          assert.match(result, /"status":"failed"/);
          yield {
            type: "text_delta",
            text: "One source reported 100; the other task was incomplete.",
          };
        } else if (request.input.includes("research")) {
          yield {
            type: "tool_call",
            call: {
              id: "delegate",
              name: "agent_delegate",
              args: { template: "web_research", tasks: ["price", "unfounded"] },
            },
          };
        } else yield { type: "text_delta", text: "Independent answer." };
      }
      yield { type: "end", reason: "stop" };
    },
  };
  const platform = new AgentPlatform(
    store,
    () =>
      new ModelRouter(new Map([["mock", provider]]), {
        ...defaultModelConfiguration,
        models: [
          ...defaultModelConfiguration.models,
          {
            modelId: "worker",
            providerId: "mock",
            description: "worker fixture",
            contextWindow: 4096,
          },
        ],
        agentRoutes: { "research.web": ["worker"] },
      }),
    { ready: () => true, send: async () => ({ messageId: crypto.randomUUID() }) },
    "bot",
    undefined,
    (id) => [...agentToolCatalog(id), ...(id === "research.web" ? [tool] : [])],
  );
  try {
    platform.receive("mock", event(1, "research"));
    await waitFor(() =>
      store.runs
        .list()
        .some((run) =>
          store.executions
            .list(run.id)
            .some((node) => node.name === "mcp_prices" && node.state === "running"),
        ),
    );
    const research = store.runs.list()[0]!;
    const next = event(2, "quick question");
    next.payload.message.sender.userId = "bob";
    platform.receive("mock", next);
    await waitFor(() => store.runs.list().some((run) => run.output === "Independent answer."));
    assert.equal(store.runs.get(research.id)?.state, "running");
    release();
    await platform.idle();
    assert.equal(n, 1);
    assert.equal(store.runs.get(research.id)?.state, "done");
    const nodes = store.executions.list(research.id);
    assert.equal(nodes.filter((node) => node.kind === "dispatch").length, 1);
    assert.equal(
      nodes.filter((node) => node.name === "mcp_prices" && node.state === "done").length,
      2,
    );
    assert.equal(
      nodes.filter(
        (node) =>
          node.kind === "agent" && node.agentId === "research.web" && node.state === "failed",
      ).length,
      1,
    );
    assert.equal(
      store.deliveries.list().filter((delivery) => delivery.runId === research.id).length,
      1,
    );
    assert.equal(
      store.runs.get(research.id)?.trace.filter(({ stage }) => stage === "subagent.resumed").length,
      1,
    );
  } finally {
    release();
    await platform.stop();
    store.close();
  }
});
