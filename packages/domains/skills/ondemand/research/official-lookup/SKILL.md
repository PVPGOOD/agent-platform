---
name: official-lookup
kind: ondemand
agents: [research.agent]
resumeHint: 先定位官方入口，核对版本与有效时间，状态看实时页。
title: 文档、版本与服务现状
description: 需要核对版本、API 参数、公开价格或实时可用性
---

指定网址直接读取。否则先用 knowledge_search(kind="official") 查产品短名，命中官方专用工具优先按 scriptCall 调用。产品文档、变更日志与实时状态页分别支持不同结论。版本核对渠道、支持周期和发布日期；价格注明地区、单位和生效条件。无事故历史不能证明在线。

API、SDK、配置和接入问题优先读对应版本的官方 Docs。已知具体页面直接用 focus 核实。只有首页或栏目入口时，web_fetch 传 docsQuery（短标题、接口名或路径关键词，如“流式会话”或“mcp servers”），在 links 中选最相关的同源子页读正文。首页只有大类就先进相关栏目。目录、链接和摘要只用于定位。已读页面用 readContent 给出的参数回查，正文足够即结束。

如果还要核对具体做法，已知的教程与示例文件可同轮读取。比如插件开发，先从官网导航和官方模板定位清单、构建脚本、入口文件，再并发核对所需字段和命令。区分文档承诺、模板示例和源码实际行为，版本不同要标明。

导航不足时按需对文档根下的 llms.txt 或 sitemap.xml 使用 docsQuery。检查实际内容，HTTP 200 也可能返回首页。没有入口或仍有缺口时用 web_search(scope="docs",depth="quick")，已知官网则加 domains 限域。常驻文档不加新闻时间窗。预览不足回查已存片段。多产品对比统一版本及单位，再补缺失项。
