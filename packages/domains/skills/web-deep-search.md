---
name: web-deep-search
kind: ondemand
title: 联网检索与信源交叉验证
description: 需要多路联网搜索、新闻速览、维基百科或网页原文核实时读取
---

1. 科技/国际新闻速览优先 1 次 `info_digest`；百科概念优先 1 次 `wiki_lookup`。
2. 实时核查首轮并发 2 个互补关键词的 `web_search`，避免同义重复；拿到官方链接后最多 `web_fetch` 1–2 篇原文。
3. 遇到 403/404/429 连续失败立即停止抓网页，改用已有摘要总结并如实标注未确认缺口。
