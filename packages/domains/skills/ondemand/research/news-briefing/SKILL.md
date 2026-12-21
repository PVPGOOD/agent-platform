---
name: news-briefing
kind: ondemand
agents: [research.agent]
resumeHint: 速览一次 info_digest，合并转载，具体事件按时间窗定向查原始报道。
title: 资讯速览与事件核验
description: 科技、国际新闻、区域事件与时间线
---

综合速览只需一次聚合。返回 preview 已含标题、摘要、日期、链接，直接从中选取，勿按多个频道重复请求。综合速览直接用 tool_call 调 info_digest。科技综合 category="all"，国际用 "world"，另可选 ai、papers、engineering、official_blogs、security。timeRange 仅 24h、7d、30d。根据交付量取 5–8 条候选，筛选 2–4 件独立事件。保留每条的发布时间、原链接和具体影响。摘要足够就结束，不遍历分类或抓取每篇正文。

指定主题先 info_search 查关键词；具体地区、突发或聚合不足用 web_search(scope="news",depth="quick",timeRange="7d")，使用用户要求的时间窗。区分报道、事件发生和更新日期。无日期、超窗或过期缓存不能证明最新。多个引擎或转载同稿算一条线索。深研才核对当事机构原文和独立报道，冲突并列，时间线注明时区。
