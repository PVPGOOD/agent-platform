import { restoreGuides } from "../packages/core/src/agents/skill-reuse.js";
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
import { PayloadRefTable, type ToolCatalogEntry } from "@agent-platform/tools";
import { restoreBenchmarkLinks, TaskEvidence } from "../packages/core/src/agents/task-evidence.js";
import { researchSession } from "../packages/core/src/agents/research-session.js";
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
  let sessionId = "";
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
      } else if (request.purpose === "extract" && request.input === "核实功耗") {
        assert.match(
          request.cache?.volatileTail ?? "",
          /已读指南要点[\s\S]*github-api-guide[\s\S]*筛选窗口/,
        );
        const prior = JSON.parse(request.context!).resumedResearch.rounds[0];
        assert.deepEqual(prior.recordIds, [capturedRecordId]);
        assert.match(prior.findings[0], /尚未核实功耗上限/);
        yield { type: "text_delta", text: "当前资料未列功耗上限" };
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
            call: { id: "guide", name: "skills_read", args: { names: ["github-api-guide"] } },
          };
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
            text: `NVIDIA Blackwell Ultra 配备 288GB HBM3e（https://nvidianews.nvidia.com/blackwell-ultra，recordId=${parsed.recordId}）${"背景".repeat(530)}。尚未核实功耗上限。`,
          };
        }
      } else {
        assert.equal(request.modelId, "mock-chat");
        // Main agent must NEVER receive raw web_search directly.
        assert.ok(!request.tools?.some(({ name }) => name === "web_search"));
        if (request.input.includes("生命周期")) {
          const close = request.input.includes("关闭");
          if (!toolMsg) {
            yield {
              type: "tool_call",
              call: {
                id: "lifecycle",
                name: close ? "agent_destroy" : "agent_resume",
                args: close ? { sessionId } : { sessionId, task: "核实功耗" },
              },
            };
          } else {
            yield {
              type: "text_delta",
              text: toolMsg.includes("unavailable")
                ? "不可用"
                : toolMsg.includes("destroyed")
                  ? "已关闭"
                  : toolMsg.includes("当前资料未列功耗上限")
                    ? "已续接"
                    : "交接异常",
            };
          }
        } else if (request.input.includes("二次检索")) {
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
          sessionId = JSON.parse(toolMsg).sessionId;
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

    const session = researchSession(store, store.runs.get(researchRun.id)!);
    assert.match(session.rounds[0]!.findings[0]!, /288GB HBM3e/);
    assert.doesNotMatch(session.rounds[0]!.findings[0]!, /TAIL_LONG_NEWS_DUMP/);
    assert.match(session.rounds[0]!.findings[0]!, /尚未核实功耗上限/);
    assert.ok(session.rounds[0]!.findings[0]!.length <= 900);
    assert.deepEqual(session.rounds[0]!.recordIds, [capturedRecordId]);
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

    // Quoting a compressed reply still makes the worker findings available to its author.
    // A different member quoting that same public message must not receive the private session.
    const messageId = store.deliveries.list().find((d) => d.runId === researchRun.id)?.messageId;
    assert.ok(messageId);
    for (const sender of ["alice", "bob"]) {
      seenRequests.length = 0;
      const quoted = event(store.archive.ack("mock") + 1, "你觉得这个容量够用吗？");
      quoted.payload.message.sender.userId = sender;
      quoted.payload.message.segments.unshift({ type: "quote", messageId });
      platform.receive("mock", quoted);
      await platform.idle();
      const requests = seenRequests.filter((r) => r.purpose === "synth");
      assert.equal(requests.length, 1);
      const req = requests[0]!;
      assert.equal(
        JSON.parse(req.context!).researchSession?.id,
        sender === "alice" ? researchRun.id : undefined,
      );
      assert.equal(
        JSON.parse(req.context!).researchSession?.sessionId,
        sender === "alice" ? sessionId : undefined,
      );
      assert.ok(req.tools?.some((t) => t.name === "research_read"));
      assert.notEqual(req.toolChoice, "required");
      assert.ok(!seenRequests.some((r) => r.purpose === "extract"));
      assert.equal(
        JSON.parse(req.context!).subagents?.[0]?.sessionId,
        sender === "alice" ? sessionId : undefined,
      );
    }
    assert.ok(sessionId);
    for (const [sender, text, expected] of [
      ["bob", "生命周期续接", "不可用"],
      ["alice", "生命周期续接", "已续接"],
      ["alice", "生命周期关闭", "已关闭"],
      ["alice", "生命周期续接", "不可用"],
    ] as const) {
      const turn = event(store.archive.ack("mock") + 1, text);
      turn.payload.message.sender.userId = sender;
      turn.payload.message.segments.unshift({ type: "quote", messageId });
      platform.receive("mock", turn);
      await platform.idle();
      const last = store.runs.list()[0]!;
      assert.equal(last.output, expected);
      const nodes = store.executions.list(last.id);
      assert.equal(
        nodes.filter((n) => n.agentId === "research.agent" && n.kind === "agent").length,
        expected === "已续接" ? 1 : 0,
      );
      assert.ok(!nodes.some((n) => n.name === "agent_delegate"));
      if (expected === "已续接") {
        const dispatch = nodes.find((n) => n.name === "agent_resume")!;
        assert.equal(dispatch.kind, "dispatch");
        assert.match(JSON.stringify(dispatch.output), new RegExp(sessionId));
      }
    }
    assert.ok(store.research.get(capturedRecordId));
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
            assert.ok(request.tools?.some((tool) => tool.name === "research_checkpoint"));
            yield {
              type: "tool_call",
              call: { id: "w1-search", name: "web_search", args: { query: "subq ai" } },
            };
          } else {
            yield { type: "text_delta", text: `完成专属调研：${request.input}` };
          }
        } else if (
          !request.messages?.some((m) => m.role === "tool" && m.name === "research_checkpoint")
        ) {
          yield {
            type: "tool_call",
            call: {
              id: "w1-note",
              name: "research_checkpoint",
              args: { finding: "已确认独立渠道 A", handoff: true },
            },
          };
        } else {
          assert.fail("阶段交接后不应再次调用子模型撰写报告");
        }
      } else {
        if (!toolMsg) {
          wave = 1;
          yield {
            type: "tool_call",
            call: {
              id: "delegate-w1",
              name: "agent_delegate",
              args: { template: "research", maxToolRounds: 6, tasks: ["摸底确认 SubQ 实体与官网"] },
            },
          };
        } else if (wave === 1) {
          assert.match(toolMsg, /已确认独立渠道 A/);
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
    assert.ok(
      store.executions
        .researchNotes(store.runs.list()[0]!.id)
        .some((note) => note.finding === "已确认独立渠道 A"),
    );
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

    assert.match(researchContexts[1]!.context, /已确认独立渠道 A/);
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

test("worker handoff preserves zero definitions, positive references and failed reads independently", () => {
  const evidence = new TaskEvidence();
  assert.deepEqual(evidence.handoff(), {});
  for (const [action, totalMatches] of [
    ["find_symbol", 0],
    ["references", 35],
  ]) {
    evidence.observe(
      "sandbox_code_inspect",
      { cwd: "sample" },
      { action, totalMatches, query: "worker" },
    );
  }
  evidence.failed("sandbox_read_file");
  evidence.observe(
    "github_list_releases",
    {},
    { repo: "a/b", releases: [{ body: "not copied" }], hasMore: false },
    "res_1",
  );
  evidence.observe(
    "sandbox_git_insights",
    { cwd: "sample" },
    {
      action: "activity",
      selection: { since: "2026-01-01" },
      totalCommits: 115,
      last30DaysCommits: 110,
    },
  );
  const { evidenceScope } = evidence.handoff();
  assert.equal(evidenceScope?.git?.[0]?.selectedCommits, 115);
  assert.equal(evidenceScope?.git?.[0]?.last30DaysWithinSelection, 110);
  assert.deepEqual(
    evidenceScope?.searches?.map((s) => [s.action, s.matches]),
    [
      ["find_symbol", 0],
      ["references", 35],
    ],
  );
  assert.deepEqual(evidenceScope?.fileReads, { succeeded: 0, failed: 1 });
  assert.deepEqual(evidenceScope?.releasePages, [
    { recordId: "res_1", repo: "a/b", returned: 1, hasMore: false },
  ]);
});

test("coding handoff prioritizes matching Markdown sections and preserves source lines", () => {
  const evidence = new TaskEvidence("确认工具执行模型的默认值");
  for (const path of ["one/README.md", "two/README.md"]) {
    evidence.observe(
      "sandbox_read_file",
      {},
      { path, startLine: 1, content: "1: # Intro\n2: " + "x".repeat(1000) },
    );
  }
  const content =
    "44: ## 系统设置\n45: ## 工具执行模型\n46: 默认留空，启用后使用独立上下文。\n47: ## 其他\n48: unrelated";
  for (const path of ["src/config.ts", "release.md"]) {
    evidence.observe("sandbox_read_file", {}, { path, startLine: 44, content });
  }
  const handoff = evidence.handoff().evidenceScope;
  assert.equal(handoff?.untrusted, true);
  assert.equal(handoff?.excerpts?.length, 2);
  assert.deepEqual(handoff?.excerpts?.[0], {
    path: "release.md",
    text: "45: ## 工具执行模型\n46: 默认留空，启用后使用独立上下文。",
    matched: true,
  });
  assert.equal(handoff?.excerpts?.[1]?.text.length, 360);
});

test("irrelevant documents and non-intro fragments are not forwarded", () => {
  const evidence = new TaskEvidence("compare APIs");
  for (const path of ["README.md", "release.md", "app.ts"]) {
    evidence.observe(
      "sandbox_read_file",
      {},
      { path, startLine: 42, content: "42: ## Details\n43: text" },
    );
  }
  assert.deepEqual(evidence.handoff(), {});
});

test("GitHub digest samples and time-filtered commit pages keep distinct scopes", () => {
  const evidence = new TaskEvidence();
  evidence.observe(
    "github_repo_digest",
    {},
    { repo: "o/r", maintenance: { sampledCommits: 15, commits7d: 5, commits30d: 15 } },
    "sample",
  );
  evidence.observe(
    "github_repo_commits",
    { since: "2026-12-01" },
    { repo: "o/r", branch: "main", totalFetched: 50, truncated: true },
    "page",
  );
  const git = evidence.handoff().evidenceScope?.git;
  assert.equal(git?.[0]?.sampledCommits, 15);
  assert.deepEqual(git?.[0]?.withinSample, { commits7d: 5, commits30d: 15 });
  assert.equal(git?.[1]?.recordId, "page");
  assert.equal(git?.[1]?.since, "2026-12-01");
  assert.equal(git?.[1]?.truncated, true);
  assert.equal(git?.[1]?.totalFetched, 50);
});

test("benchmark evidence preserves the source header, measured values and empty page coverage", () => {
  const evidence = new TaskEvidence("compare Alpha and Beta", true);
  const result = {
    url: "https://bench.example/results",
    content: [
      "| Task | Alpha High | Beta Low |",
      "| --- | ---: | :---: |",
      "| Fix | 50% | 49% |",
      "| Empty | | |",
      "| Mismatched | 99 |",
    ].join("\n"),
    truncated: true,
  };
  evidence.observe("web_fetch", {}, result, "r1");
  evidence.observe(
    "web_fetch",
    {},
    { url: "https://bench.example/empty", content: "| Model | Score |\n| --- | --- |\n| | |" },
    "r2",
  );
  evidence.observe("web_search", {}, result, "s");
  const pages = evidence.handoff().evidenceScope?.webTables;
  assert.equal(pages?.length, 2);
  assert.equal(pages?.[0]?.recordId, "r1");
  assert.equal(pages?.[0]?.truncated, true);
  assert.deepEqual(evidence.scoreGaps("50.0% vs 49％"), {});
  assert.deepEqual(evidence.scoreGaps("50% vs 49%, unconfirmed 43.1%").unverifiedPercentages, [
    "43.1%",
  ]);
  assert.deepEqual(pages?.[0]?.rows, [
    { header: ["Task", "Alpha High", "Beta Low"], values: ["Fix", "50%", "49%"], line: 3 },
  ]);
  assert.deepEqual(pages?.[1]?.rows, []);
  const other = new TaskEvidence("ordinary task");
  other.observe("web_fetch", {}, result, "r3");
  assert.deepEqual(other.handoff(), {});
});

test("live benchmark citations preserve exact source URLs without persisting run-local tokens", () => {
  const evidence = new TaskEvidence("compare models", true);
  const refs = new PayloadRefTable();
  const urls = [
    "https://docs.example.org/model/alpha-1.0/?mode=high",
    "https://docs.example.org/model/alpha-1.1/?mode=low",
  ];
  for (const [index, url] of urls.entries())
    evidence.observe("web_fetch", {}, { url, content: "model page" }, "source" + index);
  const { pageRefs } = evidence.citationRefs((url) => refs.citeUrl(url));
  assert.equal(pageRefs?.length, 2);
  for (const [i, ref] of pageRefs!.entries()) {
    assert.equal(ref.recordId, "source" + i);
    assert.equal(refs.expandText("[details](" + ref.link + ")"), "[details](" + urls[i] + ")");
  }
  assert.doesNotMatch(JSON.stringify(evidence.handoff()), /\$r\d+/);
});

test("only restore unique fetched Markdown links with decimal version spelling changes", () => {
  const original = "https://bench.example/models/m-6-3-high?q=1";
  const alternate = original.replace("6-3", "6.3");
  const link = (url: string) => "[scores](" + url + ")";
  const sources = new Set([original]);
  const restore = (text: string) => restoreBenchmarkLinks(text, sources);
  assert.equal(restore(link(alternate)), link(original));
  for (const value of [
    link(alternate.replace("bench.", "other.")),
    link(alternate + "0"),
    link(alternate.replace("6.3", "6.4")),
    alternate,
    "`" + link(alternate) + "`",
    "~~~md\n" + link(alternate) + "\n~~~",
  ])
    assert.equal(restore(value), value);
  const variants = new Set(["https://t.io/1-2-3", "https://t.io/1.2-3"]);
  const ambiguous = link("https://t.io/1-2.3");
  assert.equal(restoreBenchmarkLinks(ambiguous, variants), ambiguous);
});

test("visible sessions reuse workflow guides across main turns and same-template dispatches without importing unrelated skills", () => {
  const session = {
    sessionId: "s",
    template: "coding",
    runId: "r",
    role: "member",
    rounds: [],
    skillKeys: ["workspace-coding", "github-workspace-research/git-history-and-diff.md"],
  };
  const loaded = new Set<string>();
  const main = restoreGuides(
    "chat.main",
    loaded,
    [],
    ["research-followup", "research-followup", "model-benchmark", "workspace-coding"],
  );
  assert.deepEqual([...loaded], ["research-followup"]);
  assert.equal(main?.split("追问优先复用已有证据").length, 2);
  const worker = new Set<string>();
  assert.match(restoreGuides("coding.specialist", worker, [session]) ?? "", /sandbox_git_prepare/);
  assert.deepEqual([...worker], ["workspace-coding"]);
  assert.ok(main && main.length <= 400 && !main.includes("##"));
  assert.equal(restoreGuides("research.agent", new Set(), [session]), undefined);
  assert.equal(restoreGuides("chat.main", new Set(), []), undefined);
});

test("source handoff preserves page provenance, cited URLs, dates and quantities", () => {
  const e = new TaskEvidence();
  const url = "https://example.org/news/1";
  e.observe(
    "web_search",
    {},
    {
      sources: [
        { url: url + "0", title: "other", snippet: "100%" },
        { url, title: "hit", snippet: "9%" },
      ],
    },
  );
  e.observe(
    "web_fetch",
    { focus: "增长" },
    {
      url,
      title: "原文",
      content: "未增长 9.2%，仅 3.1 万吨",
      snippet: "增长",
      publishedAt: "2026-09-01",
    },
    "page-id",
  );
  e.observe(
    "info_search",
    {},
    {
      items: [
        { url, title: "转载", summary: "增长9%" },
        { url: "https://user:secret@example.org", title: "private" },
      ],
    },
  );
  const cards = e.handoff("参考 " + url).evidenceScope?.sources;
  assert.equal(cards?.length, 2);
  assert.deepEqual(cards?.[0], {
    kind: "page",
    sourcePath: "content",
    url,
    title: "原文",
    excerpt: "未增长 9.2%，仅 3.1 万吨",
    publishedAt: "2026-09-01",
    recordId: "page-id",
  });
});
test("quick news only stops on visible distinct timely digest results", () => {
  const e = new TaskEvidence();
  const items = [1, 2, 3].map((n) => ({
    title: "report " + n,
    url: "https://example.org/" + n,
    publishedAt: new Date().toISOString(),
  }));
  const data = { items, timeRange: "24h" };
  e.observe("info_digest", {}, data, undefined, false);
  assert.equal(e.digestReady, false);
  e.observe(
    "info_digest",
    {},
    { ...data, items: [items[0], items[1], items[1], { ...items[2], publishedAt: "2000-01-01" }] },
  );
  assert.equal(e.digestReady, false);
  e.observe("info_digest", {}, data);
  assert.equal(e.digestReady, true);
  assert.equal(e.handoff("brief").evidenceScope?.sources?.[0]?.kind, "feedSummary");
});

test("single-search counts failed attempts across workers and resets for the next message", async () => {
  const store = new PlatformStore(":memory:");
  let attempts = 0;
  const search: ToolCatalogEntry = {
    assigned: true,
    contract: {
      name: "web_search",
      description: "Search",
      requiredRole: "member",
      risk: "read",
      scope: "conversation",
      idempotent: true,
      sideEffects: false,
      timeoutMs: 1000,
    },
    bind() {
      return {
        contract: this.contract,
        parseInput: (input) => input,
        handler: async () => {
          attempts++;
          if (attempts === 1) throw new Error("search unavailable");
          return { query: "fixture", results: [] };
        },
      };
    },
  };
  const provider: ModelProvider = {
    id: "mock",
    simulated: true,
    health: async () => ({ ok: true }),
    async *stream(request) {
      const calls = request.messages?.filter((m) => m.role === "tool") ?? [];
      if (request.purpose === "guard") yield { type: "text_delta", text: '{"allow":true}' };
      else if (request.purpose === "extract" && !calls.length) {
        yield {
          type: "tool_call",
          call: { id: "search", name: "web_search", args: { query: request.input } },
        };
      } else if (request.purpose === "synth" && !calls.length) {
        yield {
          type: "tool_call",
          call: {
            id: "probe",
            name: "agent_delegate",
            args: {
              template: "research",
              plan: "single-search",
              tasks: ["first query", "second query"],
            },
          },
        };
      } else yield { type: "text_delta", text: "没有可确认的出处。" };
      yield { type: "end", reason: "stop" };
    },
  };
  const platform = new AgentPlatform(
    store,
    () => new ModelRouter(new Map([["mock", provider]]), defaultModelConfiguration),
    {
      ready: () => true,
      async send() {
        return { messageId: "out-" + attempts };
      },
    },
    "bot",
    undefined,
    (id) => [...agentToolCatalog(id), ...(id === "research.agent" ? [search] : [])],
  );
  try {
    for (const i of [1, 2]) {
      platform.receive("mock", event(i, "核实公开说法 " + i));
      await platform.idle();
      assert.equal(attempts, i);
    }
  } finally {
    await platform.stop();
    store.close();
  }
});
