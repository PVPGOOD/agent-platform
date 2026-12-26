import assert from "node:assert/strict";
import test from "node:test";
import { createServer } from "node:http";
import { AgentRunner, distillPlaybook } from "@agent-platform/core";
import { memoryAgent } from "@agent-platform/domains";
import {
  ModelRouter,
  createOpenAiEmbeddingClient,
  defaultModelConfiguration,
  type ModelProvider,
} from "@agent-platform/models";
import { PlatformStore, fuseRrf } from "@agent-platform/store";

test("fuseRrf merges multiple rankings cleanly without score-scale assumptions", () => {
  const fused = fuseRrf([["a", "b", "c"], ["b", "d", "a"], ["b"]], { weights: [1, 1.2, 0.5] });
  assert.equal(fused[0]!.id, "b");
  assert.equal(fused[1]!.id, "a");
  assert.ok(fused[0]!.score > fused[1]!.score);
});

test("sqlite-vec hybrid search + graphology 1-hop expansion work end-to-end on node:sqlite", () => {
  const store = new PlatformStore(":memory:");
  try {
    assert.equal(store.memory.vectors.available, true);

    const msg = store.archive.ingest("mock", {
      v: 1,
      kind: "event",
      seq: 1,
      ts: "2026-12-26T10:00:00.000Z",
      payload: {
        type: "message.created",
        self: false,
        message: {
          messageId: "m1",
          sentAt: "2026-12-26T10:00:00.000Z",
          conversation: {
            platform: "mock",
            conversationId: "g1",
            kind: "group",
            name: "Group 1",
          },
          sender: { platform: "mock", userId: "alice", nickname: "Alice" },
          segments: [{ type: "text", text: "你好" }],
        },
      },
    })!;

    store.memory.capture(msg, "preference", "咖啡口味", "喜欢浅烘冰美式", [msg.id], {
      tags: ["饮品", "晨间"],
    });
    store.memory.capture(msg, "profile", "早间习惯", "每天早八起床提神", [msg.id], {
      tags: ["晨间", "作息"],
    });
    store.memory.capture(msg, "profile", "代码工具", "偏好 TypeScript 和 SQLite", [msg.id], {
      tags: ["编程"],
    });

    const list = store.memory.list(msg.conversationKey);
    const coffee = list.find((item) => item.slot === "咖啡口味")!;
    const morning = list.find((item) => item.slot === "早间习惯")!;
    const coding = list.find((item) => item.slot === "代码工具")!;

    assert.equal(store.memory.vectors.upsert(coffee.id, [1, 0, 0, 0]), true);
    assert.equal(store.memory.vectors.upsert(morning.id, [0.7, 0.7, 0, 0]), true);
    assert.equal(store.memory.vectors.upsert(coding.id, [0, 0, 1, 0]), true);

    // Semantic query vector finds coffee even though lexical term doesn't match verbatim.
    const hits = store.memory.search(msg.conversationKey, coffee.subject, "提神饮料", 3, false, {
      queryEmbedding: [0.95, 0.1, 0, 0],
    });
    assert.equal(hits[0]!.slot, "咖啡口味");
    assert.equal(hits[1]!.slot, "早间习惯");

    // 1-hop graphology neighbor expansion connects coffee -> morning via shared tag "晨间"
    const neighbors = store.memory.graph.expandNeighbors([coffee.id], {
      allowedIds: new Set([coffee.id, morning.id, coding.id]),
    });
    assert.equal(neighbors.length, 1);
    assert.equal(neighbors[0]!.itemId, morning.id);
    assert.ok(neighbors[0]!.sharedKeys.includes("tag:晨间"));

    // Deleting the item removes it from both sqlite-vec and graphology cleanly.
    assert.equal(store.memory.remove(msg.conversationKey, coffee.id), true);
    assert.equal(
      store.memory.vectors.search([1, 0, 0, 0], 3).some((h) => h.itemId === coffee.id),
      false,
    );
    assert.equal(store.memory.graph.expandNeighbors([morning.id]).length, 0);
  } finally {
    store.close();
  }
});

test("createOpenAiEmbeddingClient uses neutral User-Agent and fails open on error", async () => {
  let seenUserAgent = "";
  let status = 200;
  const server = createServer((req, res) => {
    seenUserAgent = String(req.headers["user-agent"] ?? "");
    if (status !== 200) {
      res.writeHead(status);
      res.end("error");
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ data: [{ embedding: [0.1, 0.2, 0.3] }] }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const port = (server.address() as { port: number }).port;
    const embed = createOpenAiEmbeddingClient({
      baseUrl: `http://127.0.0.1:${port}/v1`,
      apiKey: "test-key",
      model: "text-embedding-test",
    });
    const vec = await embed("测试向量", new AbortController().signal);
    assert.ok(vec instanceof Float32Array);
    assert.equal(vec.length, 3);
    assert.doesNotMatch(seenUserAgent, /agent-platform|moshiro|github/i);

    status = 500;
    const fallback = await embed("失败退化", new AbortController().signal);
    assert.equal(fallback, null);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("distillPlaybook skips trivial runs and applies strict JSONL delta updates", async () => {
  const store = new PlatformStore(":memory:");
  try {
    const msg = store.archive.ingest("mock", {
      v: 1,
      kind: "event",
      seq: 1,
      ts: "2026-12-26T10:00:00.000Z",
      payload: {
        type: "message.created",
        self: false,
        message: {
          messageId: "p1",
          sentAt: "2026-12-26T10:00:00.000Z",
          conversation: {
            platform: "mock",
            conversationId: "g1",
            kind: "group",
            name: "Group 1",
          },
          sender: { platform: "mock", userId: "alice", nickname: "Alice" },
          segments: [{ type: "text", text: "帮我查一下某仓库最近更新" }],
        },
      },
    })!;
    store.memory.capture(msg, "background", "经验：旧方法", "直接拉全量源码", [msg.id], {
      tags: ["经验", "GitHub"],
    });

    const provider: ModelProvider = {
      id: "mock",
      simulated: true,
      async health() {
        return { ok: true };
      },
      async *stream() {
        yield {
          type: "text_delta",
          text: [
            JSON.stringify({
              action: "upsert",
              slot: "经验：查仓库改动",
              content: "先拉 release 和近 7 天 commit，别直接全量读源码",
              tags: ["GitHub", "仓库"],
              supersedes: ["经验：旧方法"],
            }),
          ].join("\n"),
        };
        yield { type: "end", reason: "stop" };
      },
    };
    const runner = new AgentRunner(
      () =>
        new ModelRouter(new Map([["mock", provider]]), {
          ...defaultModelConfiguration,
          routes: { ...defaultModelConfiguration.routes, memory: ["mock-chat"] },
        }),
      () => {},
    );

    // Trivial single-step run skips model call cleanly.
    const trivial = await distillPlaybook(
      store,
      runner,
      memoryAgent,
      msg,
      [
        {
          id: "n0",
          runId: "r0",
          parentId: null,
          agentId: "chat.main",
          kind: "tool",
          name: "single",
          state: "done",
          startedAt: "2026-12-26T10:00:00.000Z",
          endedAt: "2026-12-26T10:00:01.000Z",
        },
      ],
      new AbortController().signal,
    );
    assert.equal(trivial.skipped, true);

    // Multi-step recovery run distills delta playbook & retires old entry.
    const res = await distillPlaybook(
      store,
      runner,
      memoryAgent,
      msg,
      [
        {
          id: "n1",
          runId: "r1",
          parentId: null,
          agentId: "chat.main",
          kind: "tool",
          name: "github_read_tree",
          state: "failed",
          error: "timeout",
          startedAt: "2026-12-26T10:00:00.000Z",
          endedAt: "2026-12-26T10:00:05.000Z",
        },
        {
          id: "n2",
          runId: "r1",
          parentId: null,
          agentId: "chat.main",
          kind: "tool",
          name: "github_list_releases",
          state: "done",
          startedAt: "2026-12-26T10:00:05.000Z",
          endedAt: "2026-12-26T10:00:06.000Z",
        },
      ],
      new AbortController().signal,
    );
    assert.equal(res.distilled, true);
    assert.equal(res.upserted, 1);
    assert.equal(res.retired, 1);
    const active = store.memory.list(msg.conversationKey);
    assert.ok(active.some((m) => m.slot === "经验：查仓库改动" && m.tags.includes("经验")));
    assert.equal(
      active.some((m) => m.slot === "经验：旧方法"),
      false,
    );
  } finally {
    store.close();
  }
});
