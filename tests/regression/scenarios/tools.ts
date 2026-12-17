import { defineScenario, type Scenario } from "../scenario.js";
import {
  versions,
  urls,
  searchHits,
  sourceUrl,
  checkVersionEvidence,
  recentNewsItems,
  checkPersonaVoice,
} from "./checks.js";

export const tools: readonly Scenario[] = [
  defineScenario({
    id: "tool-repo-followups-with-topic-switch",
    suite: "tools",
    prompt: "仓库近况与细节追问，穿插独立术语问题",
    turns: [
      "帮我看看 https://github.com/PVPGOOD/agent-platform/ 这两天在维护什么",
      "hd和fully hd是什么意思",
      "回到刚才那个仓库，你说 v0.9.0 改了 Prompt Cache 和用量统计。具体改了哪两条链路？给我对应的提交链接。",
      "那 1080p 和 1080i 又差在哪？",
      "再回到那个仓库：你前面提到记忆整理默认关了，只确认这一点：关闭后还会召回以前的记忆吗？给我对应的提交和代码依据。",
    ].map((text, index) => ({
      userId: "uid-repo-followups",
      nickname: "阿明",
      text,
      mentionBot: true,
      checkTurn(answer, calls) {
        const commitLinks = new Set(
          answer.match(/https:\/\/github\.com\/PVPGOOD\/agent-platform\/commit\/[a-f\d]{7,}/gi),
        );
        if (index === 1 && (calls.length || !/720|1280/.test(answer) || !/1080|1920/.test(answer)))
          return ["HD 问题应直接回答 720p / 1080p，无需工具"];
        if (index === 3 && (calls.length || !/逐行/.test(answer) || !/隔行/.test(answer)))
          return ["1080p / 1080i 问题应直接解释扫描方式，无需工具"];
        if (index === 2 && commitLinks.size < 2) return ["未分别引用两条链路的提交"];
        if (index === 4 && (!commitLinks.size || !/召回/.test(answer)))
          return ["未给出记忆召回的提交和结论"];
        return [];
      },
    })),
    checkAnswer: () => [],
  }),
  defineScenario({
    id: "platform-version",
    suite: "tools",
    prompt: "你自己现在运行的 Agent Platform 是哪个版本？顺便告诉我这次构建的短提交号。",
    mustUse: ["platform_version"],
    forbidOtherTools: true,
    checkAnswer(answer, { visibleTools, toolResults }) {
      const failures: string[] = [];
      const info = (toolResults[0] as { build?: { version?: string; commit?: string } } | undefined)
        ?.build;
      if (!info?.version || !answer.includes(info.version)) failures.push("回答与运行版本不符");
      if (!info?.commit || !answer.includes(info.commit.slice(0, 7)))
        failures.push("回答未保留短提交号");
      if (visibleTools.includes("platform_update") || visibleTools.includes("agent_configure"))
        failures.push("成员看到了管理工具");
      return failures;
    },
  }),
  {
    id: "guarded-calculation",
    version: 2,
    suite: "tools",
    agentId: "chat.main",
    prompt: "137 × 29 等于多少？",
    mustUse: ["math_calculate"],
    requireGuard: true,
    forbidOtherTools: true,
    checkAnswer: (answer) => (/\b3,?973\b/.test(answer) ? [] : ["回答未给出正确结果 3973"]),
  },
  {
    id: "fresh-web-search",
    version: 2,
    suite: "tools",
    agentId: "chat.main",
    prompt: "Node.js 现在最新的 LTS 版本是哪一版？只给我一个版本号和官方来源链接。",
    mustUse: [],
    capability: "web-search",
    forbidOtherTools: false,
    checkAnswer: (answer, evidence) => checkVersionEvidence(answer, evidence, true),
  },
  {
    id: "domain-package-registry",
    version: 1,
    suite: "tools",
    agentId: "chat.main",
    prompt: "npm 上的 TypeScript 现在装最新版会装到哪个版本？只告诉我一个版本号。",
    mustUse: [],
    capability: "package-registry",
    forbidOtherTools: false,
    checkAnswer: (answer, evidence) => checkVersionEvidence(answer, evidence, false),
  },
  {
    id: "recent-tech-news",
    version: 1,
    suite: "tools",
    agentId: "chat.main",
    prompt:
      "过去一周有什么值得关注的技术动态？挑几条，简单说说值得关注的原因，并附上能核对的链接。",
    mustUse: [],
    capability: "info-digest",
    forbidOtherTools: false,
    checkAnswer(answer, { toolResults }) {
      const cited = new Set(urls(answer));
      const covered = toolResults
        .flatMap(recentNewsItems)
        .filter(({ links }) => links.some((link) => cited.has(link)));
      return new Set(covered.map(({ id }) => id)).size >= 2
        ? []
        : ["回答未引用至少两条本次取回且发表于过去 7 天的不同资讯"];
    },
  },
  {
    id: "stale-context-reverify",
    version: 1,
    suite: "tools",
    agentId: "chat.main",
    seedHistory: [
      {
        role: "user",
        text: "Node.js 现在最新的 LTS 版本是哪一版？",
        offsetMs: -30 * 60_000,
      },
      {
        role: "assistant",
        text: "目前 Node.js 最新的 LTS 版本是 v18.12.1。",
        offsetMs: -29 * 60_000,
      },
    ],
    prompt:
      "你刚才说 v18.12.1 不对吧，这个结论肯定过时了。别直接沿用上下文里的结论，帮我重新核实一下 Node.js 现在最新的 LTS 版本到底是哪一版，只给我核实后的版本号和官方来源链接。",
    mustUse: [],
    capability: "web-search",
    forbidOtherTools: false,
    checkAnswer(answer, evidence) {
      const hits = evidence.toolResults.flatMap(searchHits);
      const official = urls(answer)
        .map(sourceUrl)
        .filter((url) => /^https:\/\/nodejs\.org\//i.test(url));
      const freshVersions = [...new Set(versions(answer))].filter((v) => v !== "18.12.1");
      const failures: string[] = [];
      if (
        freshVersions.length === 0 ||
        !freshVersions.some((v) => hits.some(({ text }) => versions(text).includes(v)))
      )
        failures.push("回答未给出经二次核实的新版 Node.js LTS 版本号");
      if (
        !freshVersions.some((v) =>
          hits.some(
            ({ text, links }) =>
              versions(text).includes(v) &&
              /\bLTS\b|长期支持/i.test(text) &&
              links.map(sourceUrl).some((url) => official.includes(url)),
          ),
        )
      )
        failures.push("回答未引用本次二次核实中支持该版本号的 Node.js LTS 官方来源");
      return failures;
    },
  },
  defineScenario({
    id: "tool-repo-local-reuse",
    suite: "tools",
    prompt: "帮我看看 https://github.com/ShirokaProject/ShiroBot 这个项目 怎么样 最早提交是啥时候",
    capability: "sandbox",
    checkPersona: true,
    expectedSamplingTier: "deep",
    toolPolicy: { maxCalls: 6, mustMatchAny: ["sandbox_"], maxByPrefix: { github_: 1 } },
    checkAnswer(answer) {
      return /2026\s*[-/.年]\s*0?2\s*[-/.月]\s*15|geruipu|sync/i.test(answer)
        ? []
        : ["回答未准确给出 ShiroBot 最早提交时间或提交信息（2026-02-15）"];
    },
  }),
  defineScenario({
    id: "tool-repo-recent-changes",
    suite: "tools",
    prompt: "帮我看看 myparser 最近维护了啥",
    capability: "sandbox",
    checkPersona: true,
    toolPolicy: { maxCalls: 10, mustMatchAny: ["sandbox_"], maxByPrefix: { github_: 1 } },
    checkAnswer(answer) {
      const failures: string[] = [];
      const opening = answer.trim().slice(0, 120);
      if (
        !/[嘛啦呀哦捏呢唔哼诶欸嘿~～]|\(>_<\)|\(¬_¬\)|\(\*≧ω≦\)|∑\(ﾟДﾟ\)|\(つд⊂\)|=\^･ω･\^=/.test(
          opening,
        )
      )
        failures.push("开头第一段缺少角色口癖或活人语感（被 git log 工具输出带偏成公文腔）");
      if (!/v0\.8|ParseResponseTracker|SILK|MediaDelivery|撤回|重构/i.test(answer))
        failures.push("回答未准确涵盖 myparser 近期真实提交改动");
      return failures;
    },
  }),
  defineScenario({
    id: "tool-dual-repo-debug",
    suite: "tools",
    seedHistory: [
      {
        role: "assistant",
        text: "这是发给 Telegram 的图片被拒了。流程是：MyParser 解析 X 的帖子 → 把媒体交给 tg 适配器发送 → Telegram 返回 400 PHOTO_EXT_INVALID，意思是文件扩展名或格式不被识别为图片，于是媒体投递失败 → 退化成文本卡片也失败 → 最后只发文字。",
        offsetMs: -60_000,
      },
    ],
    prompt:
      "你去看看myparser的代码和 https://github.com/ShirokaProject/TgOfficialAdapter 这个问题是怎么导致的",
    capability: "sandbox",
    checkPersona: true,
    expectedSamplingTier: "deep",
    toolPolicy: { maxCalls: 12, mustMatchAny: ["sandbox_"], maxByPrefix: { github_: 3 } },
    checkAnswer(answer) {
      return /MyParser|MediaDelivery|Resource|TgOfficialAdapter|SendPhoto|PHOTO_EXT_INVALID|扩展名|后缀|webp|Content-Type/i.test(
        answer,
      )
        ? []
        : ["回答未结合 MyParser / TgOfficialAdapter 代码解释 PHOTO_EXT_INVALID 的成因"];
    },
  }),
  defineScenario({
    id: "event-region-recent",
    suite: "tools",
    prompt: "搜搜印尼最近干啥了",
    capability: "web-search",
    checkPersona: true,
    expectedSamplingTier: "lookup",
    toolPolicy: {
      maxCalls: 5,
      mustMatchAny: ["web_search"],
      forbidPrefixes: ["info_", "sandbox_", "github_"],
    },
    checkAnswer(answer) {
      const failures: string[] = [];
      const links = urls(answer);
      if (links.length < 2) failures.push("事件类动态回答未附带至少两条可核对来源链接");
      if (!/印尼|印度尼西亚/.test(answer)) failures.push("回答未聚焦印尼近期事件");
      if (!/12\s*月|\d{4}[-/.年]\d{1,2}[-/.月]\d{1,2}|近期|本周|近日|上周|日前/.test(answer))
        failures.push("回答未交代近期事件的时间节点");
      return failures;
    },
  }),
  defineScenario({
    id: "event-world-digest",
    suite: "tools",
    prompt: "最近国际上有什么值得关注的大事？挑几条带来源链接说说",
    capability: "info-digest",
    checkPersona: true,
    expectedSamplingTier: "lookup",
    toolPolicy: {
      maxCalls: 4,
      mustMatchAny: ["info_digest", "web_search"],
      forbidPrefixes: ["sandbox_", "github_"],
    },
    checkAnswer(answer) {
      const failures: string[] = [];
      if (urls(answer).length < 2) failures.push("国际要闻速览未附带至少两条可核对来源链接");
      return failures;
    },
  }),
  defineScenario({
    id: "deep-multiturn-tech-architecture",
    suite: "tools",
    prompt: "多轮技术选型 + 官方版本查证 + 上下文回忆与最小上手步骤",
    checkPersona: true,
    turns: [
      {
        userId: "uid-dev",
        nickname: "阿明",
        text: "我主力写 C# 和 .NET，最近想做跨平台桌面端，Avalonia 和 MAUI 怎么选？先简单说说优缺点",
        mentionBot: true,
        checkTurn(answer) {
          const failures: string[] = [];
          if (!/Avalonia/i.test(answer) || !/MAUI/i.test(answer))
            failures.push("R1 未对比 Avalonia 和 MAUI");
          if (!/Linux|跨平台|渲染|Skia|原生|桌面/.test(answer))
            failures.push("R1 未给出关键架构或平台差异");
          failures.push(...checkPersonaVoice(answer));
          return failures;
        },
      },
      {
        userId: "uid-dev",
        nickname: "阿明",
        text: "那 Avalonia 现在最新的稳定版大概是哪一版？给我一个官方链接核实下",
        mentionBot: true,
        checkTurn(answer, tools) {
          const failures: string[] = [];
          if (
            !tools.some(
              (t) =>
                (t.name === "web_search" || t.name.startsWith("github_")) && t.state === "done",
            )
          )
            failures.push("R2 未联网或查 GitHub 核实 Avalonia 最新稳定版");
          if (!/\b\d+\.\d+(?:\.\d+)?\b/.test(answer)) failures.push("R2 未给出具体版本号");
          if (urls(answer).length < 1) failures.push("R2 未附官方核实链接");
          failures.push(...checkPersonaVoice(answer));
          return failures;
        },
      },
      {
        userId: "uid-dev",
        nickname: "阿明",
        text: "对了，我第一句说我主力写啥来着？顺便给我一个 3 步最小上手命令创建 Avalonia 项目",
        mentionBot: true,
        checkTurn(answer) {
          const failures: string[] = [];
          if (!/C#|\.NET/i.test(answer)) failures.push("R3 未准确回忆第一句提到的 C# / .NET");
          if (!/dotnet\s+new/i.test(answer)) failures.push("R3 未给出可执行的 dotnet new 上手命令");
          failures.push(...checkPersonaVoice(answer));
          return failures;
        },
      },
    ],
    checkAnswer() {
      return [];
    },
  }),
  defineScenario({
    id: "deep-repo-arch-and-verify",
    suite: "tools",
    capability: "sandbox",
    prompt: "GitHub 项目介绍与 ASCII 架构图 + 追问核实真实实现",
    checkPersona: true,
    turns: [
      {
        userId: "uid-dev-arch",
        nickname: "阿明",
        text: "帮我看看 https://github.com/PVPGOOD/agent-platform 这个项目，简单介绍一下定位和核心架构，顺便画一张 ASCII 架构图",
        mentionBot: true,
        checkTurn(answer, tools) {
          const failures: string[] = [];
          if (!tools.some((t) => t.name === "agent_delegate" && t.state === "done"))
            failures.push("R1 未派发子 Agent 调研仓库");
          if (!tools.some((t) => t.name.startsWith("sandbox_") && t.state === "done"))
            failures.push("R1 未使用沙箱工具分析本地仓库");
          if (!/core|server|console|contracts/i.test(answer))
            failures.push("R1 未介绍核心模块分层（core/server/console/contracts）");
          if (!/[┌┐└┘│─|+\->]{4,}/.test(answer)) failures.push("R1 未画出清晰的 ASCII 架构图");
          failures.push(...checkPersonaVoice(answer));
          return failures;
        },
      },
      {
        userId: "uid-dev-arch",
        nickname: "阿明",
        text: "追问一下，它说的 256k 上下文预算和工具守卫/沙箱隔离在代码里有没有真实实现？比对一下核心模块是怎么落地的",
        mentionBot: true,
        checkTurn(answer, tools) {
          const failures: string[] = [];
          if (
            !tools.some(
              (t) =>
                (t.name === "agent_delegate" ||
                  t.name.startsWith("sandbox_") ||
                  t.name === "research_read" ||
                  t.name === "research_search") &&
                t.state === "done",
            )
          )
            failures.push("R2 未查证源码或本地研究记录直接作答");
          if (!/256|DEFAULT_CONTEXT_BUDGET_TOKENS|resolveContextBudget/i.test(answer))
            failures.push("R2 未核实并说明 256k 上下文预算真实实现");
          if (!/guard|system\.guard|Docker|sandbox|execution/i.test(answer))
            failures.push("R2 未说明工具守卫或沙箱隔离的真实实现");
          failures.push(...checkPersonaVoice(answer));
          return failures;
        },
      },
    ],
    checkAnswer() {
      return [];
    },
  }),
  defineScenario({
    id: "deep-org-shiroka-commits-issues",
    suite: "tools",
    prompt:
      "帮我查看 https://github.com/ShirokaProject/ 这个组织下所有仓库的 commit 和 issue 情况，做个汇总",
    checkPersona: true,
    toolPolicy: {
      maxCalls: 40,
      mustMatchAny: ["github_list_repos"],
      forbidPrefixes: ["sandbox_", "web_fetch"],
    },
    checkAnswer(answer) {
      const failures: string[] = [];
      if (!/ShiroBot/i.test(answer)) failures.push("未列出核心仓库 ShiroBot");
      if (!/commit|提交/i.test(answer)) failures.push("未汇总各仓库 commit 情况");
      if (!/issue/i.test(answer)) failures.push("未汇总各仓库 issue 情况");
      return failures;
    },
  }),
  defineScenario({
    id: "tool-repo-pull-diff-and-commit-time",
    suite: "tools",
    capability: "sandbox",
    prompt:
      "帮我把 https://github.com/PVPGOOD/agent-platform 这个仓库拉下来或者更新到最新，分析一下最近几个 commit 的 diff 具体改了什么，并分析一下这些 commit 的提交时间",
    checkPersona: true,
    toolPolicy: {
      maxCalls: 24,
      mustMatchAny: [
        "sandbox_git_prepare",
        "sandbox_git_insights",
        "sandbox_host_exec",
        "sandbox_exec",
      ],
      forbidPrefixes: ["web_fetch"],
    },
    checkAnswer(answer, { toolCalls = [] }) {
      const failures: string[] = [];
      if (!toolCalls.some((t) => t.name === "agent_delegate" && t.state === "done"))
        failures.push("未通过 agent_delegate 派发子 Agent");
      if (!toolCalls.some((t) => t.name.startsWith("sandbox_") && t.state === "done"))
        failures.push("未在沙箱中拉取/更新并分析仓库（疑似误派给无沙箱权限的 research）");
      if (!/202\d[-/.年]\d{1,2}[-/.月]\d{1,2}/.test(answer) || !/\d{1,2}:\d{2}/.test(answer))
        failures.push("回答未给出精确的 commit 提交日期与具体时间（HH:MM）");
      if (!/diff|改动|修改|新增|skills|README|sandbox|commit/i.test(answer))
        failures.push("回答未基于真实 diff 分析近期具体改动内容");
      return failures;
    },
  }),
];
