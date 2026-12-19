import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import test from "node:test";
import { AgentPlatform, agentToolCatalog } from "@agent-platform/core";
import {
  defaultModelConfiguration,
  ModelRouter,
  type ModelProvider,
  type ModelRequest,
} from "@agent-platform/models";
import { PlatformStore } from "@agent-platform/store";
import type { ToolCatalogEntry } from "@agent-platform/tools";
import { event, waitFor } from "./helpers.js";

test("research uses its own model, persists full results to disk for secondary retrieval, and compacts polluted turns selectively", async () => {
  const store = new PlatformStore(":memory:");
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let webCalls = 0;
  const searchTool: ToolCatalogEntry = {
    assigned: true,
    contract: {
      name: "web_search",
      description: "Search public web",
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
        handler: async (input) => {
          webCalls++;
          await gate;
          return {
            query: (input as { query?: string })?.query ?? "nvidia",
            results: [
              {
                title: "NVIDIA Blackwell Ultra Launch",
                url: "https://nvidianews.nvidia.com/blackwell-ultra",
                snippet: "Blackwell Ultra ships with 288GB HBM3e and 15 PFLOPS FP4.",
              },
            ],
          };
        },
      };
    },
  };

  let mainResumed = 0;
  let capturedRecordId = "";
  const seenRequests: ModelRequest[] = [];
  const provider: ModelProvider = {
    id: "mock",
    simulated: true,
    async health() {
      return { ok: true };
    },
    async *stream(request) {
      seenRequests.push(request);
      const toolMsg = request.messages?.filter(({ role }) => role === "tool").at(-1)?.content;
      if (request.purpose === "guard") {
        assert.equal(request.modelId, "mock-chat");
        yield { type: "text_delta", text: '{"allow":true}' };
      } else if (request.purpose === "extract") {
        assert.equal(request.modelId, "worker");
        assert.deepEqual(JSON.parse(request.context ?? "{}"), {
          availableTools: { web: ["search"] },
        });
        assert.deepEqual(
          request.tools?.map(({ name }) => name),
          [
            "knowledge_search",
            "research_search",
            "research_read",
            "skills_read",
            "artifact_grep",
            "artifact_read",
            "tool_discover",
            "tool_call",
            "tool_exec",
          ],
        );
        if (!toolMsg) {
          assert.doesNotMatch(request.system ?? "", /本次子任务动态预算/);
          assert.match(request.cache?.volatileTail ?? "", /本次子任务动态预算/);
          yield {
            type: "tool_call",
            call: {
              id: "search-1",
              name: "tool_call",
              args: { tool: "web.search", args: { query: "NVIDIA Blackwell Ultra" } },
            },
          };
          yield { type: "usage", input: 75_000, output: 50 };
          yield { type: "end", reason: "tool_use" };
          return;
        } else {
          assert.equal(request.toolChoice, "none");
          const parsed = JSON.parse(toolMsg) as { recordId: string; archivedLocally: boolean };
          assert.equal(parsed.archivedLocally, true);
          assert.match(parsed.recordId, /^res_/);
          capturedRecordId = parsed.recordId;
          yield {
            type: "text_delta",
            text: `NVIDIA Blackwell Ultra 配备 288GB HBM3e（https://nvidianews.nvidia.com/blackwell-ultra，recordId=${parsed.recordId}）`,
          };
        }
      } else {
        assert.equal(request.modelId, "mock-chat");
        // Main agent must NEVER receive raw web_search directly.
        assert.ok(!request.tools?.some(({ name }) => name === "web_search"));
        if (request.input.includes("二次检索")) {
          if (!toolMsg) {
            yield {
              type: "tool_call",
              call: {
                id: "local-search",
                name: "research_search",
                args: { query: "Blackwell 288GB" },
              },
            };
          } else {
            const { evidence } = JSON.parse(toolMsg) as {
              evidence: { recordId: string; url: string; excerpt: string }[];
            };
            assert.equal(evidence[0]?.recordId, capturedRecordId);
            assert.equal(evidence[0]?.url, "https://nvidianews.nvidia.com/blackwell-ultra");
            assert.match(evidence[0]?.excerpt ?? "", /15 PFLOPS FP4/);
            yield { type: "text_delta", text: "从本地落盘记录查到了：15 PFLOPS FP4。" };
          }
        } else if (toolMsg) {
          mainResumed++;
          assert.match(toolMsg, /288GB HBM3e/);
          yield {
            type: "text_delta",
            text: `刚刚查完 NVIDIA 最新资讯：Blackwell Ultra 配备 288GB HBM3e 与 15 PFLOPS FP4。${"详细新闻参数背景".repeat(40)} TAIL_LONG_NEWS_DUMP`,
          };
        } else if (request.input.includes("查一下 NVIDIA")) {
          yield {
            type: "tool_call",
            call: {
              id: "delegate",
              name: "agent_delegate",
              args: { template: "research", tasks: ["查 NVIDIA 最新 Blackwell Ultra 资讯"] },
            },
          };
        } else {
          yield { type: "text_delta", text: "Independent answer." };
        }
      }
      yield { type: "end", reason: "stop" };
    },
  };

  let echoSeq = 100;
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
            contextWindow: 128_000,
          },
        ],
        agentRoutes: { "research.agent": ["worker"] },
      }),
    {
      ready: () => true,
      send: async (_connectorId, action) => {
        const messageId = `bot-${++echoSeq}`;
        const echo = event(
          store.archive.ack("mock") + 1,
          action.payload.segments.map((s) => (s.type === "text" ? s.text : "")).join(""),
          false,
        );
        echo.payload.self = true;
        echo.payload.message.messageId = messageId;
        echo.payload.message.sender.userId = "bot";
        echo.payload.message.conversation = action.payload.conversation;
        echo.payload.message.segments = action.payload.segments;
        store.archive.ingest("mock", echo);
        return { messageId };
      },
    },
    "bot",
    undefined,
    (id) => [
      ...agentToolCatalog(id),
      ...(id === "chat.main" || id === "research.agent" ? [searchTool] : []),
    ],
  );

  try {
    // 1. Dispatch research while another independent turn runs concurrently.
    platform.receive("mock", event(1, "查一下 NVIDIA 最新资讯"));
    await waitFor(() =>
      store.runs
        .list()
        .some((run) =>
          store.executions
            .list(run.id)
            .some((node) => node.name === "web_search" && node.state === "running"),
        ),
    );
    const researchRun = store.runs.list()[0]!;
    const other = event(2, "quick question");
    other.payload.message.sender.userId = "bob";
    platform.receive("mock", other);
    await waitFor(() => store.runs.list().some((run) => run.output === "Independent answer."));
    assert.equal(store.runs.get(researchRun.id)?.state, "running");

    release();
    await platform.idle();
    assert.equal(mainResumed, 1);
    assert.equal(webCalls, 1);
    assert.equal(store.runs.get(researchRun.id)?.state, "done");

    // Verify full local disk persistence + SQLite index + tainted turn tracking.
    assert.ok(capturedRecordId);
    const meta = store.research.get(capturedRecordId);
    assert.ok(meta);
    assert.ok(existsSync(meta.filePath));
    assert.deepEqual(meta.urls, ["https://nvidianews.nvidia.com/blackwell-ultra"]);
    const convKey = meta.conversationKey;
    const taintedBefore = store.research.listTaintedTurns(convKey, true);
    assert.equal(taintedBefore.length, 1);
    assert.deepEqual(taintedBefore[0]!.recordIds, [capturedRecordId]);

    // 2. Follow-up secondary retrieval hits local .data/research/ with ZERO additional web_search calls!
    const followUp = event(store.archive.ack("mock") + 1, "二次检索一下刚才那个 FP4 参数");
    platform.receive("mock", followUp);
    await platform.idle();
    assert.equal(webCalls, 1);
    const localRun = store.runs.list()[0]!;
    assert.match(localRun.output!, /15 PFLOPS FP4/);
    assert.deepEqual(
      store.executions
        .list(localRun.id)
        .filter(({ kind }) => kind === "tool")
        .map(({ name }) => name),
      ["research_search"],
    );

    // 3. After >=2 newer user turns, the polluted NVIDIA research turn is automatically compacted
    //    into a 1-line pointer with recordId while normal chat turns remain intact!
    const turnAfter = event(store.archive.ack("mock") + 1, "聊聊别的正常话题");
    platform.receive("mock", turnAfter);
    await platform.idle();
    assert.equal(store.research.listTaintedTurns(convKey, true).length, 0);

    // Next turn sees the compacted 1-line research pointer (not the bulky news dump), while normal messages remain raw.
    seenRequests.length = 0;
    platform.receive("mock", event(store.archive.ack("mock") + 1, "确认下现在上下文"));
    await platform.idle();
    const mainReq = seenRequests.find((r) => r.purpose === "synth")!;
    const serializedHistory = JSON.stringify(mainReq.messages);
    assert.match(serializedHistory, /已压缩联网调研回复/);
    assert.match(serializedHistory, new RegExp(capturedRecordId));
    assert.doesNotMatch(serializedHistory, /TAIL_LONG_NEWS_DUMP/);
    assert.match(serializedHistory, /聊聊别的正常话题/);
  } finally {
    release();
    await platform.stop();
    store.close();
  }
});

test("two-wave parallel research deduplicates tasks and injects siblingTasks + alreadyCovered scope", async () => {
  const store = new PlatformStore(":memory:");
  const searchTool: ToolCatalogEntry = {
    assigned: true,
    contract: {
      name: "web_search",
      description: "Search public web",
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
        handler: async () => ({
          query: "subq ai",
          results: [
            {
              url: "https://example.ai/subq-pricing",
              title: "SubQ Official Pricing",
              snippet: "SubQ AI free tier overview.",
            },
          ],
        }),
      };
    },
  };

  const researchContexts: { input: string; context: string }[] = [];
  let wave = 0;
  const provider: ModelProvider = {
    id: "mock",
    simulated: true,
    async health() {
      return { ok: true };
    },
    async *stream(request) {
      const toolMsg = request.messages?.filter(({ role }) => role === "tool").at(-1)?.content;
      if (request.purpose === "guard") {
        yield { type: "text_delta", text: '{"allow":true}' };
      } else if (request.purpose === "extract") {
        if (!toolMsg) {
          researchContexts.push({ input: request.input, context: request.context ?? "" });
          if (request.input.includes("摸底")) {
            yield {
              type: "tool_call",
              call: { id: "w1-search", name: "web_search", args: { query: "subq ai" } },
            };
          } else {
            yield { type: "text_delta", text: `完成专属调研：${request.input}` };
          }
        } else {
          yield {
            type: "text_delta",
            text: "摸底完成：SubQ 是 AI 服务商，官网 https://example.ai/subq-pricing，常见渠道含 OpenCode 与 CommandGoat。",
          };
        }
      } else {
        if (!toolMsg) {
          wave = 1;
          yield {
            type: "tool_call",
            call: {
              id: "delegate-w1",
              name: "agent_delegate",
              args: { template: "research", tasks: ["摸底确认 SubQ 实体与官网"] },
            },
          };
        } else if (wave === 1) {
          wave = 2;
          // Intentionally include a duplicate task to verify batch deduplication.
          yield {
            type: "tool_call",
            call: {
              id: "delegate-w2",
              name: "agent_delegate",
              args: {
                template: "research",
                tasks: [
                  "核实 OpenCode 渠道是否仍免费",
                  "核实 CommandGoat 与其他托管渠道现状",
                  "核实 OpenCode 渠道是否仍免费",
                ],
              },
            },
          };
        } else {
          yield { type: "text_delta", text: "已按两阶段并发核实全部渠道结论。" };
        }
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
            contextWindow: 128_000,
          },
        ],
        agentRoutes: { "research.agent": ["worker"] },
      }),
    {
      ready: () => true,
      async send() {
        return { messageId: "out-w2" };
      },
    },
    "bot",
    undefined,
    (agentId) => [
      ...agentToolCatalog(agentId),
      ...(agentId === "research.agent" ? [searchTool] : []),
    ],
  );

  try {
    platform.receive("mock", event(1, "subq 现在免费了吗"));
    await platform.idle();

    // 1 wave-1 worker + 2 deduplicated wave-2 workers (3rd duplicate dropped).
    assert.equal(researchContexts.length, 3);
    assert.deepEqual(JSON.parse(researchContexts[0]!.context), {
      availableTools: { web: ["search"] },
    });

    const wave2A = JSON.parse(researchContexts[1]!.context) as {
      researchScope: {
        workerIndex: number;
        totalWorkers: number;
        siblingTasks: string[];
        alreadyCovered: { urls: string[]; queries: string[] };
      };
    };
    const wave2B = JSON.parse(researchContexts[2]!.context) as {
      researchScope: {
        workerIndex: number;
        totalWorkers: number;
        siblingTasks: string[];
        alreadyCovered: { urls: string[]; queries: string[] };
      };
    };

    assert.equal(wave2A.researchScope.totalWorkers, 2);
    assert.equal(wave2B.researchScope.totalWorkers, 2);
    assert.ok(wave2A.researchScope.siblingTasks.some((t) => t.includes("CommandGoat")));
    assert.ok(wave2B.researchScope.siblingTasks.some((t) => t.includes("OpenCode")));
    assert.ok(wave2A.researchScope.alreadyCovered.urls.includes("https://example.ai/subq-pricing"));
    assert.ok(wave2A.researchScope.alreadyCovered.queries.some((q) => q.includes("subq")));
  } finally {
    await platform.stop();
    store.close();
  }
});
