import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { DEFAULT_RESPONSE_SEGMENT, wrapHistoryAssistantSegments } from "@agent-platform/domains";
import { resolveJsonPath, summarizeJsonSchema, ToolArtifactStore } from "@agent-platform/tools";

test("summarizeJsonSchema produces compact schema and array samples", () => {
  const schema = summarizeJsonSchema({
    repo: "PVPGOOD/moshiro",
    count: 50,
    private: false,
    content: "line1\nline2\n".repeat(40),
    commits: [
      { sha: "abc1234", author: "alice", message: "feat: initial" },
      { sha: "def5678", author: "bob", message: "fix: bug" },
      { sha: "9990000", author: "carol", message: "chore: docs" },
    ],
  }) as Record<string, unknown>;

  assert.equal(schema.count, "number (50)");
  assert.equal(schema.private, "boolean (false)");
  assert.match(String(schema.content), /^string \(\d+ chars, \d+ lines\) preview:/);
  const commits = schema.commits as { _type: string; length: number; sample: unknown[] };
  assert.equal(commits._type, "array");
  assert.equal(commits.length, 3);
  assert.equal(commits.sample.length, 2);
});

test("resolveJsonPath supports dot access, array index, slice and wildcard projection", () => {
  const data = {
    files: [
      { filename: "a.ts", patch: "+foo" },
      { filename: "b.ts", patch: "+bar" },
      { filename: "c.ts", patch: "+baz" },
    ],
  };
  assert.equal(resolveJsonPath(data, "files[1].filename"), "b.ts");
  assert.deepEqual(resolveJsonPath(data, "files[].filename"), ["a.ts", "b.ts", "c.ts"]);
  assert.deepEqual(
    (resolveJsonPath(data, "files[0:2]") as Array<{ filename: string }>).map((f) => f.filename),
    ["a.ts", "b.ts"],
  );
});

test("ToolArtifactStore offloads large JSON results, supports multiline grep and ranged read", () => {
  const baseDir = mkdtempSync(join(tmpdir(), "agent-platform-artifact-test-"));
  try {
    const store = new ToolArtifactStore("run-test-1", baseDir, 500);

    // Small payloads stay inline
    assert.equal(store.maybeOffload("math_calculate", { result: 42 }), null);
    // Self-tools are never offloaded
    assert.equal(store.maybeOffload("artifact_read", { content: "x".repeat(2000) }), null);

    // Large payload is offloaded to disk as formatted JSON
    const docLines = Array.from({ length: 80 }, (_, idx) =>
      idx === 41
        ? "## ArchitectureTests: Backend.Api must not depend on Storage"
        : `Line ${idx + 1}: regular architecture note for moshiro`,
    );
    const largeResult = {
      repository: "PVPGOOD/moshiro",
      path: "AGENTS.md",
      content: docLines.join("\n"),
      files: [
        { filename: "src/Api.cs", additions: 12 },
        { filename: "src/Storage.cs", additions: 88 },
      ],
    };

    const offloaded = store.maybeOffload("github_get_file_contents", largeResult);
    assert.ok(offloaded);
    assert.equal(offloaded.offloaded, true);
    assert.equal(offloaded.artifactId, "a1");
    assert.equal(offloaded.tool, "github_get_file_contents");
    assert.ok(offloaded.bytes > 2000);
    assert.ok(JSON.stringify(offloaded).length < JSON.stringify(largeResult).length);

    // Grep unpacks multiline string fields so matches have real line numbers & context
    const grepRes = store.grep({ pattern: "ArchitectureTests", contextLines: 1 });
    assert.equal(grepRes.totalMatches, 1);
    assert.equal(grepRes.matches[0]?.artifactId, "a1");
    assert.equal(grepRes.matches[0]?.field, "content");
    assert.equal(grepRes.matches[0]?.line, 42);
    assert.match(grepRes.matches[0]?.text ?? "", /Backend\.Api must not depend on Storage/);
    assert.equal(grepRes.matches[0]?.context?.length, 3);

    // Read by jsonPath and line range
    const readRes = store.read({
      artifactId: "a1",
      jsonPath: "content",
      startLine: 41,
      endLine: 43,
    });
    assert.equal(readRes.totalLines, 80);
    assert.equal(readRes.startLine, 41);
    assert.equal(readRes.endLine, 43);
    assert.equal(readRes.truncated, true);
    assert.match(readRes.content, /42: ## ArchitectureTests/);

    // Read projected JSONPath
    const filesRead = store.read({ artifactId: "a1", jsonPath: "files[].filename" });
    assert.match(filesRead.content, /src\/Storage\.cs/);

    // Nested stringified JSON (e.g. web_search text[] wrapper) is automatically unwrapped to multi-line JSON
    const nestedPayload = {
      source: "hybrid-web-search",
      text: [
        JSON.stringify({
          sources: Array.from({ length: 6 }, (_, i) => ({
            title: `Article ${i}`,
            publishedAt: `2026-11-1${i}`,
            snippet: "x".repeat(120),
          })),
        }),
      ],
    };
    const offloadedNested = store.maybeOffload("web_search", nestedPayload);
    assert.ok(offloadedNested);
    assert.ok(offloadedNested.lines > 20);
    const nestedGrep = store.grep({
      artifactId: offloadedNested.artifactId,
      pattern: "2026-11-15",
    });
    assert.equal(nestedGrep.totalMatches, 1);
  } finally {
    rmSync(baseDir, { recursive: true, force: true });
  }
});

test("wrapHistoryAssistantSegments re-wraps plain archived assistant text in <msg> tags", () => {
  const single = wrapHistoryAssistantSegments("你好呀~", DEFAULT_RESPONSE_SEGMENT);
  assert.equal(single, "<msg>你好呀~</msg>");

  const multi = wrapHistoryAssistantSegments(
    "第一段先说结论。\n\n第二段展开细节。",
    DEFAULT_RESPONSE_SEGMENT,
  );
  assert.equal(multi, "<msg>第一段先说结论。</msg>\n<msg>第二段展开细节。</msg>");

  // Already wrapped text is not double-wrapped
  const already = wrapHistoryAssistantSegments("<msg>已经包好了</msg>", DEFAULT_RESPONSE_SEGMENT);
  assert.equal(already, "<msg>已经包好了</msg>");

  // Disabled config returns raw text
  const disabled = wrapHistoryAssistantSegments("原样返回", {
    ...DEFAULT_RESPONSE_SEGMENT,
    enabled: false,
  });
  assert.equal(disabled, "原样返回");
});
