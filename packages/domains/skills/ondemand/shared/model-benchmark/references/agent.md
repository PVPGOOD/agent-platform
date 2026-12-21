# 工具调用、长任务与交互代理

按失败类型查一项主指标和一项补充指标。分开记录模型、代理框架、可用工具、状态环境、步数和重试预算。

- 函数签名、选工具、并行与多轮调用用 [Berkeley BFCL](https://gorilla.cs.berkeley.edu/leaderboard.html)。看榜单版本和具体子列，区分调用正确、应当拒调与真实任务完成。
- 用户对话、业务规则和工具状态用 [τ-bench](https://taubench.com/) 与[维护仓库](https://github.com/sierra-research/tau2-bench)。分清版本、业务域、用户模拟器，以及 pass@k 至少成功一次和 pass^k 连续成功的区别。
- 网页多步操作用 [WebArena](https://webarena.dev/) 和[项目](https://github.com/web-arena-x/webarena)。记录站点环境、文本或视觉观察、动作与预算。
- 桌面操作用 [OSWorld](https://osworld-v1.xlang.ai/) 和[项目](https://github.com/xlang-ai/OSWorld)。核对环境版本、步数、截图或可访问性树、辅助程序。
- 跨来源调研与工具协作用 [GAIA](https://huggingface.co/spaces/gaia-benchmark/leaderboard)。核对难度、数据划分、检索与文件工具，确认是完整系统还是单模型。

例：对“谁更适合客服 Agent”，先看同业务域交互成功率，再查函数调用子项。若只有 BFCL，明确缺少业务规则执行证据。
