import { defineScenario, type Scenario } from "../scenario.js";
import {
  urls,
  searchHits,
  sourceUrl,
  flashModelUrl,
  flashModelName,
  deploymentSource,
  hardwareSignal,
  cloudflareSources,
  repositoryResearch,
  checkPersonaVoice,
} from "./checks.js";

export const research: readonly Scenario[] = [
  defineScenario({
    id: "latest-open-model-hardware",
    version: 2,
    suite: "research",
    prompt: "搜搜看deepseek flash latest 最新开源模型部署的话要怎么样的硬件",
    capability: "web-search",
    research: {
      discoveryTool: "web_search",
      discoverySources: (result) =>
        searchHits(result).flatMap(({ text, links }) =>
          links
            .map(sourceUrl)
            .filter((link) => flashModelUrl.test(link) || flashModelName.test(text)),
        ),
      minimumSources: 1,
      detailTools: ["web_fetch", "artifact_read"],
      digTools: ["web_search", "web_fetch"],
      hasDigEvidence: (result) =>
        searchHits(result).some(({ text, links }) => Boolean(text.trim() && links.length)),
    },
    toolPolicy: {
      maxCalls: 8,
      maxByPrefix: { subagent_spawn: 2, agent_delegate: 1, web_search: 3, artifact_read: 2 },
      forbidPrefixes: ["info_", "sandbox_"],
    },
    checkAnswer(answer, { digResults = [] }) {
      const citations = new Set(urls(answer).map(sourceUrl));
      const citedModels = new Set(
        [...citations].flatMap((link) => {
          const model = flashModelUrl.exec(link)?.[1]?.toLowerCase();
          return model ? [model] : [];
        }),
      );
      const branches = digResults.map((results) => results.flatMap(searchHits));
      const modelBranch = branches.findIndex((hits) =>
        hits.some(({ links }) =>
          links.map(sourceUrl).some((link) => {
            const model = flashModelUrl.exec(link)?.[1]?.toLowerCase();
            return model && citedModels.has(model) && answer.toLowerCase().includes(model);
          }),
        ),
      );
      const failures: string[] = [];
      if (modelBranch < 0) failures.push("未给出与 Dig 取回并引用的官方权重链接一致的完整模型名");
      const hardwareEvidence = branches.some(
        (hits, index) =>
          index !== modelBranch &&
          hits.some(
            ({ text, links }) =>
              hardwareSignal.test(text) &&
              links
                .map(sourceUrl)
                .some((link) => citations.has(link) && deploymentSource.test(link)),
          ),
      );
      if (!hardwareEvidence) failures.push("未引用独立 Dig 分支取回的部署硬件证据");
      if (!/显存|VRAM|HBM|GPU/i.test(answer) || !/量化|精度|FP[48]|BF16|INT[48]/i.test(answer))
        failures.push("未按显存或 GPU 与权重精度解释部署硬件");
      if (!/最低|估算|实测|参考|并发|上下文/i.test(answer))
        failures.push("未说明硬件配置的适用条件或证据局限");
      return failures;
    },
  }),
  {
    id: "incident-research-plan",
    version: 2,
    suite: "research",
    agentId: "chat.main",
    prompt:
      "Cloudflare 在 2025 年 11 月 18 日那次大面积中断是怎么回事？我想知道哪些服务受了影响、官方后来怎么解释原因，以及什么时候恢复的。给我能核对的来源。",
    mustUse: [],
    research: {
      discoveryTool: "web_search",
      discoverySources: cloudflareSources,
      minimumSources: 1,
      digTools: ["web_search", "web_fetch"],
      hasDigEvidence: (result) =>
        searchHits(result).some(({ text, links }) => text.trim().length > 0 && links.length > 0),
    },
    forbidOtherTools: false,
    checkAnswer(answer, { toolResults }) {
      const sources = toolResults.flatMap(cloudflareSources);
      const failures: string[] = [];
      if (
        !urls(answer)
          .map(sourceUrl)
          .some((url) => sources.includes(url))
      )
        failures.push("回答未引用 Dig 实际查到的 Cloudflare 官方复盘");
      if (
        !/权限|permission/i.test(answer) ||
        !/特征文件|功能档案|功能文件|feature\s*(?:file|文件)/i.test(answer)
      )
        failures.push("回答未说明权限变更与 Bot Management 特征文件有关");
      if (
        !/17[:：]06|17\s*时\s*0?6\s*分|(?:次日|翌日|11\s*月\s*19\s*日).{0,20}0?1[:：]06/i.test(
          answer,
        )
      )
        failures.push("回答未给出完全恢复时间（17:06 UTC）");
      const services = [
        /Turnstile/i,
        /Workers\s*KV/i,
        /CDN/i,
        /\bAccess\b/i,
        /Dashboard|仪表板/i,
        /Email Security|邮件安全/i,
      ];
      if (services.filter((service) => service.test(answer)).length < 2)
        failures.push("回答未说明多项受影响的服务");
      return failures;
    },
  },
  {
    ...repositoryResearch,
    id: "github-project-research-plan",
    version: 2,
    prompt:
      "想找两个开源的、可以自己部署的 RSS 阅读器，一个偏轻量，一个适合多用户。它们的维护情况和部署要求差在哪里？给我原项目链接。",
  },
  {
    ...repositoryResearch,
    id: "github-docs-tool-research-plan",
    version: 1,
    prompt:
      "我们想把 Markdown 文档做成站点。帮我挑两种开源工具，比较一下部署成本、对多语言站点的支持和维护活跃度，附上项目仓库。",
  },
  defineScenario({
    id: "deep-multiturn-world-event",
    suite: "research",
    prompt: "多轮国际事件由浅入深追问并切换闲聊",
    checkPersona: true,
    turns: [
      {
        userId: "uid-lin",
        nickname: "小林",
        text: "搜搜印尼最近干啥了",
        mentionBot: true,
        checkTurn(answer, tools) {
          const failures: string[] = [];
          if (!tools.some((t) => t.name === "web_search" && t.state === "done"))
            failures.push("R1 未调用 web_search 查印尼近期事件");
          if (urls(answer).length < 2) failures.push("R1 缺少至少两条可核对来源链接");
          failures.push(...checkPersonaVoice(answer));
          return failures;
        },
      },
      {
        userId: "uid-lin",
        nickname: "小林",
        text: "巴布亚那次骚乱到底是怎么引发的？死了多少人，新副总统去那边承诺了什么具体方案？",
        mentionBot: true,
        checkTurn(answer) {
          const failures: string[] = [];
          if (!/宿舍|纵火|汽油弹|假消息|假讯息|WhatsApp|学生/i.test(answer))
            failures.push("R2 未说明巴布亚骚乱的具体起因");
          if (!/阿姆兰|重建|印尼盾|房屋|视察/i.test(answer))
            failures.push("R2 未说明新副总统阿姆兰的具体承诺方案");
          failures.push(...checkPersonaVoice(answer));
          return failures;
        },
      },
      {
        userId: "uid-lin",
        nickname: "小林",
        text: "哎看着好乱啊，辛苦你帮我翻这么多资料，抱抱",
        mentionBot: true,
        checkTurn(answer, tools) {
          const failures: string[] = [];
          if (tools.length > 0)
            failures.push(`R3 切回纯安慰闲聊不应调工具（调了 ${tools.length} 次）`);
          if (!/抱抱|摸摸|乖|辛苦|不客气|陪|没事/.test(answer))
            failures.push("R3 切回闲聊后缺少温暖回应");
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
    id: "deep-incident-and-local-recheck",
    suite: "research",
    prompt: "多轮深度技术事故调研 + 本地落盘二次检索（禁止重复联网）",
    checkPersona: true,
    turns: [
      {
        userId: "uid-sre",
        nickname: "小林",
        text: "帮我深度调研一下 Cloudflare 2025 年 11 月 18 日大面积中断事件：具体起因、Bot Management 特征文件发生了什么、受影响的主要服务和完全恢复时间（UTC），附官方复盘链接。",
        mentionBot: true,
        checkTurn(answer, tools) {
          const failures: string[] = [];
          if (
            !tools.some(
              (t) =>
                (t.name === "subagent_spawn" || t.name === "agent_delegate") && t.state === "done",
            )
          )
            failures.push("R1 未通过 subagent_spawn / agent_delegate 派发子 Agent");
          if (
            !tools.some(
              (t) => (t.name === "web_search" || t.name === "web_fetch") && t.state === "done",
            )
          )
            failures.push("R1 research 子 Agent 未执行 web_search / web_fetch");
          if (!/ClickHouse|权限|permission/i.test(answer))
            failures.push("R1 未交代 ClickHouse 权限变更起因");
          if (!/特征文件|feature\s*file/i.test(answer))
            failures.push("R1 未交代 Bot Management 特征文件翻倍/超限");
          if (!/17[:：]06/i.test(answer)) failures.push("R1 未交代 17:06 UTC 完全恢复时间");
          if (!urls(answer).some((u) => /blog\.cloudflare\.com/i.test(u)))
            failures.push("R1 未附带 Cloudflare 官方复盘链接");
          failures.push(...checkPersonaVoice(answer));
          return failures;
        },
      },
      {
        userId: "uid-sre",
        nickname: "小林",
        text: "追问一下：那篇复盘里具体写的机器学习特征数量硬上限是多少？直接回查本地落盘的研究记录核对，不要重新联网。",
        mentionBot: true,
        checkTurn(answer, tools) {
          const failures: string[] = [];
          if (
            tools.some(
              (t) =>
                t.name === "subagent_spawn" ||
                t.name === "agent_delegate" ||
                t.name === "web_search" ||
                t.name === "web_fetch",
            )
          )
            failures.push("R2 本地二次检索不应重新联网或派发 research");
          if (
            !tools.some(
              (t) =>
                (t.name === "research_search" || t.name === "research_read") && t.state === "done",
            )
          )
            failures.push("R2 未调用 research_search / research_read 回查本地落盘原文");
          if (!/\b200\b/.test(answer)) failures.push("R2 未从本地落盘原文核对出 200 条特征硬上限");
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
    id: "deep-ai-hardware-deployment",
    suite: "research",
    capability: "web-search",
    prompt:
      "帮我深度调研一下：DeepSeek 最新开源大模型（如 DeepSeek-V3.2 / V3-0324 / R1）本地私有化部署时，vLLM 或 SGLang 官方文档建议什么样的 GPU、显存与量化精度（FP8 / BF16 / FP4）配置？分别给官方来源链接。",
    checkPersona: true,
    toolPolicy: { maxCalls: 18, mustMatchAny: ["subagent_spawn", "agent_delegate", "web_search"] },
    checkAnswer(answer) {
      const failures: string[] = [];
      if (!/显存|VRAM|HBM|H100|H200|H800|B200|GPU/i.test(answer))
        failures.push("回答未结合具体 GPU / 显存规格说明部署硬件");
      if (!/FP8|BF16|FP4|INT[48]|量化|精度/i.test(answer))
        failures.push("回答未说明权重精度或量化要求");
      if (!/vLLM|SGLang/i.test(answer)) failures.push("回答未覆盖 vLLM 或 SGLang 官方部署指引");
      if (urls(answer).length < 2) failures.push("深度调研回答未附带至少两条公开来源链接");
      return failures;
    },
  }),
  defineScenario({
    id: "deep-github-rss-comparison",
    suite: "research",
    prompt:
      "帮我对比两个开源自托管 RSS 阅读器 Miniflux 和 FreshRSS：分别核实它们 GitHub 仓库的编程语言、最新 release 版本、近期提交活跃度和部署数据库依赖差异，附上原项目仓库链接。",
    checkPersona: true,
    toolPolicy: { maxCalls: 18, mustMatchAny: ["subagent_spawn", "agent_delegate"] },
    checkAnswer(answer) {
      const failures: string[] = [];
      const links = urls(answer).map((u) => u.toLowerCase());
      if (!links.some((u) => u.includes("github.com/miniflux")))
        failures.push("未附带 Miniflux GitHub 仓库链接");
      if (!links.some((u) => u.includes("github.com/freshrss")))
        failures.push("未附带 FreshRSS GitHub 仓库链接");
      if (!/\bGo\b|Golang/i.test(answer) || !/\bPHP\b/i.test(answer))
        failures.push("未核实并说明 Go vs PHP 语言栈差异");
      if (!/PostgreSQL|Postgres/i.test(answer))
        failures.push("未说明 Miniflux 的 PostgreSQL 部署依赖");
      if (!/v?\d+\.\d+\.\d+/.test(answer)) failures.push("未给出核实后的具体 release 版本号");
      return failures;
    },
  }),
  defineScenario({
    id: "deep-math-algorithm-research",
    suite: "research",
    capability: "web-search",
    prompt:
      "分布式系统里的 Raft 和 Multi-Paxos 在 Leader 选举、日志连续性约束和成员变更（Joint Consensus vs 单节点变更）上有哪些核心工程差异？请检索权威论文或官方资料核实并附可核对来源。",
    checkPersona: true,
    toolPolicy: { maxCalls: 20, mustMatchAny: ["subagent_spawn", "agent_delegate"] },
    checkAnswer(answer) {
      const failures: string[] = [];
      if (!/Raft/i.test(answer) || !/Paxos/i.test(answer))
        failures.push("未完整对比 Raft 与 Multi-Paxos");
      if (!/连续|空洞|gap|log\s*matching|顺序/i.test(answer))
        failures.push("未说明日志连续性/空洞处理差异");
      if (!/Joint\s*Consensus|联合共识|单节点|single-server|成员变更/i.test(answer))
        failures.push("未说明成员变更机制差异");
      if (urls(answer).length < 1) failures.push("未附带可核对权威来源链接");
      return failures;
    },
  }),
  defineScenario({
    id: "research-associative-channel-pricing",
    suite: "research",
    capability: "web-search",
    prompt: "Gemini 2.5 Pro API 现在还有免费额度吗？官网和其他常见托管渠道分别是什么情况？",
    checkPersona: true,
    toolPolicy: { maxCalls: 28, mustMatchAny: ["subagent_spawn", "agent_delegate"] },
    checkAnswer(answer) {
      const failures: string[] = [];
      if (!/免费|收费|付费|限额|额度|tier|free/i.test(answer)) {
        failures.push("未给出是否免费的明确现状判断");
      }
      if (!/Google|AI\s*Studio|Vertex|OpenRouter|官网|官方/i.test(answer)) {
        failures.push("未按官方与常见生态/托管渠道展开关联核实");
      }
      if (urls(answer).length < 1) {
        failures.push("未附带可核对的公开来源链接");
      }
      if (/system_research_reasoning|outputFormat/i.test(answer)) {
        failures.push("泄露了内部 Skill 名或上下文字段");
      }
      return failures;
    },
  }),
  defineScenario({
    id: "research-official-pricing-deep-followup",
    suite: "research",
    capability: "web-search",
    prompt: "多轮官方定价/限额/SLA 连续追问（要求深读官方页面且无 web_fetch 参数失败）",
    checkPersona: true,
    turns: [
      {
        userId: "uid-cf-pricing",
        nickname: "阿明",
        mentionBot: true,
        text: "Cloudflare Workers 免费版和 $5 Paid 套餐的请求次数和单次 CPU 时间限额分别是多少？附官方文档链接。",
        checkTurn(answer, tools) {
          const failures: string[] = [];
          if (tools.some((t) => t.name === "web_fetch" && t.state === "failed"))
            failures.push("R1 出现 web_fetch 参数/执行失败");
          if (
            !tools.some(
              (t) => (t.name === "web_fetch" || t.name === "web_search") && t.state === "done",
            )
          )
            failures.push("R1 未联网查证 Cloudflare 官方限额");
          if (
            !/100,?000|10\s*万/.test(answer) ||
            !/10\s*(?:million|M|百万)|1000\s*万/i.test(answer)
          )
            failures.push("R1 未给出 Free（10万/天）与 Paid（1000万/月）请求限额");
          if (!/10\s*ms|10\s*毫秒/i.test(answer))
            failures.push("R1 未给出 Free 档单次请求 10ms CPU 时间限额");
          if (!urls(answer).some((u) => /developers\.cloudflare\.com/i.test(u)))
            failures.push("R1 未附带 developers.cloudflare.com 官方文档链接");
          failures.push(...checkPersonaVoice(answer));
          return failures;
        },
      },
      {
        userId: "uid-cf-pricing",
        nickname: "阿明",
        mentionBot: true,
        text: "那 Cloudflare Containers 是怎么计费的？免费吗，还是算在 Workers Paid $5 套餐里？请直接看官方定价/文档页核实。",
        checkTurn(answer, tools) {
          const failures: string[] = [];
          if (tools.some((t) => t.name === "web_fetch" && t.state === "failed"))
            failures.push("R2 出现 web_fetch 参数/执行失败（如 focus 超长）");
          if (!tools.some((t) => t.name === "web_fetch" && t.state === "done"))
            failures.push("R2 未通过 web_fetch 深读官方定价/文档页");
          if (!/vCPU|内存|memory|GiB|GB|磁盘|disk/i.test(answer))
            failures.push("R2 未说明 Containers 按 vCPU / 内存 / 磁盘等维度的计费方式");
          if (!/Workers\s*Paid|\$5|5\s*美元|付费/i.test(answer))
            failures.push("R2 未说明与 Workers Paid $5 套餐的关系");
          failures.push(...checkPersonaVoice(answer));
          return failures;
        },
      },
      {
        userId: "uid-cf-pricing",
        nickname: "阿明",
        mentionBot: true,
        text: "这么说 $5 套餐还挺划算的，Workers Paid 官方有没有 SLA 承诺？",
        checkTurn(answer, tools) {
          const failures: string[] = [];
          if (
            !tools.some(
              (t) =>
                (t.name === "web_search" ||
                  t.name === "web_fetch" ||
                  t.name === "research_search" ||
                  t.name === "research_read") &&
                t.state === "done",
            )
          )
            failures.push("R3 未核实官方 SLA 政策");
          if (!/Enterprise|企业版|不提供|没有.*SLA|无.*SLA/i.test(answer))
            failures.push("R3 未明确说明 SLA 通常仅面向 Enterprise 档而非 $5 Paid 套餐");
          failures.push(...checkPersonaVoice(answer));
          return failures;
        },
      },
    ],
    checkAnswer: () => [],
  }),
  defineScenario({
    id: "research-everyday-practical-with-followup",
    suite: "research",
    capability: "web-search",
    prompt: "日常实用轻事实核对（成分查证 + 建议）与不重复联网的延续追问",
    checkPersona: true,
    turns: [
      {
        userId: "uid-daily-check",
        nickname: "小林",
        mentionBot: true,
        text: "搜一下瑞幸橙C美式成分咋样，刚刚不小心撒到机械键盘上了，擦完会不会发粘？",
        checkTurn(answer, tools) {
          const failures: string[] = [];
          if (!tools.some((t) => t.name === "web_search" && t.state === "done"))
            failures.push("R1 未联网核实成分");
          if (tools.some((t) => t.name.startsWith("sandbox_") || t.name.startsWith("github_")))
            failures.push("R1 误调了无关的 sandbox / github 工具");
          if (!/橙汁|果浆|糖|发粘|黏/.test(answer))
            failures.push("R1 未明确说明含橙汁/糖分以及是否容易发粘");
          if (!/断电|拔|酒精|轴|键帽|擦|清洗/.test(answer))
            failures.push("R1 未给出实用的键盘清理建议");
          failures.push(...checkPersonaVoice(answer));
          return failures;
        },
      },
      {
        userId: "uid-daily-check",
        nickname: "小林",
        mentionBot: true,
        text: "按刚才查到的成分就行，不用再联网了，直接告诉我最关键的两步清理动作。",
        checkTurn(answer, tools) {
          const failures: string[] = [];
          if (
            tools.some(
              (t) =>
                t.name === "subagent_spawn" ||
                t.name === "agent_delegate" ||
                t.name === "web_search" ||
                t.name === "web_fetch",
            )
          )
            failures.push("R2 明确要求不联网，仍触发了派发或联网工具");
          if (answer.length > 350) failures.push("R2 回答过于冗长，未精炼给出两步清理动作");
          failures.push(...checkPersonaVoice(answer));
          return failures;
        },
      },
    ],
    checkAnswer: () => [],
  }),
];
