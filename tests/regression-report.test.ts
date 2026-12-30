import assert from "node:assert/strict";
import test from "node:test";
import type { ExecutionNode, RunRecord } from "@agent-platform/store";
import { compare, evaluate, researchPages } from "./regression/report.js";
import { scenarios } from "./regression/scenarios.js";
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
  request: { budget: { wallMs: 300_000, maxContextTokens: 256_000 } },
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

test("basic regression covers inventory and self-introduction without artificial tool policies", () => {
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
});

test("evaluation emits per-agent budget/token breakdown and model decision trace for debugging", () => {
  const intro = scenarios.find(({ id }) => id === "self-introduction")!;
  const spawnTurn: ExecutionNode = {
    ...model,
    id: "llm-spawn",
    durationMs: 220,
    ttftMs: 90,
    usage: { input: 2000, output: 120, cachedInput: 1500 },
    output: {
      text: "",
      toolCalls: [
        {
          id: "tc-1",
          name: "subagent_spawn",
          args: { tier: "fast", mode: "sync", budget: { wallMs: 45_000, reasoningEffort: "low" } },
        },
      ],
    },
  };
  const workerRoot: ExecutionNode = {
    ...root,
    id: "worker-root",
    parentId: spawnTurn.id,
    agentId: "worker.fast",
    name: "worker.fast",
    durationMs: 500,
    request: { budget: { wallMs: 45_000 } },
  };
  const workerModel: ExecutionNode = {
    ...model,
    id: "worker-llm",
    parentId: workerRoot.id,
    agentId: "worker.fast",
    usage: { input: 1000, output: 300, cachedInput: 500 },
  };
  const finalTurn: ExecutionNode = {
    ...model,
    id: "llm-final",
    usage: { input: 2500, output: 180, cachedInput: 2000 },
  };
  const result = evaluate(
    intro,
    { ...run, output: "你好呀，我是亚托莉，可以帮你查资料和总结消息。" },
    [root, spawnTurn, workerRoot, workerModel, finalTurn],
    800,
  );
  assert.equal(result.passed, true);
  assert.equal(result.agentBreakdown.length, 2);
  const mainStats = result.agentBreakdown.find((b) => b.agentId === "chat.main")!;
  assert.equal(mainStats.modelCalls, 2);
  assert.equal(mainStats.inputTokens, 4500);
  assert.deepEqual(mainStats.budget, { wallMs: 300_000, maxContextTokens: 256_000 });
  const workerStats = result.agentBreakdown.find((b) => b.agentId === "worker.fast")!;
  assert.deepEqual(workerStats.budget, { wallMs: 45_000 });
  assert.equal(result.decisions[0]?.action, "dispatch");
  assert.deepEqual(result.decisions[0]?.dispatches, [
    { tier: "fast", mode: "sync", budget: { wallMs: 45_000, reasoningEffort: "low" } },
  ]);
  assert.equal(result.decisions[2]?.action, "reply");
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

test("guard failures are surfaced even without legacy tool policies", () => {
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
  assert.equal(evaluate(calculation, success, [root, model, tool, guard], 100, true).passed, true);
  assert.equal(evaluate(calculation, success, [root, model, tool], 100, false).passed, false);
  const failed = evaluate(
    calculation,
    { ...run, state: "failed" },
    [root, model, { ...tool, state: "failed" }, { ...guard, state: "failed" }],
    null,
    true,
  );
  assert.equal(failed.passed, false);
  assert.equal(failed.tools[0]?.guard, "failed");
  assert.ok(failed.failures.includes("守卫请求失败：math_calculate"));
});

test("live search grounding validates citations against actual completed tool outputs", () => {
  const scenario = scenarios.find(({ id }) => id === "fresh-web-search")!;
  const answer = { ...run, output: "v24.12.0 https://nodejs.org/example" };
  const tool: ExecutionNode = {
    ...root,
    id: "tool",
    parentId: model.id,
    kind: "tool",
    name: "web_search",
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
  assert.equal(evaluate(scenario, answer, [root, model, tool], 100).passed, true);
  assert.equal(evaluate(scenario, answer, [root, model], 100).passed, false);
  assert.equal(
    evaluate(
      scenario,
      { ...answer, output: "v24.12.0 https://nodejs.org/another" },
      [root, model, tool],
      100,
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

test("project comparison cites two distinct verified repositories from tool results", () => {
  const scenario = scenarios.find(({ id }) => id === "github-project-research-plan")!;
  const first = "https://github.com/miniflux/v2";
  const second = "https://github.com/FreshRSS/FreshRSS";
  const answer = `可以考虑 ${first} 或 ${second}`;
  const firstResult = { htmlUrl: first, readme: `也可参考 ${second}` };
  assert.notEqual(
    scenario.checkAnswer(answer, {
      visibleTools: [],
      toolResults: [firstResult],
    }).length,
    0,
  );
  assert.deepEqual(
    scenario.checkAnswer(answer, {
      visibleTools: [],
      toolResults: [firstResult, { htmlUrl: second }],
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
  );
  assert.equal(stale.passed, false);
});

test("persona scenarios catch dry FAQ bypass with tacked-on suffix", () => {
  const life = scenarios.find(({ id }) => id === "persona-life-advice")!;
  const dryWithSuffix =
    "原因很直接：热空气往上跑，暖风全堆在上铺，下铺自然就凉。把导风板打到最朝下，下面放循环扇朝上吹，再垫层厚床垫或电热毯捏~";
  assert.equal(evaluate(life, { ...run, output: dryWithSuffix }, [root, model], 100).passed, false);
  const inCharacter =
    "热空气天生爱往天花板钻嘛，暖风全堆上铺去了 (⁄ ⁄>⁄ ▽ ⁄<⁄ ⁄) 把导风板压到最朝下、下铺放个循环扇朝上吹把热风搅下来，再垫层厚床垫或备个电热毯就舒服多啦~";
  assert.equal(evaluate(life, { ...run, output: inCharacter }, [root, model], 100).passed, true);
});

test("model benchmark needs overlapping research page bodies, not search snippets or repeated reads", () => {
  const page = (name: string, content: string, lo: number, hi: number): ExecutionNode => ({
    ...root,
    kind: "tool",
    name: "web_fetch",
    agentId: "worker.fast",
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
