import { WorkerBudget } from "../packages/core/src/agents/worker-budget.js";
import { LiveRun, WorkerControl } from "../packages/core/src/agents/live-run.js";
import test from "node:test";
import assert from "node:assert/strict";
import { AgentPlatform, agentToolCatalog } from "@agent-platform/core";
import {
  ModelRouter,
  defaultModelConfiguration,
  type ModelProvider,
  type ModelRequest,
} from "@agent-platform/models";
import { PlatformStore } from "@agent-platform/store";
import type { ToolCatalogEntry } from "@agent-platform/tools";
import { event, waitFor } from "./helpers.js";

function setup(mode: "ask" | "append" | "pause" | "finalize" | "support") {
  const store = new PlatformStore(":memory:");
  const sent: string[] = [],
    seen: ModelRequest[] = [];
  let release!: () => void;
  const gate = new Promise<void>((r) => {
    release = r;
  });
  let running = false;
  const web: ToolCatalogEntry = {
    assigned: true,
    contract: {
      name: "web_search",
      description: "search",
      requiredRole: "member",
      risk: "read",
      scope: "conversation",
      idempotent: true,
      sideEffects: false,
      timeoutMs: 10000,
    },
    bind() {
      return {
        contract: this.contract,
        parseInput: (input) => input,
        handler: async (_, ctx) => {
          running = true;
          await Promise.race([
            gate,
            new Promise<void>((r) =>
              ctx.signal.addEventListener("abort", () => r(), { once: true }),
            ),
          ]);
          return { results: [{ url: "https://example.org/", title: "基础知识", snippet: "例子" }] };
        },
      };
    },
  };
  const provider: ModelProvider = {
    id: "mock",
    simulated: true,
    health: async () => ({ ok: true }),
    async *stream(req) {
      seen.push(req);
      const last = req.messages?.filter((m) => m.role === "tool").at(-1);
      const call = (name: string, args: Record<string, unknown>) => ({
        type: "tool_call" as const,
        call: { id: crypto.randomUUID(), name, args },
      });
      let text = "";
      if (req.purpose === "guard") text = '{"allow":true}';
      else if (req.purpose === "scene")
        text = JSON.stringify(
          req.input.includes("独立")
            ? { action: "reply_each", intent: "separate_question", reason: "独立" }
            : { action: "merge_latest", intent: "refine", reason: "补充" },
        );
      else if (req.purpose === "extract") {
        if (!last) yield call("tool_call", { tool: "web.search", args: { query: "概念" } });
        else text = "浅查发现";
      } else if (mode === "support") {
        if (!last && req.input.includes("一起练习"))
          yield call("skills_read", {
            names: ["emotional-support", "emotional-support/cbt-thought-record.md"],
          });
        else if (
          !last &&
          (req.input.includes("还是难过") || !req.cache?.volatileTail?.includes("延续倾听"))
        )
          yield call("skills_read", { names: ["emotional-support"] });
        else text = "我在听。";
      } else if (req.input.includes("独立")) text = "独立回答";
      else if (mode === "ask") {
        if (req.input.includes("大方向") && !last)
          yield call("ask_question", {
            question: "想了解什么？",
            options: ["原理", "应用"],
            query: "了解概念",
          });
        else text = "应用回答";
      } else if (!last)
        yield call("agent_delegate", {
          template: "research",
          tasks: ["调研任务"],
          ...(mode === "append" ? { progress: "目前只有初步印象，发布时间还需要核对。" } : {}),
        });
      else if (last.content.includes('"running"') && last.name === "agent_delegate") {
        const sessionId = JSON.parse(last.content).workers[0].sessionId;
        if (mode === "append") yield call("send_message", { text: "已确认的阶段发现" });
        else yield call("agent_" + mode, { sessionId });
      } else text = "最终回答";
      if (text) yield { type: "text_delta", text };
      yield { type: "end", reason: text ? "stop" : "tool_use" };
    },
  };
  const platform = new AgentPlatform(
    store,
    () => new ModelRouter(new Map([["mock", provider]]), defaultModelConfiguration),
    {
      ready: () => true,
      send: async (_, a) => {
        sent.push(a.payload.segments.map((s) => (s.type === "text" ? s.text : "")).join(""));
        return { messageId: crypto.randomUUID() };
      },
    },
    "bot",
    undefined,
    (id) => [...agentToolCatalog(id), ...(id === "research.agent" ? [web] : [])],
    (d) => d,
    () => false,
  );
  platform.setMemoryOrganizationEnabled(false);
  return {
    store,
    sent,
    seen,
    release,
    platform,
    send: (seq: number, text: string, mention = true) =>
      platform.receive("mock", event(seq, text, mention)),
    started: () => running,
    async close() {
      release();
      await platform.idle();
      store.close();
    },
  };
}
test("same actor can ask independently and refine a running worker before it finishes", async () => {
  const f = setup("append");
  try {
    f.send(1, "开始");
    await waitFor(f.started, 4000);
    assert.deepEqual(f.sent, ["目前只有初步印象，发布时间还需要核对。"]);
    f.send(2, "独立问题");
    await waitFor(() => f.sent.includes("独立回答"), 4000);
    f.send(3, "追加细节");
    await waitFor(() => f.sent.includes("已确认的阶段发现"), 4000);
    f.release();
    await f.platform.idle();
    assert.deepEqual(f.sent, [
      "目前只有初步印象，发布时间还需要核对。",
      "独立回答",
      "已确认的阶段发现",
      "最终回答",
    ]);
    assert.deepEqual(
      f.store.runs.list().flatMap((run) => run.mergedInputs?.map((i) => i.kind) ?? []),
      ["append"],
    );
    assert.ok(
      f.seen.some(
        (r) => r.purpose === "extract" && JSON.stringify(r.messages ?? []).includes("追加细节"),
      ),
    );
    assert.ok(
      f.seen.some(
        (r) => r.purpose === "synth" && JSON.stringify(r.messages ?? []).includes("浅查发现"),
      ),
    );
  } finally {
    await f.close();
  }
});
for (const mode of ["pause", "finalize"] as const)
  test(mode + " stops an in-flight tool without retry", async () => {
    const f = setup(mode);
    try {
      f.send(1, "开始");
      await waitFor(f.started, 4000);
      f.send(2, "现在停");
      await waitFor(() => f.sent.includes("最终回答"), 4000);
      assert.equal(f.seen.filter((r) => r.purpose === "extract").length, 1);
      assert.ok(
        f.seen.some((r) =>
          JSON.stringify(r.messages ?? []).includes(mode === "pause" ? "paused" : "partial"),
        ),
      );
    } finally {
      await f.close();
    }
  });
test("numbered questions send once, finish shallow research, and only accept the original actor", async () => {
  const f = setup("ask");
  try {
    f.send(1, "大方向");
    await waitFor(f.started, 4000);
    assert.match(f.sent[0]!, /2. 应用/);
    f.release();
    await f.platform.idle();
    assert.equal(f.sent.length, 1);
    const other = event(2, "2", false);
    other.payload.message.sender.userId = "bob";
    f.platform.receive("mock", other);
    await f.platform.idle();
    assert.equal(f.sent.length, 1);
    f.send(3, "2", false);
    await f.platform.idle();
    assert.equal(f.sent[1], "应用回答");
    assert.ok(f.seen.some((r) => r.cache?.volatileTail?.includes("应用")));
    f.send(4, "2", false);
    await f.platform.idle();
    assert.equal(f.sent.length, 2);
  } finally {
    await f.close();
  }
});

test("a choice during shallow lookup reaches the same run with the result", async () => {
  const f = setup("ask");
  try {
    f.send(1, "大方向");
    await waitFor(f.started);
    f.send(2, "2", false);
    f.release();
    await f.platform.idle();
    assert.deepEqual(f.sent.slice(1), ["应用回答"]);
    assert.deepEqual(
      f.store.runs.list().flatMap((run) => run.mergedInputs?.map((i) => i.kind) ?? []),
      ["selection"],
    );
    assert.ok(
      f.seen.some(
        (r) =>
          r.purpose === "synth" &&
          JSON.stringify(r.messages).includes("浅查发现") &&
          JSON.stringify(r.messages).includes("应用"),
      ),
    );
  } finally {
    await f.close();
  }
});

test("late handoffs follow their tool messages and stay isolated from siblings", async () => {
  const live = new LiveRun(
    (run) => run(),
    async () => {},
  );
  const parent = new AbortController();
  const a = new WorkerControl("a", "first", ["note"], parent.signal),
    b = new WorkerControl("b", "second", [], parent.signal);
  live.register(a);
  live.register(b);
  let finish!: (value: string) => void;
  live.launch(
    "a",
    new Promise((r) => {
      finish = r;
    }),
  );
  live.launch("b", Promise.resolve("fast"));
  const contents: string[] = [];
  await live.receive(
    parent.signal,
    new Map([
      ["a", 0],
      ["b", 1],
    ]),
    contents,
  );
  assert.equal(contents[1], "fast");
  assert.equal(JSON.parse(contents[0]!).status, "running");
  live.completedWorker(b, "fast");
  live.remove(b);
  assert.equal(live.preview.find((p) => p.sessionId === "b")?.state, "done");
  a.stop("pause");
  assert.equal(b.signal.aborted, false);
  assert.equal(parent.signal.aborted, false);
  finish("slow");
  await live.receive(parent.signal);
  assert.match(live.drainHandoffs().join(), /slow/);
  assert.deepEqual(live.drainHandoffs(), []);
  live.remove(a);
  await live.close();
  assert.equal(live.busy, false);
  assert.deepEqual(live.preview, []);
});
test("shutdown interrupts an outstanding worker and releases the scheduler", async () => {
  const f = setup("pause");
  try {
    f.send(1, "开始");
    await waitFor(f.started);
    await f.platform.stop();
    assert.equal(f.platform.isIdle(), true);
    assert.equal(f.sent.length, 0);
    assert.equal(f.seen.filter((r) => r.purpose === "extract").length, 1);
  } finally {
    await f.close();
  }
});

test("research accounts for growing prefixes and reserves room for the handoff", () => {
  const budget = new WorkerBudget(75000);
  assert.equal(budget.shouldFinish, false);
  for (const tokens of [6000, 8000, 9000, 11000]) budget.record(tokens);
  assert.equal(budget.shouldFinish, false);
  budget.record(14000);
  assert.equal(budget.shouldFinish, true);
  assert.equal(budget.spent, 48000);
  assert.equal(budget.canRestart, true);
  budget.record(16000);
  assert.equal(budget.canRestart, false);
  const unlimited = new WorkerBudget(undefined);
  unlimited.record(95000);
  assert.equal(unlimited.shouldFinish, false);
  assert.equal(unlimited.canRestart, true);
});

test("new input allows one fresh progress answer without replaying the previous one", async () => {
  const sent: string[] = [];
  const live = new LiveRun(
    (work) => work(),
    async (text) => {
      sent.push(text);
    },
  );
  assert.ok((await live.send("第一条")).sent);
  assert.equal((await live.send("马上又一条")).sent, false);
  live.append("那之前那个呢");
  assert.equal((await live.send("第一条")).sent, false);
  assert.ok((await live.send("补充的判断")).sent);
  assert.deepEqual(sent, ["第一条", "补充的判断"]);
  await live.close();
});

test("pure emotional follow-ups reuse a short hint without a subagent or another tool call", async () => {
  const f = setup("support");
  try {
    f.send(1, "今天有点委屈");
    await f.platform.idle();
    f.send(2, "我还有点难过");
    await f.platform.idle();
    const calls = f.seen.filter((r) => r.purpose === "synth");
    assert.deepEqual(f.sent, ["我在听。", "我在听。"]);
    assert.equal(calls.length, 3);
    assert.match(calls.at(-1)?.cache?.volatileTail ?? "", /延续倾听/);
    // Even if the model ignores the guidance, do not return the full body again.
    f.send(3, "还是难过");
    await f.platform.idle();
    const repeated = f.seen
      .filter((r) => r.purpose === "synth")
      .at(-1)
      ?.messages?.findLast((m) => m.role === "tool");
    assert.ok(repeated);
    const payload = JSON.parse(repeated.content);
    assert.deepEqual(payload.alreadyLoaded, ["emotional-support"]);
    assert.deepEqual(payload.skills, []);
    f.send(4, "一起练习一下思维记录");
    await f.platform.idle();
    const turn = f.seen.filter((r) => r.purpose === "synth").at(-1)!;
    assert.match(turn.cache?.volatileTail ?? "", /cbt-thought-record.md/);
    const result = JSON.parse(turn.messages!.findLast((m) => m.role === "tool")!.content);
    assert.deepEqual(result.alreadyLoaded, ["emotional-support"]);
    assert.deepEqual(result.skills, []);
    assert.equal(result.references[0].reference, "cbt-thought-record.md");
    assert.ok(result.references[0].content.length > 0);
    const current = f.store.runs.list()[0]!;
    assert.deepEqual(f.store.runs.recentGuides(current, "member"), ["emotional-support"]);
    assert.deepEqual(f.store.runs.recentGuides(current, "owner"), []);
    assert.deepEqual(f.store.runs.recentGuides({ ...current, actorId: "other" }, "member"), []);
    assert.deepEqual(
      f.store.runs.recentGuides({ ...current, conversationKey: "other" }, "member"),
      [],
    );
    assert.deepEqual(
      f.store.runs.recentGuides(
        { ...current, createdAt: new Date(Date.parse(current.createdAt) + 3600000).toISOString() },
        "member",
      ),
      [],
    );
  } finally {
    await f.close();
  }
});
