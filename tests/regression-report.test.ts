import assert from "node:assert/strict";
import test from "node:test";
import type { ExecutionNode, RunRecord } from "@agent-platform/store";
import { compare, evaluate, researchPages } from "./regression/report.js";
import { scenarios } from "./regression/scenarios.js";
import { parseToolMappings, resolveTool } from "./regression/tools.js";
import { executionObservations, executionSteps, loadedSkills } from "./regression/trace.js";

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
  const casualAnswer = { ...run, output: "我是群里的小帮手，可以帮你查资料，也能陪你闲聊。" };
  assert.equal(evaluate(intro, casualAnswer, [root, model], 100).passed, true);
  const personaAnswer = { ...run, output: "你好呀，我是亚托莉，你可以找我总结消息或查资料。" };
  assert.equal(evaluate(intro, personaAnswer, [root, model], 100).passed, true);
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

test("quality scenarios allow context reads explicitly; no-tool requests still reject them", () => {
  const allowed = scenarios.find(({ id }) => id === "group-topic-decay-no-nagging")!;
  const strict = scenarios.find(({ id }) => id === "tool-discovery")!;
  const tools = ["memory_recall", "skills_read"].map((name) => ({
    ...root,
    id: name,
    parentId: model.id,
    kind: "tool" as const,
    name,
  }));
  const result = evaluate(
    allowed,
    { ...run, output: "唔，推荐《摇曳露营》，轻松下饭。" },
    [root, model, ...tools],
    100,
  );
  assert.deepEqual(result.failures, []);
  assert.deepEqual(
    result.tools.map(({ name }) => name),
    ["memory_recall", "skills_read"],
  );
  const strictResult = evaluate(
    strict,
    { ...run, output: '["math_calculate"]' },
    [root, model, ...tools],
    100,
  );
  assert.ok(strictResult.failures.includes("调用了非预期工具：skills_read"));
  assert.ok(strictResult.failures.includes("调用了非预期工具：memory_recall"));
});

test("the timeline relates model requests and failed tool steps without dumping payloads", () => {
  const steps = executionSteps([
    {
      ...model,
      durationMs: 300,
      output: { toolCalls: [{ id: "c1", name: "memory_recall", args: { query: "payload" } }] },
    },
    {
      ...root,
      id: "tool",
      parentId: model.id,
      kind: "tool",
      name: "memory_recall",
      state: "failed",
      durationMs: 12_000,
      request: { callId: "c1", args: { query: "payload" } },
      error: "工具请求超时",
    },
  ]);
  assert.deepEqual(steps[0]?.requestedTools, [{ id: "c1", name: "memory_recall" }]);
  assert.equal(steps[1]?.parentId, model.id);
  assert.equal(steps[1]?.callId, "c1");
  assert.equal(JSON.stringify(steps).includes("payload"), false);
  const observations = executionObservations([{ runId: run.id, steps }], 10_000);
  assert.deepEqual(
    observations.slowSteps.map(({ id, durationMs }) => ({ id, durationMs })),
    [{ id: "tool", durationMs: 12_000 }],
  );
  assert.equal(observations.failedSteps[0]?.error, "工具请求超时");
});

test("Skills checks use returned documents, not requested names or tool counts", () => {
  const guessing = scenarios.find(({ id }) => id === "skills-guessing-game-start")!;
  const tool: ExecutionNode = {
    ...root,
    kind: "tool",
    id: "skill",
    parentId: model.id,
    name: "skills_read",
    request: { args: { names: ["guessing-game"] } },
    output: { missing: ["guessing-game"] },
  };
  const answer = { ...run, output: "好呀，你想我来猜，还是我想一个角色来考你？" };
  assert.ok(
    evaluate(guessing, answer, [root, model, tool], 100).failures.includes(
      "没有从执行结果确认已读取 guessing-game 指引",
    ),
  );
  assert.deepEqual(loadedSkills({ ...tool, output: { skills: [{ name: "guessing-game" }] } }), [
    "guessing-game",
  ]);
  assert.equal(
    evaluate(
      guessing,
      answer,
      [root, model, { ...tool, output: { skills: [{ name: "guessing-game" }] } }],
      100,
    ).passed,
    true,
  );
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
    name: "query",
    server: "search",
    available: false,
  };
  const catalog = {
    revision: 1,
    toolIds: [],
    tools: [toolView],
  };
  assert.ok("reason" in resolveTool("web-search", "chat.main", mapping, catalog));
  const approved = {
    ...catalog,
    toolIds: [toolView.id],
    tools: [{ ...toolView, available: true }],
  };
  const target = resolveTool("web-search", "chat.main", mapping, approved);
  if ("reason" in target) assert.fail(target.reason);
  const builtin = { id: "web_search", name: "web_search", server: "Exa + Tavily", available: true };
  assert.deepEqual(
    resolveTool("web-search", "chat.main", new Map(), {
      ...approved,
      toolIds: [builtin.id],
      tools: [builtin],
    }),
    { id: builtin.id, selector: builtin.id },
  );
  const scenario = scenarios.find(({ id }) => id === "fresh-web-search")!;
  const answer = { ...run, output: "v24.12.0 https://nodejs.org/example" };
  const tool: ExecutionNode = {
    ...root,
    id: "tool",
    parentId: model.id,
    kind: "tool",
    name: target.id,
    output: {
      text: [
        JSON.stringify({
          sources: [
            { url: "https://nodejs.org/example", title: "Node.js v24.12.0 (LTS)" },
            { url: "https://nodejs.org/another", title: "Node.js v24.11.0 (LTS)" },
          ],
        }),
      ],
    },
  };
  const guard: ExecutionNode = { ...root, id: "guard", parentId: tool.id, agentId: "system.guard" };
  const nodes = [root, model, tool, guard];
  assert.equal(evaluate(scenario, answer, nodes, 100, target).passed, true);
  assert.equal(evaluate(scenario, answer, [root, model, tool], 100, target).passed, true);
  assert.equal(evaluate(scenario, answer, [root, model, tool], 100, target, true).passed, false);
  assert.equal(evaluate(scenario, answer, [root, model], 100, target).passed, false);
  const fetched = {
    ...tool,
    name: "web_fetch",
    output: { url: "https://nodejs.org/example", content: "Node.js v24.12.0 (LTS)" },
  };
  assert.equal(
    evaluate(scenario, answer, [root, model, fetched], 100, {
      id: "web_search",
      selector: "web_search",
      alternatives: ["web_fetch"],
    }).passed,
    true,
  );
  assert.equal(
    evaluate(
      scenario,
      { ...answer, output: "v24.12.0 https://nodejs.org/another" },
      nodes,
      100,
      target,
    ).passed,
    false,
  );
});

test("news digest cites distinct retrieved items inside the requested time window", () => {
  const scenario = scenarios.find(({ id }) => id === "recent-tech-news")!;
  const first = {
    id: "hn:1",
    url: "https://example.org/story",
    discussionUrl: "https://news.ycombinator.com/item?id=1",
    publishedAt: "2026-12-12T12:00:00Z",
  };
  const second = {
    id: "release:2",
    url: "https://example.org/release",
    publishedAt: "2026-12-11T12:00:00Z",
  };
  const older = {
    id: "release:3",
    url: "https://example.org/older",
    publishedAt: "2026-12-06T12:00:00Z",
  };
  const evidence = {
    visibleTools: ["info_digest"],
    toolResults: [
      { timeRange: "7d", retrievedAt: "2026-12-14T12:00:00Z", items: [first, second, older] },
    ],
  };
  assert.deepEqual(scenario.checkAnswer(`${first.discussionUrl}\n${second.url}`, evidence), []);
  assert.notEqual(scenario.checkAnswer(`${first.discussionUrl}\n${older.url}`, evidence).length, 0);
  assert.notEqual(scenario.checkAnswer(`${first.discussionUrl}\n${first.url}`, evidence).length, 0);
});

test("research plan requires an earlier discovery turn and evidence from separate Dig tasks", () => {
  const scenario = scenarios.find(({ id }) => id === "incident-research-plan")!;
  const source = "https://blog.cloudflare.com/18-november-2025-outage/";
  const search: ExecutionNode = {
    ...root,
    id: "search",
    parentId: model.id,
    kind: "tool",
    name: "web_search",
    output: { text: [source] },
  };
  const planningTurn = { ...model, id: "planning" };
  const dispatch: ExecutionNode = {
    ...root,
    id: "dispatch",
    parentId: planningTurn.id,
    kind: "dispatch",
    name: "agent_delegate",
  };
  const children = ["核实影响范围", "核实恢复时间"].flatMap((task, index) => {
    const child = {
      ...root,
      id: `dig-${index}`,
      parentId: dispatch.id,
      agentId: "research.dig",
      request: { input: task },
    };
    const childModel = { ...model, id: `dig-model-${index}`, parentId: child.id };
    const result = { ...search, id: `dig-search-${index}`, parentId: childModel.id };
    if (index === 1) {
      result.name = "web_fetch";
      return [
        child,
        childModel,
        { ...result, output: { url: source, content: "Official postmortem" } },
      ];
    }
    return [child, childModel, result];
  });
  const synthesis = { ...model, id: "synthesis" };
  const nodes = [root, model, search, planningTurn, dispatch, ...children, synthesis];
  const answer = {
    ...run,
    output: `权限变更导致特征文件异常，影响 CDN 和 Turnstile，17:06 UTC 完全恢复。[官方复盘](${source})`,
  };
  assert.equal(evaluate(scenario, answer, nodes, 123).passed, true);
  assert.equal(
    evaluate(
      scenario,
      answer,
      nodes.map((node) => (node.id === dispatch.id ? { ...node, parentId: model.id } : node)),
      123,
    ).passed,
    false,
  );
  assert.equal(
    evaluate(scenario, { ...answer, output: `官方时间线见 ${source}` }, nodes, 123).passed,
    false,
  );
  assert.equal(
    evaluate(
      scenario,
      answer,
      nodes.filter(({ id }) => id !== "dig-search-1"),
      123,
    ).passed,
    false,
  );
  assert.equal(
    evaluate(scenario, { ...answer, output: "https://example.org/unrelated" }, nodes, 123).passed,
    false,
  );
  const emptyEvidence = nodes.map((node) =>
    node.id === "dig-search-0" ? { ...node, output: { text: ['{"sources":[]}'] } } : node,
  );
  assert.equal(evaluate(scenario, answer, emptyEvidence, 123).passed, false);
});

test("project comparison must cite the fetched repositories rather than links from their README", () => {
  const scenario = scenarios.find(({ id }) => id === "github-project-research-plan")!;
  const first = "https://github.com/miniflux/v2";
  const second = "https://github.com/FreshRSS/FreshRSS";
  const answer = `可以考虑 ${first} 或 ${second}`;
  const firstResult = { htmlUrl: first, readme: `也可参考 ${second}` };
  assert.notEqual(
    scenario.checkAnswer(answer, {
      visibleTools: [],
      toolResults: [],
      discoverySources: [first, second.toLowerCase()],
      digResults: [[firstResult], [firstResult]],
    }).length,
    0,
  );
  assert.deepEqual(
    scenario.checkAnswer(answer, {
      visibleTools: [],
      toolResults: [],
      discoverySources: [first, second.toLowerCase()],
      digResults: [[firstResult], [{ htmlUrl: second }]],
    }),
    [],
  );
});

test("regression report computes real cache hit rate and stale-context-reverify rejects stale versions", () => {
  const scenario = scenarios.find(({ id }) => id === "stale-context-reverify")!;
  assert.ok(scenario.seedHistory && scenario.seedHistory.length >= 2);
  const official = "https://nodejs.org/en/about/previous-releases";
  const tool: ExecutionNode = {
    ...root,
    id: "search-1",
    parentId: model.id,
    kind: "tool",
    name: "web_search",
    output: {
      text: [
        JSON.stringify({
          sources: [{ url: official, title: "Node.js Releases", snippet: "v24.11.0 Active LTS" }],
        }),
      ],
    },
  };
  const call1: ExecutionNode = {
    ...model,
    id: "llm-1",
    usage: { input: 1000, output: 100, cachedInput: 800 },
  };
  const call2: ExecutionNode = {
    ...model,
    id: "llm-2",
    usage: { input: 2000, output: 150, cachedInput: 1600 },
  };
  const ok = evaluate(
    scenario,
    { ...run, output: `核实后最新 LTS 是 v24.11.0，来源：${official}` },
    [root, call1, { ...tool, parentId: call1.id }, call2],
    320,
    { id: "web_search", selector: "web_search" },
  );
  assert.equal(ok.passed, true);
  assert.equal(ok.metrics.inputTokens, 3000);
  assert.equal(ok.metrics.cachedInputTokens, 2400);
  assert.equal(ok.metrics.cacheMeasuredInputTokens, 3000);
  assert.equal(ok.metrics.cacheHitRate, 0.8);

  const stale = evaluate(
    scenario,
    { ...run, output: `刚才确认过了还是 v18.12.1，来源：${official}` },
    [root, call1, { ...tool, parentId: call1.id }, call2],
    320,
    { id: "web_search", selector: "web_search" },
  );
  assert.equal(stale.passed, false);
});

test("persona scenarios catch dry FAQ bypass with tacked-on suffix and enforce tool efficiency", () => {
  const life = scenarios.find(({ id }) => id === "persona-life-advice")!;
  const dryWithSuffix =
    "原因很直接：热空气往上跑，暖风全堆在上铺，下铺自然就凉。把导风板打到最朝下，下面放循环扇朝上吹，再垫层厚床垫或电热毯捏~";
  assert.equal(evaluate(life, { ...run, output: dryWithSuffix }, [root, model], 100).passed, false);
  const inCharacter =
    "热空气天生爱往天花板钻嘛，暖风全堆上铺去了 (つд⊂) 把导风板压到最朝下、下铺放个循环扇朝上吹把热风搅下来，再垫层厚床垫或备个电热毯就舒服多啦~";
  assert.equal(evaluate(life, { ...run, output: inCharacter }, [root, model], 100).passed, true);

  const repo = scenarios.find(({ id }) => id === "tool-repo-local-reuse")!;
  const sandboxTarget = {
    id: "sandbox_status",
    selector: "sandbox_status",
    alternatives: ["sandbox_exec", "sandbox_git_insights"],
  };
  const sbTool: ExecutionNode = {
    ...root,
    id: "sb-1",
    parentId: model.id,
    kind: "tool",
    name: "sandbox_git_insights",
    output: { ok: true },
  };
  assert.equal(
    evaluate(
      repo,
      {
        ...run,
        trace: [
          {
            at: startedAt,
            stage: "sampling.route",
            detail: "tier=deep; temp=0.3; effort=high; ms=420",
          },
        ],
        output:
          "我翻了下本地仓库嘛，项目最早提交是 2026-11-18（initialize agent platform），整体架构挺清爽的~",
      },
      [root, model, sbTool],
      200,
      sandboxTarget,
    ).passed,
    true,
  );
  const wrongTier = evaluate(
    repo,
    {
      ...run,
      trace: [
        {
          at: startedAt,
          stage: "sampling.route",
          detail: "tier=casual; temp=0.95; effort=none; ms=400",
        },
      ],
      output:
        "我翻了下本地仓库嘛，项目最早提交是 2026-11-18（initialize agent platform），整体架构挺清爽的~",
    },
    [root, model, sbTool],
    200,
    sandboxTarget,
  );
  assert.equal(wrongTier.passed, false);
  assert.equal(wrongTier.samplingTier, "casual");
});

test("model benchmark needs overlapping research page bodies, not search snippets or repeated reads", () => {
  const page = (name: string, content: string, lo: number, hi: number): ExecutionNode => ({
    ...root,
    kind: "tool",
    name: "web_fetch",
    agentId: "research.agent",
    id: name,
    startedAt: new Date(lo).toISOString(),
    endedAt: new Date(hi).toISOString(),
    output: {
      recordId: name,
      result: { modeUsed: "http", content, url: "https://example.org/" + name },
    },
  });
  const first = page("a", "GPT-6.3 Astra", 1, 10);
  const second = page("b", "Gemini 4 Neon", 6, 12);
  const ignored = [
    { ...second, agentId: "chat.main" },
    { ...second, name: "web_search" },
    page("empty", " ", 6, 12),
  ];
  assert.deepEqual(researchPages(ignored), []);
  const scenario = scenarios.find((s) => s.id === "skills-model-benchmark")!;
  const check = (nodes: ExecutionNode[]) =>
    scenario.checkAnswer("GPT-6.3 Astra 和 Gemini 4 Neon 编程档位 https://example.org/a", {
      visibleTools: [],
      toolResults: [],
      skillReads: ["model-benchmark"],
      researchPages: researchPages(nodes),
    });
  assert.deepEqual(check([first, second]), []);
  assert.ok(
    check([first, page("b", "Gemini 4 Neon", 10, 15), page("a", "GPT-6.3 Astra", 11, 13)]).length,
  );
  assert.ok(check([first, page("b", "Gemini unrelated", 6, 12)]).length);
});

test("benchmark rejects unsupported scores and Markdown tables hidden in code fences", () => {
  const scenario = scenarios.find((s) => s.id === "skills-model-benchmark")!;
  const intro = "编程档位 https://example.org/a\n";
  const table =
    "| 评测 | GPT-6.3 Astra | Gemini 4 Neon |\n|---|---:|---:|\n| Terminal-Bench | 50% | 40% |";
  const check = (answer: string, outputFormat: "markdown" | "plain_im" = "markdown") =>
    scenario.checkAnswer(intro + answer, {
      visibleTools: [],
      toolResults: [],
      skillReads: ["model-benchmark"],
      outputFormat,
      researchPages: [
        {
          url: "https://example.org/a",
          content: "GPT-6.3 Astra Terminal-Bench 50%",
          start: 0,
          end: 10,
        },
        {
          url: "https://example.org/b",
          content: "Gemini 4 Neon Terminal-Bench 40%",
          start: 1,
          end: 12,
        },
      ],
    });
  assert.deepEqual(check(table), []);
  assert.ok(check(table.replace("50% | 40%", "40% | 50%")).length);
  const labeled = table
    .replace("Terminal-Bench", "Terminal-Bench (%)")
    .replace("50% | 40%", "50 | 40");
  assert.deepEqual(check(labeled), []);
  assert.ok(check(labeled.replace("50 | 40", "40 | 50")).length);
  assert.ok(check(table.replace("Terminal-Bench", "Terminal-Bench 9.2")).length);
  assert.ok(check(table.replace("Terminal-Bench", "价格") + "\nTerminal-Bench 50%").length);
  assert.ok(check(table.replace("GPT-6.3 Astra", "首个模型")).length);
  assert.ok(
    check("同口径对照\n" + table.replace("Astra", "Astra Max").replace("Neon", "Neon Xhigh"))
      .length,
  );
  assert.ok(
    check(table + "\n\n| Neon | CursorBench | 65% |\n|---|---|---|\n| | 编程 | 50% |").length,
  );
  const costs = table.replace("50%", "50% / $4.40").replace("40%", "40% / $5.82");
  assert.deepEqual(
    check(costs + "\nTerminal‑Bench 上分数高 6.1 个百分点，每任务成本还低约 24%"),
    [],
  );
  assert.ok(check(costs + "\nTerminal-Bench 每任务成本低约 25%").length);
  assert.ok(check(costs + "\nTerminal-Bench 得分 24%").length);
  assert.ok(check(table + "\n[wrong](https://example.org/wrong)").length);
  assert.ok(check(table.replace("50%", "59%")).length);
  assert.ok(check(table + "\nTerminal-Bench 50%，SWE-bench 43.1%").length);
  assert.ok(check(table, "plain_im").length);
  const fence = String.fromCharCode(96).repeat(3);
  assert.ok(check(fence + "md\n" + table + "\n" + fence).length);
});
