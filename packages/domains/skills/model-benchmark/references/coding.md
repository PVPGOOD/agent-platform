# 编程与软件工程

分别用单个型号限定站点检索本型号成绩，记录测试配置后再匹配同榜条目。优先匹配用户的真实工作，未指定编程类型时先看仓库修复，再用算法或终端任务补充。查近期型号先确认榜单最后更新和参评名单。

- 修真实仓库问题用 [SWE-bench](https://www.swebench.com/) 和 [多语言赛道](https://www.swebench.com/multilingual.html)。确认 Verified、Lite、Full 或 Multilingual，读 resolved、样本数、代理名、重试与工具。另有 [Scale SWE-Bench Pro](https://labs.scale.com/leaderboard/swe_bench_pro)，题集不同，不能把百分比排在同一列。
- 终端长任务用 [Terminal-Bench](https://www.tbench.ai/leaderboard/terminal-bench/2.0)。同时读取 Agent 和 Model 两列，同一模型配不同代理可能有多行。对齐版本、尝试次数、资源与 agent 后才归因模型。
- 竞赛编程用 [LiveCodeBench](https://livecodebench.github.io/) 和[项目协议](https://github.com/LiveCodeBench/LiveCodeBench)。锁定题目日期段、难度、生成或执行任务和 pass@k。函数正确性可补 [EvalPlus](https://evalplus.github.io/)，区分基础测试与增强测试。
- 多语言编辑补 [Aider Polyglot](https://aider.chat/docs/leaderboards/)。记录编辑格式、尝试次数与成本。老榜缺新型号时只能说明覆盖有限。

例：甲搭配代理 X 的仓库解决率高于乙搭配代理 Y，只能比较这两套组合。缺同框架对照时给出条件化建议，不把综合榜、网页视觉偏好或厂商单方成绩包装成仓库修复能力。
