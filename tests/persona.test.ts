import test from "node:test";
import { turnPersonaPage } from "../packages/core/src/runs/turn-evidence.js";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  SYSTEM_SKILLS,
  DEFAULT_CHAT_PERSONA,
  DEFAULT_RESPONSE_SEGMENT,
  chatAgent,
  composeChatInstruction,
  finalizeSegments,
  formatSkillsIndexForAgent,
  formatSystemSkillsForAgent,
  parseStreamingSegments,
  readSkills,
  resolvePersonaTier,
} from "@agent-platform/domains";
import { agentPersonaSchema } from "@agent-platform/api-contracts";
import { messageSchema } from "@agent-platform/protocol";
import { assembleContext, messageOutputFormat } from "@agent-platform/core";
import { PlatformStore, type ArchivedMessage } from "@agent-platform/store";
import { ConfigurationService } from "../backends/server/src/configuration.js";
import { CredentialVault } from "../backends/server/src/credentials.js";
import { createApplication } from "../backends/server/src/app.js";

test("default persona fits the editable API contract", () => {
  assert.deepEqual(agentPersonaSchema.parse(DEFAULT_CHAT_PERSONA), DEFAULT_CHAT_PERSONA);
});

test("composeChatInstruction keeps hard constraints first and appends persona + examples", () => {
  const base = chatAgent.instruction;
  const disabled = composeChatInstruction(base, { ...DEFAULT_CHAT_PERSONA, enabled: false });
  assert.equal(disabled, base);

  const enabled = composeChatInstruction(
    base,
    DEFAULT_CHAT_PERSONA,
    {
      ...DEFAULT_RESPONSE_SEGMENT,
      enabled: true,
    },
    { includeSystemSkills: true },
  );
  assert.ok(enabled.startsWith(base));
  assert.ok(enabled.includes("[系统边界与防泄露底线]"));
  assert.ok(enabled.includes("允许并要求你主动打破"));
  assert.ok(enabled.includes("[人称、动作描写、克制 @ 与互动基线规范]"));
  assert.ok(enabled.includes("[结论先行、简洁回答与按端排版]"));
  assert.ok(enabled.includes("直接说重点，去 AI 味"));
  assert.ok(enabled.includes("优先用紧凑表格与分层结构拉高信息密度"));
  assert.ok(enabled.includes("[默认角色契约"));
  assert.ok(enabled.includes("ATRI"));
  assert.equal(DEFAULT_CHAT_PERSONA.pronoun, "我 / ATRI");
  assert.ok(enabled.includes("ATRI · 核心人格"));
  assert.ok(enabled.includes("妈妈系 · 受邀时的温柔"));
  assert.ok(enabled.includes("第一人称「我」"));
  assert.ok(enabled.includes("严禁连续括号叠罗汉"));
  assert.ok(enabled.includes("不使用 Markdown 标题、引用块或链接语法"));
  assert.ok(enabled.includes("适当 `@`，不要每条消息都 `@`"));
  assert.ok(!enabled.includes("拖着下巴"));
  assert.ok(enabled.includes("[参考语感片段"));
  assert.ok(!enabled.includes("回复：<msg>"), "examples must not be line-split into <msg> tags");
  assert.ok(enabled.includes("[流式片段标记协议]"));
  assert.ok(enabled.includes("<msg>"));
  assert.ok(enabled.includes("</msg>"));
});

test("composeChatInstruction uses configured persona material without injecting extra examples", () => {
  const persona = {
    ...DEFAULT_CHAT_PERSONA,
    style: "平静简短，按对方需要回答。",
    examples: [{ scene: "问候", user: "你好", assistant: "你好。" }],
  };
  const instruction = composeChatInstruction("基础约束", persona);
  assert.equal(instruction.split(persona.style).length - 1, 1);
  assert.equal(instruction.split("场景：").length - 1, persona.examples.length);
  assert.equal(instruction.split("用户：").length - 1, persona.examples.length);
  assert.equal(instruction.split("回复：").length - 1, persona.examples.length);

  const withoutExamples = composeChatInstruction("基础约束", { ...persona, examples: [] });
  assert.ok(!withoutExamples.includes("用户："));
  assert.ok(!withoutExamples.includes("回复："));
});

test("parseStreamingSegments streams completed blocks and falls back gracefully", () => {
  const config = { ...DEFAULT_RESPONSE_SEGMENT, enabled: true };

  // Partial opening tag should not leak
  assert.deepEqual(parseStreamingSegments("<ms", config), {
    completed: [],
    currentText: "",
    pending: true,
    fallbackText: null,
  });

  // Unclosed first segment streams live text while stripping partial closing tag
  assert.deepEqual(parseStreamingSegments("<msg>我看看捏，正在</ms", config), {
    completed: [],
    currentText: "我看看捏，正在",
    pending: true,
    fallbackText: null,
  });

  // First segment closes while second is still streaming live
  assert.deepEqual(parseStreamingSegments("<msg>我看看捏~</msg>\n<msg>找到原因啦，是", config), {
    completed: ["我看看捏~"],
    currentText: "找到原因啦，是",
    pending: true,
    fallbackText: null,
  });

  // Long plain text without delimiters triggers smooth fallback
  const plain =
    "这是一段模型在长上下文里忘记写起始符和终止符时直接输出的完整回复内容，用来验证流式兜底不会白屏，而是平滑展示给用户看，长度超过八十个字符就自动切回普通流式展示。";
  const fallback = parseStreamingSegments(plain, config);
  assert.deepEqual(fallback.completed, []);
  assert.equal(fallback.pending, false);
  assert.equal(fallback.fallbackText, plain);
});

test("finalizeSegments extracts closed blocks, strips orphan tags, and preserves plain fallback", () => {
  const config = { ...DEFAULT_RESPONSE_SEGMENT, enabled: true };

  assert.deepEqual(finalizeSegments("<msg>第一段~</msg>\n<msg>第二段 qwq</msg>", config), [
    "第一段~",
    "第二段 qwq",
  ]);

  // Unclosed trailing segment should not lose text or leak tags
  assert.deepEqual(finalizeSegments("<msg>第一段~</msg>\n<msg>忘记闭合的第二段", config), [
    "第一段~",
    "忘记闭合的第二段",
  ]);

  // Plain text without any delimiter should pass through intact
  assert.deepEqual(finalizeSegments("直接回答的普通内容", config), ["直接回答的普通内容"]);

  // Disabled config returns raw trimmed text as single item
  assert.deepEqual(finalizeSegments("  <msg>原样保留</msg>  ", { ...config, enabled: false }), [
    "<msg>原样保留</msg>",
  ]);
});

test("ConfigurationService persists chat.main persona & responseSegment and rejects non-main agents", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-platform-persona-"));
  const store = new PlatformStore(path.join(dir, "platform.sqlite"));
  const vault = new CredentialVault(path.join(dir, "master.key"));
  const config = new ConfigurationService(store, vault);

  try {
    const main = config.agents().find((item) => item.id === "chat.main");
    assert.ok(main);
    assert.equal(main.binding.persona?.name, "ATRI");
    assert.equal(main.binding.responseSegment?.enabled, true);
    assert.equal(main.binding.responseSegment?.splitDeliveries, true);

    const updated = config.bind("chat.main", {
      ...main.binding,
      persona: {
        ...DEFAULT_CHAT_PERSONA,
        name: "小薇",
      },
      responseSegment: {
        enabled: true,
        startDelimiter: "<<<",
        endDelimiter: ">>>",
        splitDeliveries: true,
      },
    });
    assert.equal(updated.binding.persona?.name, "小薇");
    assert.equal(updated.binding.responseSegment?.enabled, true);

    const runtimeAgent = config.agent();
    assert.ok(runtimeAgent.instruction.includes("小薇"));
    assert.ok(runtimeAgent.instruction.includes("<<<"));
    assert.equal(runtimeAgent.responseSegment?.endDelimiter, ">>>");

    // Reopening ConfigurationService preserves explicitly customized persona,
    // while resetting back to default ATRI decouples stored snapshot so future upgrades auto-apply.
    const reopened = new ConfigurationService(store, vault);
    assert.equal(
      reopened.agents().find((item) => item.id === "chat.main")?.binding.persona?.name,
      "小薇",
    );

    reopened.bind("chat.main", {
      ...updated.binding,
      persona: DEFAULT_CHAT_PERSONA,
      responseSegment: DEFAULT_RESPONSE_SEGMENT,
    });
    const storedAfterReset = store.settings.get<{
      binding: { persona?: unknown; responseSegment?: unknown };
    }>("configuration");
    assert.equal(storedAfterReset?.binding.persona, undefined);
    assert.equal(storedAfterReset?.binding.responseSegment, undefined);

    const snapshot = store.settings.get("configuration");
    const restarted = new ConfigurationService(store, vault);
    assert.deepEqual(store.settings.get("configuration"), snapshot);
    assert.equal(restarted.agent().id, "chat.main");
    const fastWorker = config.agents().find((item) => item.id === "worker.fast");
    assert.ok(fastWorker);
    assert.throws(
      () =>
        config.bind("worker.fast", {
          ...fastWorker.binding,
          persona: DEFAULT_CHAT_PERSONA,
        }),
      /仅对话主 Agent 支持人设与流式片段配置/,
    );

    // Legacy research.agent / coding.specialist specialistBindings are pruned on read so
    // worker.fast and worker.heavy fall back cleanly to default model routing.
    const rawCfg = store.settings.get<Record<string, unknown>>("configuration")!;
    store.settings.set("configuration", {
      ...rawCfg,
      specialistBindings: {
        "research.agent": { revision: 2, models: ["mock-chat"], temperature: 0.1 },
        "coding.specialist": { revision: 2, models: ["mock-chat"], temperature: 0.2 },
      },
    });
    const migrated = new ConfigurationService(store, vault);
    assert.equal(migrated.agents().find((item) => item.id === "worker.fast")?.inheritsModels, true);
    assert.equal(
      migrated.agents().find((item) => item.id === "worker.heavy")?.inheritsModels,
      true,
    );
    const cleanedCfg = store.settings.get<{ specialistBindings?: Record<string, unknown> }>(
      "configuration",
    );
    assert.equal(cleanedCfg?.specialistBindings, undefined);
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("system_skills tiering, agent-scoped skills index, and anti-leak skills_read work across models", () => {
  assert.equal(resolvePersonaTier("deepseek-flash"), "full");
  assert.equal(resolvePersonaTier("mock-chat"), "full");
  assert.equal(resolvePersonaTier("gemini-4-hydrogen"), "compact");
  assert.equal(resolvePersonaTier("deepseek-v4-pro"), "compact");

  const compact = composeChatInstruction("基础约束", DEFAULT_CHAT_PERSONA, undefined, {
    personaTier: "compact",
    includeSkillsIndex: true,
  });
  assert.ok(compact.includes("按需 Skills 目录"));
  assert.ok(compact.includes("asking-questions"));
  assert.ok(compact.includes("emotion-analysis"));
  assert.ok(compact.includes("emotional-support"));
  assert.ok(compact.includes("guessing-game"));
  assert.ok(compact.includes("tech-comparison-decision"));
  assert.ok(compact.includes("deep-explanation-teaching"));
  assert.ok(compact.includes("incident-postmortem-rca"));
  assert.ok(compact.includes("group-discussion-summary"));
  // Level 1 progressive disclosure must not dump reference filenames or subagent-only skills into chat.main.
  assert.ok(!compact.includes("[references:"));
  assert.ok(compact.includes("github-workspace-research"));
  assert.ok(!compact.includes("sandbox-coding-pr"));
  assert.ok(!compact.includes("web-deep-search"));
  assert.ok(!compact.includes("[参考语感片段"));

  // System skills (boundaries & narration/style & reply structure) are injected automatically and single canonical ATRI+Mama persona stays in system prompt.
  assert.ok(compact.includes("[系统边界与防泄露底线]"));
  assert.ok(compact.includes("[人称、动作描写、克制 @ 与互动基线规范]"));
  assert.ok(compact.includes("[结论先行、简洁回答与按端排版]"));
  assert.ok(compact.includes("ATRI · 核心人格"));
  assert.ok(compact.includes("妈妈系 · 受邀时的温柔"));

  // Custom persona style must NOT be overwritten by default ATRI persona on compact models, while still inheriting system boundaries.
  const customCompact = composeChatInstruction(
    "基础约束",
    { ...DEFAULT_CHAT_PERSONA, name: "小雪", pronoun: "我", style: "冷静简短的技术伙伴，不卖萌。" },
    undefined,
    { personaTier: "compact", includeSkillsIndex: true },
  );
  assert.ok(customCompact.includes("冷静简短的技术伙伴"));
  assert.ok(customCompact.includes("[系统边界与防泄露底线]"));
  assert.doesNotMatch(customCompact, /亚托莉|ATRI|妈妈系|喵～/);

  const full = composeChatInstruction("基础约束", DEFAULT_CHAT_PERSONA, undefined, {
    personaTier: "full",
    includeSkillsIndex: true,
  });
  assert.ok(full.includes("[参考语感片段"));
  assert.ok(full.length > compact.length);

  // Subagent-scoped system boundaries & indexes isolate cleanly from chat.main.
  const researchSystem = formatSystemSkillsForAgent("worker.fast");
  const codingSystem = formatSystemSkillsForAgent("worker.heavy");
  assert.ok(researchSystem.includes("[子 Agent 安全与防泄露边界]"));
  assert.ok(researchSystem.includes("按证据缺口扩展"));
  assert.match(researchSystem, /浅搜后核实/);
  assert.match(researchSystem, /同轮并发读取/);
  assert.ok(codingSystem.includes("[子 Agent 安全与防泄露边界]"));
  assert.ok(!compact.includes("[关联推理与多跳联网检索规范]"));
  assert.ok(!researchSystem.includes("[系统边界与防泄露底线]"));
  assert.ok(!codingSystem.includes("亚托莉"));

  const researchIndex = formatSkillsIndexForAgent("worker.fast");
  assert.ok(researchIndex.includes("github-workspace-research"));
  assert.ok(researchIndex.includes("web-deep-search"));
  assert.ok(!researchIndex.includes("emotional-support"));

  const codingIndex = formatSkillsIndexForAgent("worker.heavy");
  assert.ok(codingIndex.includes("sandbox-coding-pr"));
  assert.ok(codingIndex.includes("code-review-audit"));
  assert.ok(codingIndex.includes("incident-postmortem-rca"));
  assert.ok(!codingIndex.includes("guessing-game"));
  assert.ok(!codingIndex.includes("group-discussion-summary"));

  // Anti-leak: system skills (both policy and persona) and out-of-scope skills cannot be read via skills_read.
  const blocked = readSkills(
    [
      "system_boundaries",
      "system_narration_and_style",
      "system_persona_core",
      "system_persona_mama",
      "system_subagent_boundaries",
      "sandbox-coding-pr",
      "missing-skill",
    ],
    {
      agentId: "chat.main",
    },
  );
  assert.equal(blocked.skills.length, 0);
  assert.deepEqual(blocked.missing, [
    "system_boundaries",
    "system_narration_and_style",
    "system_persona_core",
    "system_persona_mama",
    "system_subagent_boundaries",
    "sandbox-coding-pr",
    "missing-skill",
  ]);

  // Main agent loads integrated + newly created skills and references (with or without .md).
  const loaded = readSkills(
    [
      "asking-questions",
      "asking-questions/clarify-requirements",
      "emotion-analysis",
      "emotion-analysis/unpack.md",
      "guessing-game/verify.md",
      "tech-comparison-decision/tradeoff-matrix.md",
      "deep-explanation-teaching/visual-and-code-walkthrough",
      "incident-postmortem-rca/rca-checklists.md",
      "group-discussion-summary",
      "guessing-game/../secret.md",
    ],
    { agentId: "chat.main" },
  );
  assert.deepEqual(
    loaded.skills.map((s) => s.name),
    ["asking-questions", "emotion-analysis", "group-discussion-summary"],
  );
  assert.deepEqual(
    loaded.references.map((r) => `${r.skill}/${r.reference}`),
    [
      "asking-questions/clarify-requirements.md",
      "emotion-analysis/unpack.md",
      "guessing-game/verify.md",
      "tech-comparison-decision/tradeoff-matrix.md",
      "deep-explanation-teaching/visual-and-code-walkthrough.md",
      "incident-postmortem-rca/rca-checklists.md",
    ],
  );
  assert.deepEqual(loaded.missing, ["guessing-game/../secret.md"]);

  // Fast worker reads its scoped references cleanly.
  const refLoaded = readSkills(
    [
      "github-workspace-research",
      "github-workspace-research/git-history-and-diff.md",
      "github-workspace-research/../secret.md",
    ],
    { agentId: "worker.fast" },
  );
  assert.deepEqual(
    refLoaded.skills.map((s) => s.name),
    ["github-workspace-research"],
  );
  assert.ok(refLoaded.skills[0]?.references?.includes("git-history-and-diff.md"));
  assert.equal(refLoaded.references.length, 1);
  assert.ok(refLoaded.references[0]?.content.includes("recent_commits"));
  assert.deepEqual(refLoaded.missing, ["github-workspace-research/../secret.md"]);
});

test("POST /api/v1/configuration/reset-defaults resets persona, subagents, agent MCP and builtin MCP defaults while preserving providers and secrets", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-platform-reset-defaults-"));
  const dbPath = path.join(dir, "platform.sqlite");
  const keyPath = path.join(dir, "master.key");
  const application = await createApplication({
    host: "127.0.0.1",
    port: 0,
    apiToken: "test-reset-token",
    databasePath: dbPath,
    keyPath,
    connectorUrl: "ws://127.0.0.1:1/ws",
    connectorToken: "",
    extensionsMcpCatalog: path.resolve("../agent-platform-extensions/mcp/catalog.json"),
  });
  const headers = { authorization: "Bearer test-reset-token" };
  const inject = (method: "GET" | "POST" | "PUT" | "PATCH", url: string, payload?: object) =>
    application.app.inject({
      method,
      url: `/api/v1${url}`,
      headers,
      ...(payload !== undefined ? { payload } : {}),
    });

  try {
    // Seed legacy agent-mcp keys + custom subagent + custom persona + builtin MCP settings (with secret).
    application.store.settings.set("agent-mcp:research.dig", {
      revision: 3,
      toolIds: ["web_fetch"],
    });
    const initialAgents = (await inject("GET", "/agents")).json() as {
      id: string;
      inheritsModels?: boolean;
      binding: {
        revision: number;
        models: string[];
        temperature: number | null;
        reasoningEffort: "none" | "low" | "medium" | "high" | null;
        guardEnabled?: boolean;
        persona?: typeof DEFAULT_CHAT_PERSONA;
        responseSegment?: typeof DEFAULT_RESPONSE_SEGMENT;
        budget: {
          wallMs: number;
          maxOutputTokens?: number;
          maxOutputCharacters?: number;
          maxContextTokens?: number;
        };
      };
    }[];
    const main = initialAgents.find((a) => a.id === "chat.main")!;
    const research = initialAgents.find((a) => a.id === "worker.fast")!;
    const guard = initialAgents.find((a) => a.id === "system.guard")!;

    assert.equal(
      (
        await inject("PUT", "/agents/chat.main/model-binding", {
          ...main.binding,
          temperature: 0.9,
          persona: { ...DEFAULT_CHAT_PERSONA, name: "临时测试角色", style: "自定义风格" },
          budget: { ...main.binding.budget, wallMs: 99_000 },
        })
      ).statusCode,
      200,
    );
    assert.equal(
      (
        await inject("PUT", "/agents/worker.fast/model-binding", {
          ...research.binding,
          temperature: 0.2,
          budget: { ...research.binding.budget, wallMs: 45_000 },
        })
      ).statusCode,
      200,
    );
    assert.equal(
      (
        await inject("PUT", "/agents/system.guard/model-binding", {
          ...guard.binding,
          guardEnabled: true,
        })
      ).statusCode,
      200,
    );

    // Enable GitHub + Sandbox built-in MCPs with custom toolsets / proxy / secret.
    const builtins = (await inject("GET", "/mcp/builtins")).json() as {
      id: string;
      revision: number;
    }[];
    const gh = builtins.find((b) => b.id === "github")!;
    const sb = builtins.find((b) => b.id === "sandbox")!;
    assert.equal(
      (
        await inject("PATCH", "/mcp/builtins/github", {
          revision: gh.revision,
          enabled: true,
          toolsets: ["repos"],
          secrets: { "github.token": "ghp_preserve_me_12345" },
        })
      ).statusCode,
      200,
    );
    assert.equal(
      (
        await inject("PATCH", "/mcp/builtins/sandbox", {
          revision: sb.revision,
          enabled: true,
          values: { proxyUrl: "http://127.0.0.1:9999", timeoutSeconds: 88 },
        })
      ).statusCode,
      200,
    );

    // Before reset, research.agent defaults automatically track enabled github repos tools,
    // and coding.specialist automatically tracks enabled sandbox tools.
    const researchMcp = (await inject("GET", "/agents/worker.fast/mcp")).json() as {
      revision: number;
      usesDefault?: boolean;
      toolIds: string[];
    };
    assert.equal(researchMcp.usesDefault, true);
    assert.ok(researchMcp.toolIds.includes("github_repo_info"));
    assert.ok(!researchMcp.toolIds.includes("github_list_issues"));

    // Manually customize worker.fast MCP to empty list.
    assert.equal(
      (
        await inject("PUT", "/agents/worker.fast/mcp", {
          revision: researchMcp.revision,
          toolIds: [],
        })
      ).statusCode,
      200,
    );
    const customizedMcp = (await inject("GET", "/agents/worker.fast/mcp")).json() as {
      usesDefault?: boolean;
      toolIds: string[];
    };
    assert.equal(customizedMcp.usesDefault, false);
    assert.deepEqual(customizedMcp.toolIds, []);

    // One-click reset all default configurations!
    const resetRes = await inject("POST", "/configuration/reset-defaults", { scope: "all" });
    assert.equal(resetRes.statusCode, 200, resetRes.body);
    const resetBody = resetRes.json() as {
      scope: string;
      agents: typeof initialAgents;
    };
    assert.equal(resetBody.scope, "all");

    const resetMain = resetBody.agents.find((a) => a.id === "chat.main")!;
    assert.deepEqual(resetMain.binding.models, main.binding.models);
    assert.equal(resetMain.binding.temperature, null);
    assert.equal(resetMain.binding.persona?.name, DEFAULT_CHAT_PERSONA.name);
    assert.equal(resetMain.binding.budget.wallMs, main.binding.budget.wallMs);

    const resetResearch = resetBody.agents.find((a) => a.id === "worker.fast")!;
    assert.equal(resetResearch.inheritsModels, true);
    assert.equal(resetResearch.binding.temperature, null);
    assert.equal(resetResearch.binding.budget.wallMs, research.binding.budget.wallMs);

    const resetGuard = resetBody.agents.find((a) => a.id === "system.guard")!;
    assert.equal(resetGuard.inheritsModels, true);
    assert.equal(resetGuard.binding.guardEnabled, false);

    const resetMemory = resetBody.agents.find((a) => a.id === "system.memory")!;
    assert.equal(resetMemory.inheritsModels, true);
    assert.deepEqual(resetMemory.binding.models, main.binding.models);
    assert.equal(resetMemory.binding.reasoningEffort, "none");

    // Builtin MCPs: enabled flags & encrypted token preserved; toolsets & non-secret values reset to defaults.
    const builtinsAfter = (await inject("GET", "/mcp/builtins")).json() as {
      id: string;
      enabled: boolean;
      fields: { key: string; kind: string; hasValue?: boolean; value?: unknown }[];
      toolsets: { id: string; enabled: boolean }[];
    }[];
    const ghAfter = builtinsAfter.find((b) => b.id === "github")!;
    assert.equal(ghAfter.enabled, true);
    assert.equal(
      ghAfter.fields.find((f) => f.key === "github.token")?.hasValue,
      true,
      "GitHub token must be preserved on reset",
    );
    assert.ok(
      ghAfter.toolsets.filter((t) => t.id !== "write").every((t) => t.enabled),
      "All default read GitHub toolsets must be restored to enabled",
    );
    const sbAfter = builtinsAfter.find((b) => b.id === "sandbox")!;
    assert.equal(sbAfter.enabled, true);
    assert.equal(sbAfter.fields.find((f) => f.key === "proxyUrl")?.value, "");
    assert.equal(sbAfter.fields.find((f) => f.key === "timeoutSeconds")?.value, 30);

    // Agent MCPs: restored to live dynamic defaults & legacy keys cleaned.
    assert.equal(application.store.settings.get("agent-mcp:research.dig"), undefined);
    const researchMcpAfter = (await inject("GET", "/agents/worker.fast/mcp")).json() as {
      usesDefault?: boolean;
      toolIds: string[];
    };
    assert.equal(researchMcpAfter.usesDefault, true);
    assert.ok(researchMcpAfter.toolIds.includes("github_list_issues"));
    const codingMcpAfter = (await inject("GET", "/agents/worker.heavy/mcp")).json() as {
      usesDefault?: boolean;
      toolIds: string[];
    };
    assert.equal(codingMcpAfter.usesDefault, true);
    assert.ok(codingMcpAfter.toolIds.includes("sandbox_git_prepare"));
    const mainMcpAfter = (await inject("GET", "/agents/chat.main/mcp")).json() as {
      usesDefault?: boolean;
      toolIds: string[];
    };
    assert.equal(mainMcpAfter.usesDefault, true);
    assert.ok(!mainMcpAfter.toolIds.includes("github_list_issues"));
    assert.ok(!mainMcpAfter.toolIds.includes("sandbox_git_prepare"));
  } finally {
    await application.app.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("messageOutputFormat adapts between Markdown-capable platforms and plain IM connectors", () => {
  const makeMsg = (platform: string, connectorId: string): ArchivedMessage => ({
    id: `m-${platform}`,
    connectorId,
    conversationKey: JSON.stringify([connectorId, platform, "g1"]),
    self: false,
    message: {
      messageId: `ext-${platform}`,
      sentAt: "2026-12-17T02:00:00.000Z",
      conversation: { platform, conversationId: "g1", kind: "group", name: "测试群" },
      sender: { platform, userId: "u1", nickname: "星野" },
      segments: [{ type: "text", text: "帮我整理一下" }],
    },
  });

  assert.equal(messageOutputFormat(makeMsg("mock", "mock-builtin")), "markdown");
  assert.equal(messageOutputFormat(makeMsg("discord", "discord-1")), "markdown");
  assert.equal(messageOutputFormat(makeMsg("feishu", "feishu-1")), "markdown");
  assert.equal(messageOutputFormat(makeMsg("qq-official", "qq-1")), "markdown");
  assert.equal(messageOutputFormat(makeMsg("qq", "qq-1")), "markdown");
  assert.equal(messageOutputFormat(makeMsg("onebot", "onebot-1")), "plain_im");

  const mdContext = JSON.parse(
    assembleContext(makeMsg("mock", "mock-builtin"), [], "member", [], []),
  ) as { outputFormat?: string };
  assert.equal(mdContext.outputFormat, "markdown");

  const qqContext = JSON.parse(
    assembleContext(makeMsg("qq-official", "qq-1"), [], "member", [], []),
  ) as { outputFormat?: string };
  assert.equal(qqContext.outputFormat, "markdown");
  const plainContext = JSON.parse(
    assembleContext(makeMsg("onebot", "onebot-1"), [], "member", [], []),
  ) as { outputFormat?: string };
  assert.equal(plainContext.outputFormat, "plain_im");
  for (const [platform, supportsMarkdown] of [
    ["qq", true],
    ["mock", false],
  ] as const) {
    const event = makeMsg(platform, "connector");
    const current = {
      ...event,
      message: messageSchema.parse({ ...event.message, supportsMarkdown }),
    };
    assert.equal(
      JSON.parse(assembleContext(current, [], "member", [], [])).outputFormat,
      supportsMarkdown ? "markdown" : "plain_im",
    );
  }
});

test("model benchmark instructions load once for the coordinator and fast worker only", () => {
  for (const agentId of ["chat.main", "worker.fast"]) {
    assert.ok(formatSkillsIndexForAgent(agentId).includes("model-benchmark"));
    const result = readSkills(["model-benchmark", "model-benchmark"], { agentId });
    assert.deepEqual(
      result.skills.map((s) => s.name),
      ["model-benchmark"],
    );
    assert.deepEqual(result.missing, []);
  }
  const denied = readSkills(["model-benchmark"], { agentId: "worker.heavy" });
  assert.deepEqual(denied.skills, []);
  assert.deepEqual(denied.missing, ["model-benchmark"]);
});

test("benchmark source guides are discoverable, scoped and independently readable", () => {
  const main = readSkills(["model-benchmark"], { agentId: "worker.fast" }).skills[0]!;
  const refs = [...main.content.matchAll(/model-benchmark\/([a-z-]+\.md)/g)].map((m) => m[1]!);
  assert.deepEqual(new Set(refs), new Set(main.references));
  assert.equal(refs.length, 5);
  for (const ref of refs) {
    const name = "model-benchmark/" + ref;
    const resolved = readSkills([name], { agentId: "worker.fast" });
    assert.deepEqual(resolved.missing, []);
    assert.equal(resolved.skills.length, 0);
    assert.equal(resolved.references.length, 1);
    const urls = [...resolved.references[0]!.content.matchAll(/\]\((https:\/\/[^)]+)\)/g)].map(
      (m) => new URL(m[1]!),
    );
    assert.ok(new Set(urls.map((url) => url.hostname)).size >= 3);
    assert.deepEqual(readSkills([name], { agentId: "worker.heavy" }).missing, [name]);
  }
});

test("natural reply examples stay on demand and scoped to chat.main", () => {
  const name = "natural-reply";
  const guide = readSkills([name], { agentId: "chat.main" }).skills[0]!;
  const prompt = composeChatInstruction("base", DEFAULT_CHAT_PERSONA, undefined, {
    includeSkillsIndex: true,
  });
  assert.ok(prompt.includes(name));
  assert.ok(guide.content.includes("还没试过"));
  assert.ok(!prompt.includes(guide.content));
  for (const agentId of ["worker.heavy", "worker.fast"]) {
    assert.deepEqual(readSkills([name], { agentId }).missing, [name]);
  }
});

test("core persona exposes only its example pages to chat.main", () => {
  const name = "system_persona_core";
  const chat = { agentId: "chat.main" };
  const guide = SYSTEM_SKILLS.find((s) => s.name === name)!;
  const blocked = [name, name + "/SKILL.md", name + "/../SKILL.md"];
  assert.deepEqual(readSkills(blocked, chat).missing, blocked);
  assert.doesNotMatch(formatSkillsIndexForAgent(chat.agentId), /system_persona_core/);
  assert.ok((guide.references?.length ?? 0) >= 10);
  const key = name + "/daily-and-social.md";
  assert.deepEqual(readSkills([key]).missing, [key]);
  const before = composeChatInstruction("base", DEFAULT_CHAT_PERSONA);
  const result = readSkills([key, name + "/references/daily-and-social.md"], chat);
  assert.equal(result.references.length, 1);
  assert.ok(!before.includes(result.references[0]!.content));
  assert.equal(composeChatInstruction("base", DEFAULT_CHAT_PERSONA), before);
  assert.ok(!formatSkillsIndexForAgent(chat.agentId).includes("tone-and-lexicon.md"));
  for (const file of guide.references!) {
    const key = name + "/" + file;

    const result = readSkills([key], chat);
    assert.equal(result.references.length, 1);
    assert.equal(result.skills.length, 0);
    if (file === "persona-config.md") {
      const json = result.references[0]!.content.match(/{[\s\S]*}/)![0];
      assert.equal(JSON.parse(json).style_profile.sweetness, 5);
    }
    for (const agentId of ["worker.fast", "worker.heavy"]) {
      assert.deepEqual(readSkills([name, key], { agentId }).missing, [name, key]);
    }
  }
});

test("only the model-selected persona page is loaded for default chat", () => {
  const agent = { ...chatAgent, persona: DEFAULT_CHAT_PERSONA };
  const pages = SYSTEM_SKILLS.find((s) => s.name === "system_persona_core")!.scenePages!;
  assert.ok(pages.length >= 7);
  for (const item of pages) {
    const [slug] = item.split(":");
    const loaded = turnPersonaPage(agent, slug);
    assert.equal(loaded?.key, "system_persona_core/" + slug + ".md");
    assert.ok(loaded?.content.trim());
  }
  for (const invalid of [undefined, "plain", "妈妈妈妈", "伤心", "../SKILL", "persona-config"]) {
    assert.equal(turnPersonaPage(agent, invalid), undefined);
  }
  assert.equal(
    turnPersonaPage(
      { ...agent, persona: { ...DEFAULT_CHAT_PERSONA, name: "其他角色" } },
      "daily-and-social",
    ),
    undefined,
  );
  assert.equal(
    turnPersonaPage(
      { ...agent, persona: { ...DEFAULT_CHAT_PERSONA, enabled: false } },
      "daily-and-social",
    ),
    undefined,
  );
});

test("SegmentDeliveryDispatcher paces follow-up bubbles by human cadence and coalesces bursts", async () => {
  const { SegmentDeliveryDispatcher, coalesceSegments, computeBubbleCadenceDelayMs } =
    await import("../packages/core/src/delivery/segment-dispatcher.js");
  const { DeliveryQueue } = await import("../packages/core/src/delivery/queue.js");

  // Fast 180 tok/s generation (elapsed=100ms): waits remaining cadence; slow generation: 0ms extra lag.
  const fastWait = computeBubbleCadenceDelayMs("一个一个字母喊，是怕我没听见嘛 OvO", 100);
  assert.ok(fastWait >= 350 && fastWait <= 1650, `expected natural pause, got ${fastWait}ms`);
  assert.equal(computeBubbleCadenceDelayMs("短句", 2000), 0);
  assert.equal(computeBubbleCadenceDelayMs("短句", 0, { enabled: false }), 0);

  // Coalesce bursts above maxBurstBubbles=4 into the final bubble.
  assert.deepEqual(coalesceSegments(["一", "二", "三", "四", "五", "NO_REPLY"], 4), [
    "一",
    "二",
    "三",
    "四\n\n五",
  ]);

  const store = new PlatformStore(":memory:");
  const sent: { text: string; at: number }[] = [];
  const delivery = new DeliveryQueue(store, {
    ready: () => true,
    async send(_connectorId, action) {
      const text = action.payload.segments
        .filter((s) => s.type === "text")
        .map((s) => s.text)
        .join("");
      sent.push({ text, at: performance.now() });
      return { messageId: `m-${sent.length}` };
    },
  });

  try {
    const msg = store.archive.ingest("mock", {
      v: 1,
      kind: "event",
      seq: 1,
      ts: new Date().toISOString(),
      payload: {
        type: "message.created",
        self: false,
        message: {
          messageId: "m-in-1",
          sentAt: new Date().toISOString(),
          conversation: { platform: "qq", kind: "private", conversationId: "u1" },
          sender: { platform: "qq", userId: "u1", nickname: "小夏" },
          segments: [{ type: "text", text: "A! T! R! I!" }],
        },
      },
    })!;
    const run = store.runs.create(msg);
    const dispatcher = new SegmentDeliveryDispatcher({
      store,
      delivery,
      connectorId: "mock",
      cadence: { baseMs: 60, msPerChar: 2, minDelayMs: 60, maxDelayMs: 120, maxBurstBubbles: 3 },
      createDelivery: (chunk, index) => ({
        id: `d-${index}`,
        connectorId: "mock",
        runId: run.id,
        state: "pending",
        action: {
          v: 1,
          kind: "action",
          id: `d-${index}`,
          ts: new Date().toISOString(),
          payload: {
            type: "message.send",
            conversation: msg.message.conversation,
            segments: [{ type: "text", text: chunk }],
          },
        },
      }),
    });
    const startedAt = performance.now();
    dispatcher.enqueueBatch([
      "我在呀~",
      "一个一个字母喊是怕我没听见嘛",
      "第三条",
      "第四条并入第三",
    ]);
    const count = await dispatcher.flushAll();
    assert.equal(count, 3);
    assert.equal(sent.length, 3);
    assert.equal(sent[0]!.text, "我在呀~");
    assert.equal(sent[2]!.text, "第三条\n\n第四条并入第三");
    assert.ok(sent[0]!.at - startedAt < 50, "first bubble must dispatch immediately");
    assert.ok(sent[1]!.at - sent[0]!.at >= 50, "second bubble must respect cadence delay");
  } finally {
    store.close();
  }
});
