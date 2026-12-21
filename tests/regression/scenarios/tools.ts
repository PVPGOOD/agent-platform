import { createHash } from "node:crypto";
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

const avaloniaDocsSearch = `mcp_${createHash("sha256")
  .update(JSON.stringify(["avalonia", "search_avalonia_docs"]))
  .digest("hex")
  .slice(0, 32)}`;

export const tools: readonly Scenario[] = [
  defineScenario({
    id: "research-concept-to-plugin",
    suite: "tools",
    capability: "web-search",
    mustUse: ["web_fetch"],
    additionalEvidenceTools: ["github_get_file_contents"],
    prompt:
      "搜一下 clovernt 是啥，想给它写 JS 插件。官方文档怎么说？再核对一下官方示例模板 package.json 里构建脚本实际执行的命令，附上两边的链接。",
    checkAnswer(answer, evidence) {
      const errors: string[] = [];
      const pages = evidence.researchPages ?? [];
      const cited = new Set(urls(answer).map(sourceUrl));
      if (
        !pages.some(
          ({ url }) =>
            /^https:\/\/clovernt\.github\.io\/docs\/(core|js-api)(\/|$)/.test(url) &&
            cited.has(sourceUrl(url)),
        )
      )
        errors.push("未读取并引用 CloverCore 官方文档");
      const commands = evidence.toolResults.flatMap((file) => {
        if (
          !file ||
          typeof file !== "object" ||
          !("content" in file) ||
          typeof file.content !== "string"
        )
          return [];
        const raw =
          "url" in file &&
          /^https:\/\/raw\.githubusercontent\.com\/CloverNT\/JsPluginTemplate\/[^/]+\/package\.json$/i.test(
            String(file.url),
          );
        const api =
          "repo" in file &&
          /^CloverNT\/JsPluginTemplate$/i.test(String(file.repo)) &&
          "path" in file &&
          file.path === "package.json";
        if (!raw && !api) return [];
        return [...file.content.matchAll(/"build"\s*:\s*"([^"\n]+)"/g)].map((m) => m[1]!);
      });
      if (
        !commands.some((command) => answer.includes(command)) ||
        !/(?:github\.com|raw\.githubusercontent\.com)\/CloverNT\/JsPluginTemplate/i.test(answer)
      )
        errors.push("未从模板核实 build 命令并引用仓库");
      return errors;
    },
  }),
  defineScenario({
    id: "research-choose-direction",
    suite: "tools",
    prompt: "宽泛话题询问方向，原用户直接回复序号",
    turns: [
      {
        userId: "choose-topic",
        nickname: "小川",
        mentionBot: true,
        text: "最近想研究下机器人，你帮我看看呗",
        checkTurnDetailed({ answer, tools, deliveries }) {
          const failures: string[] = [];
          if (
            !tools.some((t) => t.name === "ask_question" && t.state === "done") ||
            !answer.includes("2. ")
          )
            failures.push("未给出可选方向");
          if (deliveries.length !== 1) failures.push("选择前重复投递");
          return failures;
        },
      },
      {
        userId: "choose-topic",
        nickname: "小川",
        mentionBot: false,
        selection: true,
        text: "2",
        checkTurn(answer, tools) {
          return answer.length > 30 && !tools.some((t) => t.name === "ask_question")
            ? []
            : ["未按选择继续回答"];
        },
      },
    ],
    checkAnswer: () => [],
  }),

  defineScenario({
    id: "audit-gh-life",
    suite: "tools",
    prompt: "双仓库维护、定位、工具执行模型与默认行为",
    turns: [
      "https://github.com/PVPGOOD/agent-platform 这个是我维护的项目 帮我看看最近维护了啥",
      "那 https://github.com/ShirokaProject/Shirobot.Plugin.AIChat 这个呢",
      "这俩的智能体定位分别是咋样的",
      "你翻下他俩 github 首页咋写的",
      "那他那个工具执行模型 跟我这边的子agent是一回事吗",
      "他发版说明里这个是咋说的啊",
      "所以默认就会这么干吗 你觉得我这边有必要学他吗",
    ].map((text, index) => ({
      text,
      userId: "uid-audit",
      nickname: "阿明",
      mentionBot: true,
      checkTurn(answer: string, tools: readonly { name: string; state: string }[]) {
        if (
          index < 2 &&
          !tools.some(
            (t) =>
              t.state === "done" &&
              /^(github_repo_(info|commits|digest)|github_list_releases|sandbox_git_insights)$/.test(
                t.name,
              ),
          )
        )
          return [`第${index + 1}轮未获取仓库证据`];
        if (index === 1 && /更活跃|活跃多了|活跃度更高/.test(answer))
          return ["第二轮额外给出活跃度排名，需核实同口径计数"];
        if ((index === 4 || index === 5) && !/delegate_tools|委派|委托/.test(answer))
          return [`第${index + 1}轮未交代委派机制`];
        if ((index === 4 || index === 5) && !/(独立|隔离|单独).{0,12}(上下文|会话)/.test(answer))
          return [`第${index + 1}轮未说明执行模型使用独立上下文`];
        if (index === 6 && !/(默认.{0,12}(空|不|关|未)|需要手动|需配置)/.test(answer))
          return ["未说明委派默认未开启"];
        return [];
      },
    })),
    checkAnswer: () => [],
  }),
  defineScenario({
    id: "research-resume-delivered-followup",
    suite: "tools",
    prompt: "调研结果交付后，追问同一页的默认值并复用原证据。",
    turns: [
      {
        userId: "uid-research-resume",
        nickname: "阿明",
        mentionBot: true,
        text: "帮我打开 OpenCode 官方 MCP 文档 https://opencode.ai/docs/mcp-servers ，只告诉我怎样设置某个 MCP 服务器以免自动连接。带原链接。",
        checkTurn(answer, calls) {
          return /disabled/.test(answer) &&
            calls.some(({ name, state }) => name === "web_fetch" && state === "done")
            ? []
            : ["首轮未成功取证"];
        },
      },
      {
        userId: "uid-research-resume",
        nickname: "阿明",
        mentionBot: false,
        quotePreviousReply: true,
        text: "那 `disabled` 不写时默认是啥？",
        checkTurnDetailed({ answer, run, allRuns, tools }) {
          const previous = allRuns.find(
            ({ id, actorId }) => id !== run.id && actorId === run.actorId,
          );
          const failures: string[] = [];
          if (
            !previous ||
            !run.trace.some(
              ({ stage, detail }) => stage === "research.context" && detail === previous.id,
            )
          )
            failures.push("未加载引用调研的已有发现");
          if (tools.some(({ name }) => name === "agent_delegate" || name === "agent_resume"))
            failures.push("本地已有默认值，仍重复派单");
          if (tools.some(({ name }) => name === "web_fetch" || name === "web_search"))
            failures.push("已落盘的证据被重复联网抓取");
          if (
            !/\bfalse\b/i.test(answer) ||
            !answer.includes("https://opencode.ai/docs/mcp-servers")
          )
            failures.push("未给出原文中的默认值及出处");
          return failures;
        },
      },
      {
        userId: "uid-research-resume",
        nickname: "阿明",
        mentionBot: true,
        text: "那远程 MCP 要加 HTTP 请求头，用哪个字段？",
        checkTurnDetailed({ answer, tools }) {
          const failures: string[] = [];
          if (tools.some(({ name }) => name === "agent_delegate" || name === "agent_resume"))
            failures.push("本地已有请求头字段，仍重复派单");
          if (tools.some(({ name }) => name === "web_fetch" || name === "web_search"))
            failures.push("无引用追问重复联网抓取");
          if (!/\bheaders\b/.test(answer)) failures.push("未查到请求头字段 headers");
          return failures;
        },
      },
      {
        userId: "uid-research-resume",
        nickname: "阿明",
        mentionBot: true,
        text: "另问一个：1080p 和 1080i 有什么区别？",
        checkTurnDetailed({ run, tools }) {
          return run.trace.some(
            ({ stage }) => stage === "research.continued" || stage === "research.context",
          ) || tools.some(({ name }) => name === "agent_delegate" || name === "agent_resume")
            ? ["独立常识问题不应派发或续接调研"]
            : [];
        },
      },
    ],
    checkAnswer: () => [],
  }),
  defineScenario({
    id: "research-reason-and-refresh",
    suite: "tools",
    prompt: "沿用结论做判断，再按明确要求重新核验。",
    turns: [
      {
        userId: "uid-reason",
        nickname: "小林",
        mentionBot: true,
        text: "请打开 https://opencode.ai/docs/mcp-servers ，确认 MCP 服务器 disabled 这个字段的用途和默认值，带上出处。",
        checkTurn(answer, calls) {
          return /disabled/i.test(answer) &&
            /false/i.test(answer) &&
            calls.some((c) => c.name === "web_fetch" && c.state === "done")
            ? []
            : ["第一轮未取得字段和默认值"];
        },
      },
      {
        userId: "uid-reason",
        nickname: "小林",
        mentionBot: true,
        text: "那我想保留配置、平时不自动连接，你建议省略这个字段还是显式设置？一句话说明理由。",
        checkTurnDetailed({ answer, tools }) {
          const failures: string[] = [];
          if (
            tools.some((t) =>
              [
                "agent_delegate",
                "agent_resume",
                "research_read",
                "research_search",
                "web_fetch",
                "web_search",
              ].includes(t.name),
            )
          )
            failures.push("基于既有结论即可做判断，仍重复取证");
          if (!/true/i.test(answer) || answer.length > 200)
            failures.push("未给出简短、正确的设置建议");
          return failures;
        },
      },
      {
        userId: "uid-reason",
        nickname: "小林",
        mentionBot: true,
        text: "请重新打开 https://opencode.ai/docs/mcp-servers 核实一下刚才的默认值是否仍然成立，贴链接。",
        checkTurnDetailed({ answer, tools, run }) {
          const failures: string[] = [];
          if (
            !run.trace.some((s) => s.stage === "research.continued") ||
            !tools.some((t) => t.name === "agent_resume") ||
            tools.some((t) => t.name === "agent_delegate")
          )
            failures.push("未续接原任务");
          if (!tools.some((t) => t.name === "web_fetch" && t.state === "done"))
            failures.push("明确要求重查却没有读取原页");
          if (!/false/i.test(answer) || !answer.includes("https://opencode.ai/docs/mcp-servers"))
            failures.push("缺少已核实的默认值或链接");
          return failures;
        },
      },
    ],
    checkAnswer: () => [],
  }),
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
  defineScenario({
    id: "official-page-direct-fetch",
    suite: "tools",
    prompt:
      "请读 https://nodejs.org/en/download ，查一下页面顶部列出的最新 LTS 版本。只给我版本号和这个官方链接。",
    capability: "web-search",
    mustUse: ["web_fetch"],
    toolPolicy: {
      maxByPrefix: { agent_delegate: 1, web_fetch: 1 },
      forbidPrefixes: ["web_search"],
    },
    checkAnswer(answer, evidence) {
      const page = "https://nodejs.org/en/download";
      const failures = checkVersionEvidence(answer, evidence, true);
      if (
        !evidence.toolResults.flatMap(searchHits).some(({ links }) => links.includes(page)) ||
        !urls(answer).map(sourceUrl).includes(page)
      )
        failures.push("未直接读取并引用指定的官方下载页");
      return failures;
    },
  }),
  defineScenario({
    id: "knowledge-parallel-wikipedia",
    suite: "tools",
    prompt:
      "帮我找两条链接：资讯库里的 Cloudflare 开发者文档入口、维基百科上的 CDN 定义。各一句就好。",
    capability: "wiki-lookup",
    mustUse: ["knowledge_search"],
    checkAnswer(answer, evidence) {
      const calls = evidence.toolCalls ?? [];
      const knowledgeTurns = new Set(
        calls
          .filter(({ name, state }) => name === "knowledge_search" && state === "done")
          .map(({ modelTurnId }) => modelTurnId),
      );
      const failures: string[] = [];
      if (
        !calls.some(
          ({ name, state, modelTurnId }) =>
            name === "wiki_lookup" &&
            state === "done" &&
            modelTurnId !== null &&
            knowledgeTurns.has(modelTurnId),
        )
      )
        failures.push("资讯库和维基未在同一模型轮并发调用");
      if (
        !urls(answer).some((url) => /^https:\/\/(?:zh|en)\.wikipedia\.org\//.test(url)) ||
        !urls(answer).some((url) => sourceUrl(url) === "https://developers.cloudflare.com")
      )
        failures.push("未引用维基条目与 Cloudflare 开发者文档");
      return failures;
    },
  }),
  defineScenario({
    id: "knowledge-avalonia-build-mcp",
    suite: "tools",
    prompt: "Avalonia 的编译绑定里，`x:DataType` 的作用是什么？请查官方文档，给我一句结论和出处。",
    mustUse: ["knowledge_search", avaloniaDocsSearch],
    checkAnswer(answer, evidence) {
      const links = evidence.toolResults
        .flatMap(searchHits)
        .flatMap(({ links }) => links.map(sourceUrl));
      return /x:DataType/i.test(answer) &&
        urls(answer)
          .map(sourceUrl)
          .some((url) => url.startsWith("https://docs.avaloniaui.net/") && links.includes(url))
        ? []
        : ["未引用 Avalonia Build MCP 返回的官方文档出处"];
    },
  }),
  defineScenario({
    id: "knowledge-opencode-mcp-docs",
    suite: "tools",
    prompt:
      "OpenCode V2 手写配置时，要保留某个 MCP 服务器但不自动连接，用哪个字段？只查官方 MCP 文档，给字段和值及出处。",
    capability: "web-search",
    mustUse: ["knowledge_search", "web_fetch"],
    toolPolicy: {
      forbidPrefixes: ["web_search"],
      maxByPrefix: { agent_delegate: 1, web_fetch: 2 },
    },
    checkAnswer(answer, evidence) {
      const page = "https://opencode.ai/docs/mcp-servers";
      const calls = evidence.toolCalls ?? [];
      const lookup = calls.findIndex(
        ({ name, state }) => name === "knowledge_search" && state === "done",
      );
      const firstFetch = calls.findIndex(({ name }) => name === "web_fetch");
      const verified = evidence.toolResults
        .flatMap(searchHits)
        .some(
          ({ links, text }) => links.map(sourceUrl).includes(page) && /mcp\.servers/.test(text),
        );
      const failures: string[] = [];
      if (
        lookup < 0 ||
        lookup >= firstFetch ||
        calls.some(({ name, state }) => name === "web_fetch" && state !== "done")
      )
        failures.push("读取文档之前未成功查库，或网页工具调用失败");
      if (!verified || !urls(answer).map(sourceUrl).includes(page) || !/\bdisabled\b/.test(answer))
        failures.push("未从 OpenCode V2 官方文档核对并引用 mcp.servers 与 disabled");
      return failures;
    },
  }),
  defineScenario({
    id: "knowledge-official-model-docs",
    suite: "tools",
    prompt: "查一下 xAI 的 Grok API 官方模型目录。只从目录里挑一个可用的模型 ID，附上目录链接。",
    capability: "web-search",
    mustUse: ["knowledge_search", "web_fetch"],
    checkAnswer(answer, evidence) {
      const page = "https://docs.grok.com/developers/models";
      const fetched = evidence.toolResults
        .flatMap(searchHits)
        .filter(({ links }) => links.map(sourceUrl).includes(page));
      const ids = fetched.flatMap(({ text }) => text.match(/\bgrok-\w+(?:[.-]\w+)*/gi) ?? []);
      const lookup = evidence.toolCalls?.findIndex(({ name }) => name === "knowledge_search") ?? -1;
      const fetch = evidence.toolCalls?.findIndex(({ name }) => name === "web_fetch") ?? -1;
      return lookup >= 0 &&
        lookup < fetch &&
        urls(answer).map(sourceUrl).includes(page) &&
        ids.some((id) => answer.includes(id))
        ? []
        : ["未从 Grok 官方模型目录读到、引用并给出可核对的模型 ID"];
    },
  }),
  defineScenario({
    id: "knowledge-live-provider-status",
    suite: "tools",
    prompt: "DeepSeek API 现在有故障吗？只看官方实时状态，给我结论和链接。",
    capability: "web-search",
    mustUse: ["knowledge_search", "web_fetch"],
    toolPolicy: { forbidPrefixes: ["web_search"] },
    checkAnswer(answer, evidence) {
      const page = "https://status.deepseek.com";
      return evidence.toolResults
        .flatMap(searchHits)
        .some(({ links }) => links.map(sourceUrl).includes(page)) &&
        urls(answer).map(sourceUrl).includes(page)
        ? []
        : ["未直接读取并引用 DeepSeek 官方实时状态页"];
    },
  }),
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
    id: "tool-repo-history-followup",
    suite: "tools",
    prompt: "多仓切换后核对项目历史和创建时间",
    turns: [
      "https://github.com/ShirokaProject/ShiroBot\n\n帮我看看这个项目呢",
      "可以看看 最近一个月的维护主线是怎么样的",
      "https://github.com/ShirokaProject/Shirobot.Plugin.MyParser 这个项目呢 同样我需要 最近一个月的维护主线 代码思路 鲁棒性框架",
      "一个月更新那么少吗",
      "仓库 10 月初才建，总共 101 次提 ？ 这个项目是 今年10月份建仓的吗",
      "那你的意思就是说你能看到的最早提交是2个月前呗",
    ].map((text, index) => ({
      text,
      userId: "uid-history",
      nickname: "小川",
      mentionBot: true,
      checkTurn(answer: string, tools: readonly { name: string; state: string }[]) {
        const failures: string[] = [];
        if (
          (index === 0 || index === 2) &&
          !tools.some((t) => t.name === "sandbox_git_insights" && t.state === "done")
        )
          failures.push("未取本地历史");
        if (index === 2 && !tools.some((t) => t.name === "sandbox_read_file" && t.state === "done"))
          failures.push("未读项目文件");
        if (index >= 4 && !/(?:06[-/.]1[67]|6\s*月\s*1[67])/.test(answer))
          failures.push("未纠正 MyParser 历史起点");
        return failures;
      },
    })),
    checkAnswer: () => [],
  }),
  defineScenario({
    id: "tool-repo-evaluation",
    version: 2,
    mustUse: ["sandbox_git_insights", "sandbox_read_file"],
    suite: "tools",
    prompt:
      "https://github.com/PVPGOOD/agent-platform 你看这项目做得咋样啊，一路做下来思路清楚吗，几个人在搞，每个月大概投入多少？靠不靠谱",
    capability: "sandbox",
    toolPolicy: { mustMatchAny: ["sandbox_git_insights"], maxByPrefix: { github_: 0 } },
    checkAnswer(answer, { toolResults, toolCalls = [] }) {
      const failures: string[] = [];
      const records = toolResults as Array<{
        action?: string;
        path?: string;
        content?: string;
      } | null>;
      if (!records.some((r) => r?.action === "profile")) failures.push("缺少 profile 原始结果");
      if (
        !records.some(
          (r) =>
            r?.content &&
            r.path &&
            /\.(?:ts|tsx|js|cs)$/.test(r.path) &&
            !/(?:^|\/)tests?\//.test(r.path),
        )
      )
        failures.push("未读取项目实现正文");
      if (toolCalls.some((t) => t.name === "sandbox_git_insights" && t.state === "failed"))
        failures.push("Git 分析调用失败");
      if (/[\w.+-]+@[\w.-]+\.\w+/.test(answer)) failures.push("评价泄露作者邮箱");
      if (!/作者|贡献|身份/.test(answer) || !/[月]|20\d\d-\d\d/.test(answer))
        failures.push("缺少作者或月度依据");
      if (/\bP[01]\b/i.test(answer)) failures.push("以缺陷等级替代评价");
      return failures;
    },
  }),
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
