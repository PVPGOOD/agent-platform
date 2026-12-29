import { defineScenario, type Scenario } from "../scenario.js";
import { checkPersonaVoice, urls } from "./checks.js";

/**
 * GitHub engineering intelligence regression suite:
 * Covers user activity & commit cadence analysis, org architecture & maintenance direction,
 * side-by-side repository comparison, and deep source-code implementation & git-history tracing.
 */
export const github: readonly Scenario[] = [
  defineScenario({
    id: "gh-user-activity-and-cadence",
    suite: "github",
    prompt:
      "GitHub 用户画像与追问：查某开发者最近在维护什么、专注方向、历史提交频率 + 追问具体仓近期改动",
    checkPersona: true,
    turns: [
      {
        userId: "uid-gh-user",
        nickname: "阿明",
        mentionBot: true,
        text: "帮我看看 GitHub 用户 antfu（https://github.com/antfu）最近在维护什么仓库、主要专注什么方向？历史提交频率和活跃节奏怎么样？附主页和代表仓库链接",
        checkTurn(answer, tools) {
          const failures: string[] = [];
          if (
            !tools.some(
              (t) =>
                (t.name.startsWith("github_") ||
                  t.name === "web_search" ||
                  t.name === "web_fetch" ||
                  t.name === "subagent_spawn") &&
                t.state === "done",
            )
          )
            failures.push("R1 未调用 GitHub 或研究工具核实用户活动");
          if (!/Vite|Vue|Nuxt|Vitest|ESLint|Slidev|UnoCSS|Shiki|前端|工具链/i.test(answer))
            failures.push("R1 未准确概括 antfu 的核心专注方向与代表仓库");
          if (!/频率|节奏|提交|commit|活跃|几乎每天|高频|近期/i.test(answer))
            failures.push("R1 未分析历史提交频率或活跃节奏");
          if (!urls(answer).some((u) => /github\.com\/antfu/i.test(u)))
            failures.push("R1 未附带 antfu 的 GitHub 主页或仓库链接");
          failures.push(...checkPersonaVoice(answer));
          return failures;
        },
      },
      {
        userId: "uid-gh-user",
        nickname: "阿明",
        mentionBot: true,
        text: "挑他最近动静比较大的一个仓库，顺手看下近几周具体在改哪块功能或修啥问题，别只抄 README 哦",
        checkTurn(answer, tools) {
          const failures: string[] = [];
          if (
            !tools.some(
              (t) =>
                (t.name.startsWith("github_") ||
                  t.name.startsWith("sandbox_") ||
                  t.name === "subagent_spawn" ||
                  t.name === "research_read" ||
                  t.name === "research_search") &&
                t.state === "done",
            )
          )
            failures.push("R2 追问仓库具体近期改动时未调用 GitHub/沙箱/本地研究记录核实");
          if (!/commit|PR|fix|feat|refactor|修复|新增|更新|改动|提交|版本|release/i.test(answer))
            failures.push("R2 未基于真实提交或 PR 说明具体改动内容");
          failures.push(...checkPersonaVoice(answer));
          return failures;
        },
      },
    ],
    checkAnswer: () => [],
  }),
  defineScenario({
    id: "gh-org-architecture-and-direction",
    suite: "github",
    prompt: "GitHub 组织架构与维护方向追问：整体仓库分工 + 近期维护主线 + 追问活跃生态子仓",
    checkPersona: true,
    turns: [
      {
        userId: "uid-gh-org",
        nickname: "阿明",
        mentionBot: true,
        text: "帮我看看 https://github.com/vitejs 这个组织整体架构怎么样（核心仓库是怎么分工的），最近在重点维护什么方向、commit 和发版节奏如何？",
        checkTurn(answer, tools) {
          const failures: string[] = [];
          if (
            !tools.some(
              (t) =>
                (t.name.startsWith("github_") ||
                  t.name === "subagent_spawn" ||
                  t.name === "web_search") &&
                t.state === "done",
            )
          )
            failures.push("R1 未核实 vitejs 组织仓库与近期动态");
          if (!/\bvite\b/i.test(answer)) failures.push("R1 未涵盖核心主仓 vite");
          if (!/rolldown|plugin|create-vite|awesome|docs|生态|插件|构建/i.test(answer))
            failures.push("R1 未说明组织下其他关键仓库分工或近期演进方向");
          if (!/commit|提交|发版|release|维护|节奏|活跃/i.test(answer))
            failures.push("R1 未交代提交或发版维护节奏");
          failures.push(...checkPersonaVoice(answer));
          return failures;
        },
      },
      {
        userId: "uid-gh-org",
        nickname: "阿明",
        mentionBot: true,
        text: "追问一下，除了主仓库 `vitejs/vite` 之外，组织底下最近哪一两个子仓（比如插件或工具仓）更新最勤快？主要在推什么事？",
        checkTurn(answer) {
          const failures: string[] = [];
          if (!/vite-plugin|plugin-|rolldown|create-vite|devtools|environment/i.test(answer))
            failures.push("R2 未点出具体的活跃子仓库名称");
          if (answer.length < 80) failures.push("R2 追问分析过短");
          failures.push(...checkPersonaVoice(answer));
          return failures;
        },
      },
    ],
    checkAnswer: () => [],
  }),
  defineScenario({
    id: "gh-org-avalonia-direction",
    suite: "github",
    prompt:
      "帮我看看 https://github.com/AvaloniaUI 这个组织最近的维护方向怎么样：主仓库和周边子仓大概怎么分工，近期提交、issue 和发版节奏如何？附相关仓库链接。",
    checkPersona: true,
    checkAnswer(answer, { toolCalls = [] }) {
      const failures: string[] = [];
      if (
        !toolCalls.some(
          (t) =>
            (t.name.startsWith("github_") ||
              t.name === "subagent_spawn" ||
              t.name === "web_search") &&
            t.state === "done",
        )
      )
        failures.push("未实际查询 AvaloniaUI 组织信息");
      if (!/Avalonia/i.test(answer)) failures.push("未覆盖主仓 Avalonia");
      if (!/提交|commit|issue|PR|release|发版|维护/i.test(answer))
        failures.push("未分析维护节奏或 issue/release 动态");
      if (!urls(answer).some((u) => /github\.com\/AvaloniaUI/i.test(u)))
        failures.push("未附带 AvaloniaUI GitHub 链接");
      return failures;
    },
  }),
  defineScenario({
    id: "gh-compare-repos-impl",
    suite: "github",
    prompt:
      "GitHub 双仓深度对比 + 实现追问：honojs/hono vs elysiajs/elysia，次轮追问 Hono Router 源码机制",
    checkPersona: true,
    turns: [
      {
        userId: "uid-gh-cmp",
        nickname: "阿明",
        mentionBot: true,
        text: "帮我对比一下 https://github.com/honojs/hono 和 https://github.com/elysiajs/elysia 这两个 TypeScript Web 框架仓库：定位、运行时依赖、近期维护活跃度和核心架构取舍差在哪？附两个仓库链接",
        checkTurn(answer) {
          const failures: string[] = [];
          if (!/Hono/i.test(answer) || !/Elysia/i.test(answer))
            failures.push("R1 未完整对比 Hono 与 Elysia");
          if (!/Web\s*Standards|Cloudflare|Workers|多运行时|Bun/i.test(answer))
            failures.push("R1 未说清 Hono 多运行时 Web Standards vs Elysia 偏重 Bun 生态的差异");
          const links = urls(answer).map((u) => u.toLowerCase());
          if (!links.some((u) => u.includes("github.com/honojs/hono")))
            failures.push("R1 未附带 honojs/hono 链接");
          if (!links.some((u) => u.includes("github.com/elysiajs/elysia")))
            failures.push("R1 未附带 elysiajs/elysia 链接");
          failures.push(...checkPersonaVoice(answer));
          return failures;
        },
      },
      {
        userId: "uid-gh-cmp",
        nickname: "阿明",
        mentionBot: true,
        text: "追问一下 Hono 的具体实现：它源码里内置了哪几种 Router，各自适合什么运行场景（比如冷启动 Serverless vs 长驻进程）？",
        checkTurn(answer) {
          const failures: string[] = [];
          if (!/RegExpRouter|TrieRouter|SmartRouter|LinearRouter/i.test(answer))
            failures.push("R2 未说出 Hono 内置 Router 实现名称");
          if (!/冷启动|Serverless|长驻|动态路由|匹配|内存/.test(answer))
            failures.push("R2 未解释不同 Router 的运行场景取舍");
          failures.push(...checkPersonaVoice(answer));
          return failures;
        },
      },
    ],
    checkAnswer: () => [],
  }),
  defineScenario({
    id: "gh-compare-rss-selfhost",
    suite: "github",
    prompt:
      "帮我对比两个开源自托管 RSS 仓库 Miniflux 和 FreshRSS：核实它们 GitHub 仓库的语言栈、最新 release 版本、近期提交活跃度和数据库依赖差异，附两个原仓库链接。",
    checkPersona: true,
    checkAnswer(answer) {
      const failures: string[] = [];
      const links = urls(answer).map((u) => u.toLowerCase());
      if (!links.some((u) => u.includes("github.com/miniflux")))
        failures.push("未附带 Miniflux GitHub 仓库链接");
      if (!links.some((u) => u.includes("github.com/freshrss")))
        failures.push("未附带 FreshRSS GitHub 仓库链接");
      if (!/\bGo\b|Golang/i.test(answer) || !/\bPHP\b/i.test(answer))
        failures.push("未核实 Go vs PHP 语言栈差异");
      if (!/PostgreSQL|Postgres/i.test(answer)) failures.push("未说明 Miniflux 的 PostgreSQL 依赖");
      if (!/v?\d+\.\d+\.\d+/.test(answer)) failures.push("未给出核实后的具体 release 版本号");
      return failures;
    },
  }),
  defineScenario({
    id: "gh-repo-source-impl-and-blame",
    suite: "github",
    prompt: "GitHub 仓库源码深挖（不抄 README）+ 追问提交作者、带时区时间与历史溯源",
    checkPersona: true,
    turns: [
      {
        userId: "uid-gh-deep",
        nickname: "阿明",
        mentionBot: true,
        text: "帮我看看 https://github.com/PVPGOOD/agent-platform 源码里 ToolRegistry 和 sanitizeToolError 具体是怎么做工具权限校验和报错脱敏的？不要只看 README，看实际代码文件和关键函数。",
        checkTurn(answer, tools) {
          const failures: string[] = [];
          if (!tools.some((t) => t.name === "subagent_spawn" && t.state === "done"))
            failures.push("R1 未派发子 Agent 深入阅读源码");
          if (
            !tools.some(
              (t) =>
                (t.name.startsWith("sandbox_") || t.name === "github_get_file_contents") &&
                t.state === "done",
            )
          )
            failures.push("R1 未通过沙箱或源码读取工具核实实际实现");
          if (tools.some((t) => t.name === "sandbox_host_exec" && t.state === "failed"))
            failures.push("R1 出现 sandbox_host_exec 参数/路径报错");
          if (!/registry\.ts|tool-pipeline\.ts/i.test(answer))
            failures.push("R1 未定位到真实源码文件（registry.ts / tool-pipeline.ts）");
          if (!/guard|fail.?closed|守卫|hasRole|not_authorized/i.test(answer))
            failures.push("R1 未解释 ToolRegistry 的角色与守卫 fail-closed 机制");
          if (!/REDACTED|脱敏|Zod|工具参数校验失败|工具参数不合法/i.test(answer))
            failures.push("R1 未解释 sanitizeToolError 的实际脱敏/收敛逻辑");
          failures.push(...checkPersonaVoice(answer));
          return failures;
        },
      },
      {
        userId: "uid-gh-deep",
        nickname: "阿明",
        mentionBot: true,
        text: "这几处工具校验和脱敏代码最近是谁提交改动的？提交时间带时区给我看一下。",
        checkTurn(answer, tools) {
          const failures: string[] = [];
          if (
            !tools.some(
              (t) =>
                (t.name === "sandbox_host_exec" ||
                  t.name === "sandbox_git_insights" ||
                  t.name === "github_repo_commits") &&
                t.state === "done",
            )
          )
            failures.push("R2 未查询真实 git 提交记录");
          if (!/202\d[-/.年]\d{1,2}[-/.月]\d{1,2}/.test(answer))
            failures.push("R2 未给出具体提交日期");
          if (!/[+-]\d{2}:?\d{2}|UTC|北京时间|东京|GMT/i.test(answer))
            failures.push("R2 未明确说明提交时间的时区信息");
          failures.push(...checkPersonaVoice(answer));
          return failures;
        },
      },
      {
        userId: "uid-gh-deep",
        nickname: "阿明",
        mentionBot: true,
        text: "再核实一下，ToolRegistry 的 fail-closed 守卫检查是最近几个提交新加的，还是更早之前就有了？",
        checkTurn(answer, tools) {
          const failures: string[] = [];
          if (
            !tools.some(
              (t) =>
                (t.name === "sandbox_host_exec" ||
                  t.name === "sandbox_git_insights" ||
                  t.name === "github_repo_commits" ||
                  t.name === "research_read") &&
                t.state === "done",
            )
          )
            failures.push("R3 未基于 git 历史溯源核实");
          if (!/早|之前|并非最近|不是最近|历史|引入|commit|[0-9a-f]{7}/i.test(answer))
            failures.push("R3 未给出基于历史提交的溯源结论");
          failures.push(...checkPersonaVoice(answer));
          return failures;
        },
      },
    ],
    checkAnswer: () => [],
  }),
  defineScenario({
    id: "gh-repo-history-and-multiturn-switch",
    suite: "github",
    prompt: "多仓切换探究维护主线、代码思路并核对项目最早提交时间",
    turns: [
      "https://github.com/sindresorhus/slugify\n\n帮我看看这个项目呢",
      "可以看看最近一个月的维护主线是怎么样的",
      "https://github.com/PVPGOOD/agent-platform 这个项目呢，同样我需要最近一个月的维护主线、代码思路和鲁棒性框架",
      "仓库 10 月初才建的吗？帮我核实一下真实最早提交时间",
    ].map((text, index) => ({
      text,
      userId: "uid-gh-history",
      nickname: "小川",
      mentionBot: true,
      checkTurn(answer: string, tools: readonly { name: string; state: string }[]) {
        const failures: string[] = [];
        if (
          (index === 0 || index === 2) &&
          !tools.some(
            (t) =>
              (t.name === "sandbox_git_insights" ||
                t.name.startsWith("github_") ||
                t.name === "subagent_spawn") &&
              t.state === "done",
          )
        )
          failures.push("未拉取仓库历史信息");
        if (
          index === 2 &&
          !tools.some(
            (t) =>
              (t.name === "sandbox_read_file" || t.name === "github_get_file_contents") &&
              t.state === "done",
          )
        )
          failures.push("未读项目源码文件");
        if (index === 3 && !/(?:11[-/.]18|11\s*月\s*18)/.test(answer))
          failures.push("未纠正并给出真实最早提交日期（11 月 18 日）");
        return failures;
      },
    })),
    checkAnswer: () => [],
  }),
];
