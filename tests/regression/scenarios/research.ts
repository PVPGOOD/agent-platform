import { defineScenario, type Scenario } from "../scenario.js";
import { urls, repositoryResearch, checkPersonaVoice } from "./checks.js";

export const research: readonly Scenario[] = [
  {
    ...repositoryResearch,
    id: "github-project-research-plan",
    version: 2,
    prompt:
      "想找两个开源的、可以自己部署的 RSS 阅读器，一个偏轻量，一个适合多用户。它们的维护情况和部署要求差在哪里？给我原项目链接。",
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
          if (!tools.some((t) => t.name === "subagent_spawn" && t.state === "done"))
            failures.push("R1 未通过 subagent_spawn 派发子 Agent");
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
                t.name === "subagent_spawn" || t.name === "web_search" || t.name === "web_fetch",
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
    prompt:
      "帮我深度调研一下：DeepSeek 最新开源大模型（如 DeepSeek-V3.2 / V3-0324 / R1）本地私有化部署时，vLLM 或 SGLang 官方文档建议什么样的 GPU、显存与量化精度（FP8 / BF16 / FP4）配置？分别给官方来源链接。",
    checkPersona: true,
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
    id: "research-associative-channel-pricing",
    suite: "research",
    prompt: "Gemini 2.5 Pro API 现在还有免费额度吗？官网和其他常见托管渠道分别是什么情况？",
    checkPersona: true,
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
];
