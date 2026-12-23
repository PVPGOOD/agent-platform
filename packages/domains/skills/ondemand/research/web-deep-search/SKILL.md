---
name: web-deep-search
kind: ondemand
agents: [research.agent]
title: 多源工具选型、信源权威阶梯与止损细则
description: 需要多源资讯聚合、维基百科核对、大结果落盘检索或处理反爬/时区对齐细节时按需读取
---

# 多源工具选型、信源权威阶梯与止损细则

配合内置的关联推理与多跳检索规范，在复杂多源场景下精准挑选工具与把控信源质量：

## 信源权威阶梯（冲突时高阶覆盖低阶）

1. **一手官方源**：官方发布说明/Changelog、官方定价/状态页、官方博客复盘、论文原文、GitHub 官方仓库、RFC/标准文档、官方包注册表。
2. **高信誉媒体与技术社区**：主流通讯社、权威工程博客、核心维护者讨论、近期实测帖。
3. **二次转述/百科/问答**：仅用于快速定位线索，关键数字、版本号与时间点必须尽量回溯到一手源核实。

## 工具选型与止损细则

1. **按场景选工具**：
   - 技术概念、API、SDK 与接入 → 浅搜确认名称和归属后，按 `official-lookup` 定位对应版本的官方 Docs。需要核对实现或示例时，同轮查官方仓库的对应文件。遇到兼容性争议，再对照版本记录、维护者讨论或可复现实测。
   - 科技/国际近期要闻速览 → 优先 1 次 `info_digest`，缺细节再补定向 `web_search`；
   - 稳定百科/概念定义 → 优先 1 次 `wiki_lookup`；
   - 开放事实、时效状态 → 有明确的一手入口就先 `web_fetch`；未知入口做一次定向 `web_search`，清楚官方域名时可限域。
2. **精准抓原文与落盘复用**：从最相关的一手页面开始。用 `focus` 核实单个细节；返回的短摘录已足够时直接交付。仅在证据不足、冲突或用户要求多来源时读其他页面。已落盘且字段已知时直接 `artifact_read`，仅在不知道位置时用 `artifact_grep`。
3. **止损与时区对齐**：
   - `403 / 404 / 429` 或登录墙：跳过该入口，找同一机构的可访问正文或其他一手来源，标注仍未核实的缺口。
   - 严格核对发布时间与当前基准时间（`Asia/Shanghai`），区分 UTC 与北京时间，不把旧闻当现状。

## 官方来源入口

以下入口用于定位；按问题选择最相关的机构与页面，引用实际读取的正文。

| 主题 | 优先入口 |
| --- | --- |
| 运行时、语言与平台 | [Node.js Releases](https://nodejs.org/en/about/previous-releases)、[Python 文档](https://docs.python.org/)、[Rust 文档](https://doc.rust-lang.org/)、[Microsoft Learn](https://learn.microsoft.com/)、[Kubernetes 文档](https://kubernetes.io/docs/) |
| Web 与互联网标准 | [WHATWG](https://spec.whatwg.org/)、[W3C Standards](https://www.w3.org/standards/)、[RFC Editor](https://www.rfc-editor.org/)、[ECMA 标准](https://ecma-international.org/publications-and-standards/standards/) |
| 包发布与版本 | [npm Registry](https://registry.npmjs.org/)、[PyPI](https://pypi.org/)、[Maven Central](https://central.sonatype.com/)、[NuGet](https://www.nuget.org/)、[crates.io](https://crates.io/) |
| 学术与公共数据 | [arXiv](https://arxiv.org/)、[PubMed](https://pubmed.ncbi.nlm.nih.gov/)、[World Bank Data](https://data.worldbank.org/)、[国家数据](https://data.stats.gov.cn/) |
| AI 模型、官方博客与技术解读（示例，不限于此） | [OpenAI News](https://openai.com/news/)、[Anthropic News/Eng](https://www.anthropic.com/engineering)、[Google DeepMind Blog](https://deepmind.google/blog/)、[Qwen Blog](https://qwen.ai/blog)、[Hugging Face Blog](https://huggingface.co/blog)、[Meta AI](https://ai.meta.com/blog/)、[Mistral News](https://mistral.ai/news)、[DeepSeek Docs](https://api-docs.deepseek.com/)、[DataCamp Blog](https://www.datacamp.com/blog)、[Coval Blog](https://www.coval.dev/blog) |
| 公共卫生与天气 | [WHO](https://www.who.int/)、[中国疾控中心](https://www.chinacdc.cn/)、[中国气象局](https://www.cma.gov.cn/)、[NOAA](https://www.noaa.gov/) |
| 法规与监管原文 | [国家法律法规数据库](https://flk.npc.gov.cn/)、[EUR-Lex](https://eur-lex.europa.eu/)、[Federal Register](https://www.federalregister.gov/) |
