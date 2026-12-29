import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  filterCatalogByToolGroups,
  partitionToolBatch,
  runToolBatchStages,
} from "@agent-platform/core";
import { mcpOffloadOptions, sanitizeToolError } from "../packages/core/src/agents/tool-pipeline.js";
import {
  ExtensionToolExecutionError,
  ExtensionToolValidationError,
  formatToolMessageContent,
  formatValueAsJsonlLines,
  LazyToolRuntime,
  MCP_OFFLOAD_THRESHOLD_CHARS,
  parseJsonlValue,
  PayloadRefTable,
  resolveJsonPath,
  serializeValueToJsonl,
  summarizeJsonSchema,
  ToolArtifactStore,
  ToolHub,
  ToolRegistry,
  validateToolArgs,
  webEvidence,
  type ToolCatalogEntry,
} from "@agent-platform/tools";

test("offloaded web fetch previews the focused evidence without losing the archived text", () => {
  const baseDir = mkdtempSync(join(tmpdir(), "agent-platform-artifact-test-"));
  try {
    const store = new ToolArtifactStore("web-focus", baseDir, 240);
    const url = "https://example.com/releases";
    const content = [
      "Older announcements ".repeat(60),
      "Maintenance window: the release ends support in October.",
      "Other releases ".repeat(60),
    ].join("\n");
    const offloaded = store.maybeOffload(
      "web_fetch",
      { url, title: "Release schedule", content },
      { webFocus: "Maintenance window" },
    );
    assert.ok(offloaded);
    assert.equal(offloaded.preview?.length, 1);
    const preview = offloaded.preview?.[0];
    assert.equal(preview?.url, url);
    assert.match(preview?.excerpt ?? "", /release ends support in October/);
    assert.ok(preview!.excerpt.length <= 552);
    assert.deepEqual(offloaded.readContent, {
      artifactId: offloaded.artifactId,
      jsonPath: "content",
      startLine: 1,
      endLine: 3,
    });
    assert.match(
      store.read({ artifactId: offloaded.artifactId, jsonPath: "content" }).content,
      /Older announcements/,
    );
  } finally {
    rmSync(baseDir, { recursive: true, force: true });
  }
});

test("web previews locate a matching table row and expose individual search paths", () => {
  const baseDir = mkdtempSync(join(tmpdir(), "agent-platform-artifact-test-"));
  try {
    const store = new ToolArtifactStore("web-preview", baseDir, 240);
    const url = "https://example.com/support";
    const row = "| `north-edge` | Maintenance ends in October |";
    const content = [
      "North publishes updates on a regular schedule.",
      "Introduction. ".repeat(100),
      "| Product | Status |",
      "| --- | --- |",
      "| `north-basic` | Supported |",
      row,
    ].join("\r\n");
    const page = store.maybeOffload(
      "web_fetch",
      { url, content, truncated: true },
      { webFocus: "North Edge 维护日期" },
    )!;
    assert.equal(page.focusMatch, "terms");
    assert.equal(page.contentTruncated, true);
    assert.equal(page.preview?.[0]?.line, 6);
    assert.equal(page.preview?.[0]?.excerpt, row);
    assert.equal(page.preview?.[0]?.tableHeader, "| Product | Status |");
    assert.match(store.read(page.readContent!).content, /6: .*north-edge/);
    const clipped = store.read({ artifactId: page.artifactId, jsonPath: "content", maxChars: 500 });
    assert.equal(clipped.endLine, 2);
    assert.equal(clipped.partialEndLine, true);
    assert.doesNotMatch(clipped.content, /north-edge/);
    assert.equal(
      store.maybeOffload("web_fetch", { url, content }, { webFocus: "Unlisted" })?.focusMatch,
      "none",
    );

    const sources = Array.from({ length: 6 }, (_, index) => ({
      url: `${url}/${index}`,
      title: `Result ${index}`,
      snippet: "An archived search excerpt. ".repeat(30),
    }));
    const items = Array.from({ length: 8 }, (_, index) => ({
      url: "https://news.example/" + index,
      title: "item " + index,
      publishedAt: "2026-12-21",
      summary: "report " + index,
    }));
    for (const tool of ["info_digest", "info_search"]) {
      const digest = store.maybeOffload(tool, { items })!;
      assert.equal(digest.preview?.length, 6);
      assert.equal(digest.preview?.[1]?.excerpt, "report 1");
      assert.equal(digest.preview?.[1]?.publishedAt, "2026-12-21");
      assert.equal(digest.preview?.[1]?.sourcePath, "items[1]");
      assert.equal(webEvidence(tool, { items }, ["report"])[7]?.matches, 1);
    }
    const search = store.maybeOffload("web_search", { sources })!;
    assert.deepEqual(search.schema, {
      sources: { length: 6, itemKeys: ["url", "title", "snippet"] },
    });
    assert.deepEqual(
      search.preview?.map(({ sourcePath }) => sourcePath),
      ["sources[0]", "sources[1]", "sources[2]"],
    );
    assert.match(
      store.read({ artifactId: search.artifactId, jsonPath: "sources[5]" }).content,
      /Result 5/,
    );
  } finally {
    rmSync(baseDir, { recursive: true, force: true });
  }
});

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
  assert.deepEqual(
    resolveJsonPath(
      { result: { "ShirokaProject/ShiroBot": { stars: 42 } } },
      'result["ShirokaProject/ShiroBot"].stars',
    ),
    42,
  );
  assert.deepEqual(resolveJsonPath({ result: { "a/b": { ok: true } } }, "result['a/b'].ok"), true);
});

test("ToolArtifactStore offloads large JSON results, supports multiline grep and ranged read", () => {
  const baseDir = mkdtempSync(join(tmpdir(), "agent-platform-artifact-test-"));
  try {
    const store = new ToolArtifactStore("run-test-1", baseDir, 500);

    // Small payloads stay inline
    assert.equal(store.maybeOffload("math_calculate", { result: 42 }), null);
    // Self-tools are never offloaded
    assert.equal(store.maybeOffload("artifact_read", { content: "x".repeat(2000) }), null);
    assert.equal(store.maybeOffload("research_read", { content: "x".repeat(2000) }), null);
    assert.equal(
      store.maybeOffload("skills_read", { skills: [{ content: "x".repeat(12_000) }] }),
      null,
    );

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

    // Nested stringified JSON (e.g. web_search text[] wrapper) is automatically unwrapped to compact JSONL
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
    const nestedMeta = store.list().find((item) => item.artifactId === offloadedNested.artifactId);
    assert.ok(nestedMeta?.filePath.endsWith(".jsonl"));
    // Compact JSONL emits 1 meta line + 6 article lines (far fewer lines/tokens than pretty JSON)
    assert.equal(offloadedNested.lines, 7);
    const nestedDiskLines = readFileSync(nestedMeta!.filePath, "utf8").split("\n");
    for (const line of nestedDiskLines) {
      assert.doesNotThrow(() => JSON.parse(line));
    }
    const nestedGrep = store.grep({
      artifactId: offloadedNested.artifactId,
      pattern: "2026-11-15",
    });
    assert.equal(nestedGrep.totalMatches, 1);
    assert.match(nestedGrep.matches[0]?.text ?? "", /Article 5/);

    const source = {
      title: "Quarterly results",
      url: "https://example.org/results",
      snippet: `${"Intro. ".repeat(150)}Revenue reached $12 billion.`,
    };
    const search = store.maybeOffload("web_search", { sources: [source] });
    assert.equal(search?.preview?.[0]?.url, source.url);
    assert.ok((search?.preview?.[0]?.excerpt.length ?? Infinity) < source.snippet.length);
    assert.match(
      store.read({ artifactId: search!.artifactId, jsonPath: "sources[0].snippet" }).content,
      /\$12 billion/,
    );
    assert.match(
      webEvidence("web_search", { sources: [source] }, ["revenue"])[0]!.evidence.excerpt,
      /\$12 billion/,
    );
  } finally {
    rmSync(baseDir, { recursive: true, force: true });
  }
});

test("summarizeJsonSchema strips noisy metadata keys & hashes, and MCP low-threshold offload triggers cleanly", () => {
  const schema = summarizeJsonSchema({
    repo: "org/demo",
    commitSha: "0123456789abcdef0123456789abcdef01234567",
    digest: "deadbeef0123456789abcdef01234567",
    node_id: "MDQ6VXNlcjE=",
    avatar_url: "https://avatars.githubusercontent.com/u/1",
    etag: '"abc123"',
  }) as Record<string, unknown>;
  assert.equal(schema.commitSha, "0123456… (40c sha)");
  assert.equal(schema.digest, "<hash:32c>");
  assert.equal("node_id" in schema, false);
  assert.equal("avatar_url" in schema, false);
  assert.equal(schema._omittedMetaKeys, 3);

  const baseDir = mkdtempSync(join(tmpdir(), "agent-platform-mcp-offload-"));
  try {
    const store = new ToolArtifactStore("run-mcp-1", baseDir);
    const mediumMcp = {
      items: Array.from({ length: 12 }, (_, i) => ({ id: i, title: `Item ${i}` })),
    };
    // Below 8k default, but offloaded under MCP low-threshold / large-collection mode.
    assert.equal(store.maybeOffload("github_list_repos", mediumMcp), null);
    const offloaded = store.maybeOffload("github_list_repos", mediumMcp, {
      thresholdChars: MCP_OFFLOAD_THRESHOLD_CHARS,
      offloadLargeCollections: true,
    });
    assert.ok(offloaded);
    assert.equal(offloaded.offloaded, true);
    assert.equal(offloaded.artifactId, "a1");
    assert.ok(store.list()[0]?.filePath.endsWith(".jsonl"));

    // Reading structured collections returns compact JSONL lines (~40%+ shorter than pretty JSON)
    const readItems = store.read({ artifactId: "a1", jsonPath: "items" });
    assert.equal(readItems.totalLines, 12);
    const prettyLength = JSON.stringify(mediumMcp.items, null, 2).length;
    assert.ok(
      readItems.content.length < prettyLength * 0.75,
      `Expected JSONL read (${readItems.content.length}) to be substantially smaller than pretty JSON (${prettyLength})`,
    );
  } finally {
    rmSync(baseDir, { recursive: true, force: true });
  }
});

test("JSONL serialization round-trips arrays, nested objects, numeric keys, and centers wide grep matches", () => {
  const samples: unknown[] = [
    [
      { number: 38, title: "fix: compact", labels: ["perf"] },
      { number: 37, title: "feat: cache", labels: [] },
    ],
    {
      owner: "PVPGOOD",
      repo: "agent-platform",
      emptyList: [],
      numericKeys: { "0": "zero", "1": "one" },
      prs: Array.from({ length: 10 }, (_, i) => ({
        number: i + 1,
        title: `PR #${i + 1}`,
        body: i === 7 ? `${"padding ".repeat(65)}NEEDLE_AT_TAIL_99` : "short",
      })),
    },
    [],
    {},
    "plain-scalar",
  ];

  for (const sample of samples) {
    const serialized = serializeValueToJsonl(sample);
    for (const line of serialized.lines) {
      assert.doesNotThrow(() => JSON.parse(line));
    }
    const restored = parseJsonlValue(serialized.lines.join("\n"), serialized.format);
    assert.deepEqual(restored, sample);
  }

  // Verify artifact_grep keeps the matched token visible even near the tail of a wide JSONL record
  const baseDir = mkdtempSync(join(tmpdir(), "agent-platform-jsonl-grep-"));
  try {
    const store = new ToolArtifactStore("run-jsonl-1", baseDir, 200);
    const payload = samples[1];
    const offloaded = store.maybeOffload("github_list_pull_requests", payload);
    assert.ok(offloaded);
    const grepRes = store.grep({
      artifactId: offloaded.artifactId,
      pattern: "NEEDLE_AT_TAIL_99",
      contextLines: 0,
    });
    assert.equal(grepRes.totalMatches, 1);
    assert.match(grepRes.matches[0]?.text ?? "", /NEEDLE_AT_TAIL_99/);
    assert.match(grepRes.matches[0]?.text ?? "", /^\["prs",7,/);
    assert.ok(
      formatValueAsJsonlLines(payload).length <
        JSON.stringify(payload, null, 2).split("\n").length / 4,
    );
    assert.equal(
      formatToolMessageContent([
        { agentId: "research.agent", status: "done", output: "ok1" },
        { agentId: "research.agent", status: "done", output: "ok2" },
      ]),
      '{"agentId":"research.agent","status":"done","output":"ok1"}\n{"agentId":"research.agent","status":"done","output":"ok2"}',
    );
    assert.equal(formatToolMessageContent({ ok: true }), '{"ok":true}');
  } finally {
    rmSync(baseDir, { recursive: true, force: true });
  }
});

test("ToolHub and LazyToolRuntime unify registration, annotations, VM async scripts, and sandbox isolation", async () => {
  const makeEntry = (
    contract: ToolCatalogEntry["contract"],
    inputSchema: Record<string, unknown>,
  ): ToolCatalogEntry => ({
    contract,
    inputSchema,
    assigned: true,
    bind: () => ({
      contract,
      inputSchema,
      parseInput: (input) => input,
      handler: async () => ({}),
    }),
  });
  const hub = new ToolHub([
    makeEntry(
      {
        name: "github_list_repos",
        description: "List organization repositories",
        requiredRole: "member",
        risk: "read",
        sideEffects: false,
        idempotent: true,
        scope: "conversation",
        timeoutMs: 10_000,
        category: "research",
        serverId: "github",
        remoteName: "list_repos",
      },
      {
        type: "object",
        properties: { owner: { type: "string", description: "Org name" } },
        required: ["owner"],
      },
    ),
    makeEntry(
      {
        name: "mcp_deadbeef1234",
        description: "Fetch mail inbox",
        requiredRole: "member",
        risk: "read",
        sideEffects: false,
        idempotent: true,
        scope: "conversation",
        timeoutMs: 10_000,
        category: "external",
        serverId: "gmail",
        remoteName: "list_emails",
      },
      {
        type: "object",
        properties: { folder: { type: "string", description: "Mail folder" } },
      },
    ),
  ]);
  const runtime = new LazyToolRuntime(hub);
  const allowed = ["github_list_repos", "mcp_deadbeef1234"];

  // Group summary uses human-readable namespaces and compact parameter signatures (no 32-char hash exposure).
  assert.deepEqual(runtime.summarizeVisibleGroups("member", allowed), {
    "mcp.github": ["list_repos(owner:string)"],
    "mcp.gmail": ["list_emails(folder?:string)"],
  });
  const discovered = runtime.discover({ tools: ["mcp.gmail.list_emails"] }, "member", allowed);
  assert.equal(discovered.tools?.[0]?.scriptCall, "mcp.gmail.list_emails");
  assert.equal(discovered.tools?.[0]?.params.folder?.type, "string");
  assert.equal(
    runtime.resolveName("mcp.github.list_repos", "member", allowed),
    "github_list_repos",
  );
  assert.equal(runtime.resolveName("mcp.gmail.list_emails", "member", allowed), "mcp_deadbeef1234");
  assert.equal(runtime.resolveName("list_emails", "member", allowed), "mcp_deadbeef1234");
  assert.deepEqual(runtime.suggestNames("emails", "member", allowed), ["mcp.gmail.list_emails"]);

  // Required parameters sort before optional ones so +N truncation never hides required fields.
  const manyHub = new ToolHub([
    makeEntry(
      {
        name: "demo_many",
        description: "Many params",
        requiredRole: "member",
        risk: "read",
        sideEffects: false,
        idempotent: true,
        scope: "conversation",
        timeoutMs: 10_000,
        category: "external",
      },
      {
        type: "object",
        required: ["target_id"],
        properties: {
          opt1: { type: "string" },
          opt2: { type: "string" },
          opt3: { type: "string" },
          opt4: { type: "string" },
          opt5: { type: "string" },
          opt6: { type: "string" },
          opt7: { type: "string" },
          opt8: { type: "string" },
          opt9: { type: "string" },
          target_id: { type: "string" },
        },
      },
    ),
  ]);
  const manySig = new LazyToolRuntime(manyHub).summarizeVisibleGroups("member", ["demo_many"])
    .external?.[0];
  assert.ok(manySig?.startsWith("demo_many(target_id:string,"), `unexpected sig: ${manySig}`);
  assert.ok(manySig?.endsWith(",+1)"));

  // Code-mode async script orchestrates multiple tools in memory and returns compact filtered output.
  const called: { name: string; args: Record<string, unknown> }[] = [];
  const execOut = await runtime.execScript(
    {
      code: `
        const [repos, mail] = await Promise.all([
          mcp.github.list_repos({ owner: "acme" }),
          mcp.gmail.list_emails({ folder: "inbox" }),
        ]);
        const hits = mail.items.filter((m) => /urgent/i.test(m.subject));
        print("matched " + hits.length + " in " + repos.repos[0]);
        return { count: hits.length, repo: repos.repos[0] };
      `,
    },
    "member",
    allowed,
    new AbortController().signal,
    async (toolName, args) => {
      called.push({ name: toolName, args });
      if (toolName === "github_list_repos") {
        return { rawCleanResult: { repos: ["acme/core"] }, archivedRecordId: "res_1" };
      }
      return {
        rawCleanResult: {
          items: [
            { subject: "URGENT: deploy" },
            { subject: "newsletter" },
            { subject: "urgent: alert" },
          ],
        },
      };
    },
  );
  assert.equal(execOut.toolCalls, 2);
  assert.deepEqual(execOut.logs, ["matched 2 in acme/core"]);
  assert.deepEqual(execOut.result, { count: 2, repo: "acme/core" });
  assert.deepEqual(execOut.recordIds, ["res_1"]);
  assert.equal(called.length, 2);

  // Hardened VM membrane blocks host `.constructor.constructor` escapes.
  await assert.rejects(
    runtime.execScript(
      { code: `return print.constructor.constructor("return process")();` },
      "member",
      allowed,
      new AbortController().signal,
      async () => ({ rawCleanResult: {} }),
    ),
    /脚本执行失败/,
  );
});

test("web tool signatures expose the real types and errors keep strict validation", async () => {
  const base = {
    category: "research",
    description: "Read public evidence",
    requiredRole: "member",
    risk: "read",
    sideEffects: false,
    idempotent: true,
    scope: "conversation",
    timeoutMs: 1_000,
  } as const;
  const webFetchSchema = {
    type: "object" as const,
    required: ["url"],
    additionalProperties: false,
    properties: {
      url: { type: "string" as const, minLength: 8, maxLength: 2048 },
      mode: { type: "string" as const, enum: ["auto", "http", "browser"] as const },
      maxChars: { type: "integer" as const, minimum: 500, maximum: 30_000 },
      includeLinks: { type: "boolean" as const },
      docsQuery: { type: "string" as const, minLength: 1, maxLength: 80 },
      focus: { type: "string" as const, minLength: 1, maxLength: 80 },
    },
  };
  const searchInputSchema = {
    type: "object" as const,
    required: ["query"],
    additionalProperties: false,
    properties: {
      query: { type: "string" as const, minLength: 2, maxLength: 400 },
      limit: { type: "integer" as const, minimum: 1, maximum: 12 },
      scope: {
        type: "string" as const,
        enum: ["concept", "docs", "news", "publication", "finance", "general"] as const,
      },
      timeRange: {
        type: "string" as const,
        enum: ["24h", "7d", "14d", "30d", "90d", "1y", "2y", "custom"] as const,
      },
      topic: {
        type: "string" as const,
        enum: ["general", "news", "finance", "publication"] as const,
      },
      startDate: { type: "string" as const },
      endDate: { type: "string" as const },
      domains: { type: "array" as const, maxItems: 10, items: { type: "string" as const } },
      depth: {
        type: "string" as const,
        enum: ["quick", "standard", "deep", "basic", "advanced"] as const,
      },
    },
  };
  const entries = [
    { name: "web_fetch", inputSchema: webFetchSchema },
    { name: "web_search", inputSchema: searchInputSchema },
  ].map(({ name, inputSchema }): ToolCatalogEntry => {
    const contract = { ...base, name };
    return {
      contract,
      inputSchema,
      bind: () => ({
        contract,
        inputSchema,
        parseInput: (input) => validateToolArgs(inputSchema, input),
        handler: async (input) => input,
      }),
    };
  });
  const allowedTools = entries.map(({ contract }) => contract.name);
  const runtime = new LazyToolRuntime(entries);
  const summary = runtime.summarizeVisibleGroups("member", allowedTools).research ?? [];
  assert.deepEqual(summary, [
    "web_fetch(url:string,mode?:auto|http|browser,maxChars?:integer[500..30000],includeLinks?:boolean,docsQuery?:string[<=80],focus?:string[<=80])",
    "web_search(query:string,limit?:integer[1..12],scope?:concept|docs|news|publication|finance|general,timeRange?:24h|7d|14d|30d|90d|1y|2y|custom,topic?:general|news|finance|publication,startDate?:string,endDate?:string,domains?:string[],depth?:quick|standard|deep|basic|advanced)",
  ]);

  const registry = new ToolRegistry(() => {});
  for (const entry of entries) registry.register(entry.bind({ read: () => ({}) }));
  const context = {
    actorId: "tester",
    role: "owner" as const,
    conversationId: "test",
    runId: "test",
    signal: new AbortController().signal,
    allowedTools,
  };
  const args = { url: "https://opencode.ai/docs/mcp-servers", focus: "mcp.servers" };
  assert.deepEqual(await registry.call("web_fetch", args, context), args);
  await assert.rejects(
    registry.call("web_fetch", { ...args, focus: ["Config"] }, context),
    /focus\?:string/,
  );
  await assert.rejects(
    registry.call("web_fetch", { ...args, mode: "fast" }, context),
    /mode\?:auto\|http\|browser/,
  );
  const searchArgs = { query: "OpenCode", limit: 3 };
  assert.deepEqual(await registry.call("web_search", searchArgs, context), searchArgs);
  await assert.rejects(
    registry.call("web_search", { ...searchArgs, topK: 3 }, context),
    /Unexpected tool argument: topK/,
  );
});

test("PayloadRefTable compacts repeated URLs, path/namespace prefixes, and long literals and expands bidirectionally", () => {
  const table = new PayloadRefTable();
  const payload = {
    urls: [
      "https://github.com/PVPGOOD/agent-platform/releases/tag/v0.9.0",
      "https://github.com/PVPGOOD/agent-platform/releases/tag/v0.8.0",
      "https://github.com/PVPGOOD/agent-platform/releases/tag/v0.7.0",
      "https://github.com/PVPGOOD/agent-platform/blob/main/deploy/README.md",
      "https://github.com/PVPGOOD/agent-platform/releases/download/v0.9.0/app-win.tar.gz",
      "https://github.com/PVPGOOD/agent-platform/releases/download/v0.9.0/app-mac.tar.gz",
      "https://github.com/PVPGOOD/agent-platform/releases/download/v0.9.0/app-linux.tar.gz",
    ],
    files: [
      "packages/core/src/agents/execution.ts",
      "packages/core/src/agents/runner.ts",
      "packages/core/src/agents/tool-pipeline.ts",
      "packages/core/src/agents/context.ts",
    ],
    notes: [
      "Standard Apache-2.0 License Boilerplate Header Notice",
      "Standard Apache-2.0 License Boilerplate Header Notice",
      "Standard Apache-2.0 License Boilerplate Header Notice",
    ],
  };

  const compacted = table.compact(payload) as typeof payload & { refs?: Record<string, string> };
  assert.ok(compacted.refs && Object.keys(compacted.refs).length >= 2);
  const rawLen = JSON.stringify(payload).length;
  const compactedLen = JSON.stringify(compacted).length;
  assert.ok(compactedLen < rawLen, `expected ${compactedLen} < ${rawLen}`);
  // Repeated URL prefix & path prefix & exact boilerplate were all hoisted.
  const refValues = Object.values(compacted.refs!);
  assert.ok(refValues.some((v) => v.startsWith("https://github.com/PVPGOOD/agent-platform")));
  assert.ok(refValues.some((v) => v.includes("packages/core/src/agents/")));
  assert.ok(refValues.includes("Standard Apache-2.0 License Boilerplate Header Notice"));

  // Roundtrip expansion restores every single field identically.
  const { refs: _refs, ...withoutRefs } = compacted;
  assert.deepEqual(table.expandValue(withoutRefs), payload);

  // Outgoing text auto-expands leftover refs while preserving unknown tokens.
  const repoEntry = Object.entries(compacted.refs!).find(([, v]) =>
    v.startsWith("https://github.com/PVPGOOD/agent-platform"),
  );
  assert.ok(repoEntry);
  const [repoRef, repoPrefix] = repoEntry;
  assert.equal(
    table.expandText(`详见 ${repoRef}/tag/v0.9.0 以及未知 $r999`),
    `详见 ${repoPrefix}/tag/v0.9.0 以及未知 $r999`,
  );
});

test("script summaries stay inline up to the serialized size limit", () => {
  const baseDir = mkdtempSync(join(tmpdir(), "agent-platform-artifact-test-"));
  try {
    const store = new ToolArtifactStore("script", baseDir, 240);
    const options = mcpOffloadOptions("tool_exec");
    const logs = Array.from({ length: 16 }, () => "finding".repeat(6));
    assert.equal(store.maybeOffload("tool_exec", { logs }, options), null);
    assert.ok(
      store.maybeOffload("tool_exec", { logs: [...logs, "x".repeat(33_000)] }, options)?.artifactId,
    );
  } finally {
    rmSync(baseDir, { recursive: true, force: true });
  }
});

test("partitionToolBatch runs consecutive reads in parallel and enforces sequential write barriers", async () => {
  const items = [
    { id: "r1", readOnly: true },
    { id: "r2", readOnly: true },
    { id: "w1", readOnly: false },
    { id: "r3", readOnly: true },
    { id: "r4", readOnly: true },
  ];
  const stages = partitionToolBatch(items, (i) => i.readOnly);
  assert.deepEqual(
    stages.map((s) => ({ parallel: s.parallel, ids: s.items.map((x) => x.id) })),
    [
      { parallel: true, ids: ["r1", "r2"] },
      { parallel: false, ids: ["w1"] },
      { parallel: true, ids: ["r3", "r4"] },
    ],
  );

  const timeline: string[] = [];
  let inFlight = 0;
  let maxReadOverlap = 0;
  await runToolBatchStages(stages, 6, async (item) => {
    inFlight++;
    if (item.readOnly) maxReadOverlap = Math.max(maxReadOverlap, inFlight);
    else assert.equal(inFlight, 1, "write barrier must run exclusively");
    timeline.push(`start:${item.id}`);
    await new Promise((r) => setTimeout(r, 15));
    timeline.push(`end:${item.id}`);
    inFlight--;
  });
  assert.equal(maxReadOverlap, 2);
  assert.ok(timeline.indexOf("end:r1") < timeline.indexOf("start:w1"));
  assert.ok(timeline.indexOf("end:r2") < timeline.indexOf("start:w1"));
  assert.ok(timeline.indexOf("end:w1") < timeline.indexOf("start:r3"));
});

test("filterCatalogByToolGroups narrows worker tools to requested groups while keeping builtins", () => {
  const mk = (name: string, category: "builtin" | "research" | "sandbox"): ToolCatalogEntry => ({
    ...(category === "builtin" ? {} : { assigned: true as const }),
    contract: {
      name,
      description: name,
      requiredRole: "member",
      risk: "read",
      sideEffects: false,
      idempotent: true,
      scope: "conversation",
      timeoutMs: 1_000,
      category,
    },
    inputSchema: { type: "object", properties: {} },
    bind: () => ({
      contract: mk(name, category).contract,
      inputSchema: { type: "object", properties: {} },
      parseInput: (x) => x,
      handler: async () => "ok",
    }),
  });
  const catalog = [
    mk("tool_call", "builtin"),
    mk("web_search", "research"),
    mk("sandbox_read_file", "sandbox"),
  ];
  const researchOnly = filterCatalogByToolGroups(catalog, ["research"]).map((e) => e.contract.name);
  assert.deepEqual(researchOnly, ["tool_call", "web_search"]);
  const sandboxOnly = filterCatalogByToolGroups(catalog, ["sandbox"]).map((e) => e.contract.name);
  assert.deepEqual(sandboxOnly, ["tool_call", "sandbox_read_file"]);
});

test("offloaded structured artifacts expose schema and support direct jsonPath reads even when raw artifacts exist", () => {
  const baseDir = mkdtempSync(join(tmpdir(), "agent-platform-artifact-test-"));
  try {
    const store = new ToolArtifactStore("structured-fields", baseDir, 240);
    for (const [tool, data, path] of [
      ["custom_repo_info", { readme: "overview" }, "readme"],
      ["custom_commits", { recentCommits: [{ subject: "overview" }] }, "recentCommits"],
      [
        "custom_digest",
        { maintenance: { recentCommits: [{ subject: "overview" }] } },
        "maintenance.recentCommits",
      ],
    ] as const) {
      const raw = store.saveRaw(tool, {
        contentType: "application/json",
        rawText: "{}",
        rawBytes: 2,
      });
      const result = store.maybeOffload(tool, { ...data, padding: "x".repeat(400) })!;
      assert.notEqual(raw.artifactId, result.artifactId);
      assert.match(
        store.read({ artifactId: result.artifactId, jsonPath: path }).content,
        /overview/,
      );
    }
  } finally {
    rmSync(baseDir, { recursive: true, force: true });
  }
});

test("tool_exec aborts sibling in-flight calls when Promise.all fails fast", async () => {
  const makeEntry = (name: string): ToolCatalogEntry => ({
    contract: {
      name,
      description: name,
      requiredRole: "member",
      risk: "read",
      sideEffects: false,
      idempotent: true,
      scope: "conversation",
      timeoutMs: 10_000,
      category: "research",
    },
    inputSchema: { type: "object", properties: { q: { type: "string" } } },
    bind: () => ({
      contract: {
        name,
        description: name,
        requiredRole: "member",
        risk: "read",
        sideEffects: false,
        idempotent: true,
        scope: "conversation",
        timeoutMs: 10_000,
        category: "research",
      },
      parseInput: (input) => input,
      handler: async (input) => input,
    }),
  });
  const runtime = new LazyToolRuntime(new ToolHub([makeEntry("web_search")]));
  let observedSignal: AbortSignal | undefined;
  let completedSlow = false;

  await assert.rejects(
    runtime.execScript(
      {
        code: `
          return await Promise.all([
            call("nonexistent.tool", {}),
            call("research.web_search", { q: "slow" }),
          ]);
        `,
      },
      "member",
      ["web_search"],
      new AbortController().signal,
      async (_toolName, _args, signal) => {
        observedSignal = signal;
        await new Promise<void>((resolve, reject) => {
          if (signal.aborted) {
            reject(signal.reason);
            return;
          }
          const timer = setTimeout(() => {
            completedSlow = true;
            resolve();
          }, 5_000);
          signal.addEventListener(
            "abort",
            () => {
              clearTimeout(timer);
              reject(signal.reason);
            },
            { once: true },
          );
        });
        return { rawCleanResult: { ok: true } };
      },
    ),
    /nonexistent\.tool/,
  );

  assert.equal(observedSignal?.aborted, true);
  assert.equal(completedSlow, false);
});

test("ToolHub resolves every group.method entry shown in visible summaries including info_search", () => {
  const makeEntry = (name: string, category: "research" | "external"): ToolCatalogEntry => ({
    contract: {
      name,
      description: name,
      requiredRole: "member",
      risk: "read",
      sideEffects: false,
      idempotent: true,
      scope: "conversation",
      timeoutMs: 10_000,
      category,
    },
    inputSchema: { type: "object", properties: { query: { type: "string", maxLength: 80 } } },
    bind: () => ({
      contract: {
        name,
        description: name,
        requiredRole: "member",
        risk: "read",
        sideEffects: false,
        idempotent: true,
        scope: "conversation",
        timeoutMs: 10_000,
        category,
      },
      parseInput: (input) => input,
      handler: async (input) => input,
    }),
  });
  const allowed = ["info_search", "info_digest", "web_image_inspect", "custom_probe"];
  const hub = new ToolHub([
    makeEntry("info_search", "research"),
    makeEntry("info_digest", "research"),
    makeEntry("web_image_inspect", "research"),
    makeEntry("custom_probe", "external"),
  ]);
  const runtime = new LazyToolRuntime(hub);
  const groups = runtime.summarizeVisibleGroups("member", allowed);

  for (const [group, sigs] of Object.entries(groups)) {
    for (const sig of sigs) {
      const method = sig.split("(")[0]!;
      assert.ok(
        runtime.resolveName(`${group}.${method}`, "member", allowed),
        `expected ${group}.${method} to resolve`,
      );
    }
  }
  assert.equal(runtime.resolveName("research.info_search", "member", allowed), "info_search");
  assert.equal(runtime.resolveName("tools.info_search", "member", allowed), "info_search");
  assert.equal(
    runtime.resolveName("research.web_image_inspect", "member", allowed),
    "web_image_inspect",
  );
});

test("artifact_read strips redundant result. prefix and lists top-level keys on miss", () => {
  const baseDir = mkdtempSync(join(tmpdir(), "agent-platform-artifact-test-"));
  try {
    const store = new ToolArtifactStore("result-prefix", baseDir, 240);
    const offloaded = store.maybeOffload("web_search", {
      source: "hybrid-web-search",
      sources: [{ url: "https://example.com", title: "Demo", snippet: "x".repeat(400) }],
    })!;
    const ok = store.read({ artifactId: offloaded.artifactId, jsonPath: "result.sources" });
    assert.equal(ok.jsonPath, "sources");
    assert.match(ok.content, /https:\/\/example\.com/);

    assert.throws(
      () => store.read({ artifactId: offloaded.artifactId, jsonPath: "missing.field" }),
      /可用顶层路径：.*sources/,
    );
  } finally {
    rmSync(baseDir, { recursive: true, force: true });
  }
});

test("sanitizeToolError preserves actionable extension validation, execution, and host errors", () => {
  const valErr = new ExtensionToolValidationError('Argument "focus" length must be <= 80');
  const wrappedVal = new Error(
    `${valErr.message}（期望参数：web_fetch(url:string, focus?:string[<=80])）`,
    { cause: valErr },
  );
  assert.match(
    sanitizeToolError(wrappedVal),
    /工具参数校验失败：Argument "focus" length must be <= 80/,
  );
  assert.match(sanitizeToolError(wrappedVal), /focus\?:string\[<=80\]/);

  assert.equal(
    sanitizeToolError(new ExtensionToolExecutionError("agent not found")),
    "agent not found",
  );
  assert.match(
    sanitizeToolError(new ExtensionToolExecutionError("Bearer secret-token-123 rejected")),
    /\[REDACTED\]/,
  );
  assert.match(
    sanitizeToolError(new Error("Host fetch response exceeds limit (2097152 bytes)")),
    /超过大小上限/,
  );
  assert.match(
    sanitizeToolError(new Error("未检测到本机 CloakBrowser / Chrome / Edge 无头浏览器")),
    /未安装无头浏览器/,
  );
  assert.match(sanitizeToolError(new TypeError("fetch failed")), /远端网络连接失败/);
});

test("tool_exec attaches VM-realm .text alias on content documents without JSON duplication and allows read-only eager tools", async () => {
  const makeEntry = (
    name: string,
    category: "research" | "builtin",
    risk: "read" | "write" = "read",
  ): ToolCatalogEntry => ({
    contract: {
      name,
      description: name,
      requiredRole: "member",
      risk,
      sideEffects: risk !== "read",
      idempotent: risk === "read",
      scope: "conversation",
      timeoutMs: 10_000,
      category,
    },
    inputSchema: { type: "object", properties: { id: { type: "string" } } },
    bind: () => ({
      contract: {
        name,
        description: name,
        requiredRole: "member",
        risk,
        sideEffects: risk !== "read",
        idempotent: risk === "read",
        scope: "conversation",
        timeoutMs: 10_000,
        category,
      },
      parseInput: (input) => input,
      handler: async (input) => input,
    }),
  });

  const runtime = new LazyToolRuntime(
    new ToolHub([
      makeEntry("github_get_file_contents", "research", "read"),
      makeEntry("research_read", "builtin", "read"),
      makeEntry("memory_save", "builtin", "write"),
      makeEntry("tool_exec", "builtin", "read"),
    ]),
  );
  const allowed = ["github_get_file_contents", "research_read", "memory_save", "tool_exec"];

  const out = await runtime.execScript(
    {
      code: `
        const doc = await call("github_get_file_contents", { id: "doc1" });
        const rec = await call("research_read", { id: "rec1" });
        return {
          textLen: (doc.text || "").length,
          sameAsContent: doc.text === doc.content,
          rawDoc: doc,
          recText: rec.text,
        };
      `,
    },
    "member",
    allowed,
    new AbortController().signal,
    async (toolName) => {
      if (toolName === "github_get_file_contents") {
        return { rawCleanResult: { path: "docs/00.md", content: "# Title\nLine 2" } };
      }
      if (toolName === "research_read") {
        return { rawCleanResult: { recordId: "rec1", content: "record body" } };
      }
      throw new Error(`unexpected tool: ${toolName}`);
    },
  );

  const res = out.result as {
    textLen: number;
    sameAsContent: boolean;
    rawDoc: Record<string, unknown>;
    recText: string;
  };
  assert.equal(res.textLen, "# Title\nLine 2".length);
  assert.equal(res.sameAsContent, true);
  assert.equal("text" in res.rawDoc, false);
  assert.equal(res.recText, "record body");

  // Side-effecting and meta/orchestration eager tools stay blocked in tool_exec.
  for (const blocked of ["memory_save", "tool_exec"]) {
    await assert.rejects(
      runtime.execScript(
        { code: `return await call(${JSON.stringify(blocked)}, {});` },
        "member",
        allowed,
        new AbortController().signal,
        async () => ({ rawCleanResult: {} }),
      ),
      /不存在或未对当前角色授权/,
    );
  }
});

test("source-list offload exposes itemKeys & top-level fields, read reports parent keys on miss, and VM binds canonical read-only tools", async () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-platform-source-keys-"));
  try {
    const store = new ToolArtifactStore("test-source-keys", dir, 240);
    const largePayload = {
      text: "Summary line\n".repeat(400),
      sources: Array.from({ length: 12 }, (_, idx) => ({
        url: `https://example.org/doc-${idx}`,
        title: `Doc ${idx}`,
        snippet: `Excerpt ${idx} `.repeat(30),
      })),
      data: { total: 12, query: "test" },
    };
    const envelope = store.maybeOffload("web_search", largePayload) as {
      offloaded: true;
      artifactId: string;
      schema: Record<string, unknown>;
    };
    assert.equal(envelope.offloaded, true);
    const schema = envelope.schema;
    const sourcesSchema = schema.sources as { length: number; itemKeys?: string[] };
    assert.equal(sourcesSchema.length, 12);
    assert.deepEqual(sourcesSchema.itemKeys, ["url", "title", "snippet"]);
    assert.ok("text" in schema);
    assert.ok("data" in schema);

    assert.throws(
      () => store.read({ artifactId: envelope.artifactId, jsonPath: "sources[0].content" }),
      (error: Error) => {
        assert.match(error.message, /"sources\[0\]" 可用字段：url, title, snippet/);
        assert.match(error.message, /可用顶层路径：text, sources, data/);
        return true;
      },
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }

  // Canonical bare names (e.g. github_get_file_contents, research_read) work directly in tool_exec.
  const makeEntry = (name: string, category: "research" | "builtin"): ToolCatalogEntry => {
    const contract = {
      name,
      description: name,
      requiredRole: "member" as const,
      risk: "read" as const,
      sideEffects: false,
      idempotent: true,
      scope: "conversation" as const,
      timeoutMs: 5_000,
      category,
    };
    const inputSchema = {
      type: "object" as const,
      properties: { id: { type: "string" as const } },
    };
    return {
      ...(category === "research" ? { assigned: true as const } : {}),
      contract,
      inputSchema,
      bind: () => ({
        contract,
        inputSchema,
        parseInput: (v) => v,
        handler: async () => ({}),
      }),
    };
  };
  const runtime = new LazyToolRuntime([
    makeEntry("github_get_file_contents", "research"),
    makeEntry("research_read", "builtin"),
  ]);
  const out = await runtime.execScript(
    {
      code: `
        const f = await github_get_file_contents({ id: "README.md" });
        const r = await research_read({ id: "res_1" });
        return { f: f.text, r: r.text };
      `,
    },
    "member",
    ["github_get_file_contents", "research_read"],
    new AbortController().signal,
    async (toolName) => ({ rawCleanResult: { content: `ok:${toolName}` } }),
  );
  assert.deepEqual(out.result, { f: "ok:github_get_file_contents", r: "ok:research_read" });
});
