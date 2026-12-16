import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  DEFAULT_CHAT_PERSONA,
  DEFAULT_RESPONSE_SEGMENT,
  chatAgent,
  composeChatInstruction,
  finalizeSegments,
  formatSkillsIndexForAgent,
  parseStreamingSegments,
  readSkills,
  resolvePersonaTier,
} from "@agent-platform/domains";
import { PlatformStore } from "@agent-platform/store";
import { ConfigurationService } from "../backends/server/src/configuration.js";
import { CredentialVault } from "../backends/server/src/credentials.js";

test("composeChatInstruction keeps hard constraints first and appends persona + examples", () => {
  const base = chatAgent.instruction;
  const disabled = composeChatInstruction(base, { ...DEFAULT_CHAT_PERSONA, enabled: false });
  assert.equal(disabled, base);

  const enabled = composeChatInstruction(base, DEFAULT_CHAT_PERSONA, {
    ...DEFAULT_RESPONSE_SEGMENT,
    enabled: true,
  });
  assert.ok(enabled.startsWith(base));
  assert.ok(enabled.includes("[永久角色契约"));
  assert.ok(enabled.includes("ATRI"));
  assert.ok(enabled.includes("ATRI · 可爱灵动、动作白描与心里话"));
  assert.ok(enabled.includes("妈妈系 · 浓得化不开的母性底色与日常轻撩"));
  assert.ok(enabled.includes("统一用第一人称「我」"));
  assert.ok(enabled.includes("[参考语感片段"));
  assert.ok(enabled.includes("[流式完整片段契约]"));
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

    const researcher = config.agents().find((item) => item.id === "research.agent");
    assert.ok(researcher);
    assert.throws(
      () =>
        config.bind("research.agent", {
          ...researcher.binding,
          persona: DEFAULT_CHAT_PERSONA,
        }),
      /仅对话主 Agent 支持人设与流式片段配置/,
    );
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
  assert.ok(!compact.includes("github-workspace-research"));
  assert.ok(!compact.includes("sandbox-coding-pr"));
  assert.ok(!compact.includes("web-deep-search"));
  assert.ok(!compact.includes("[参考语感片段"));

  // Custom persona style must NOT be overwritten by default ATRI system_persona_core on compact models.
  const customCompact = composeChatInstruction(
    "基础约束",
    { ...DEFAULT_CHAT_PERSONA, name: "小雪", style: "冷静简短的技术伙伴，不卖萌。" },
    undefined,
    { personaTier: "compact", includeSkillsIndex: true },
  );
  assert.ok(customCompact.includes("冷静简短的技术伙伴"));
  assert.ok(!customCompact.includes("亚托莉"));

  const full = composeChatInstruction("基础约束", DEFAULT_CHAT_PERSONA, undefined, {
    personaTier: "full",
    includeSkillsIndex: true,
  });
  assert.ok(full.includes("[参考语感片段"));
  assert.ok(full.length > compact.length);

  // Subagent-scoped indexes expose only their own skills.
  const researchIndex = formatSkillsIndexForAgent("research.agent");
  assert.ok(researchIndex.includes("github-workspace-research"));
  assert.ok(researchIndex.includes("web-deep-search"));
  assert.ok(!researchIndex.includes("emotional-support"));

  const codingIndex = formatSkillsIndexForAgent("coding.specialist");
  assert.ok(codingIndex.includes("sandbox-coding-pr"));
  assert.ok(codingIndex.includes("code-review-audit"));
  assert.ok(codingIndex.includes("incident-postmortem-rca"));
  assert.ok(!codingIndex.includes("guessing-game"));
  assert.ok(!codingIndex.includes("group-discussion-summary"));

  // Anti-leak: system skills and out-of-scope skills cannot be read via skills_read.
  const blocked = readSkills(
    ["system_persona_core", "system_persona_mama", "sandbox-coding-pr", "missing-skill"],
    {
      agentId: "chat.main",
    },
  );
  assert.equal(blocked.skills.length, 0);
  assert.deepEqual(blocked.missing, [
    "system_persona_core",
    "system_persona_mama",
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

  // Research agent reads its scoped references cleanly.
  const refLoaded = readSkills(
    [
      "github-workspace-research",
      "github-workspace-research/git-history-and-diff.md",
      "github-workspace-research/../secret.md",
    ],
    { agentId: "research.agent" },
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
