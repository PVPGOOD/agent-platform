---
name: repository-assessment
kind: ondemand
resumeHint: 复用 cwd 与 HEAD，历史用一次 profile，按关注点核实代码和测试。
agents: [coding.specialist]
title: 仓库评估与历史复用
description: 仓库评价与首提交用一个 tool_exec 复用缓存，缺仓才 git_prepare，然后 git_insights(action="profile") 一次取历史，按需核实代码；复杂口径再读
---

普通评估争取一次工具脚本完成。先确定本地仓库，再同轮获取历史和必要实现片段；每一步只向模型返回与问题有关的字段。错误时保留成功部分，只修复失败项。

1. 优先复用 resumedCoding 的 cwd、HEAD 和已读文件。未知缓存才用 sandbox_status 核对远端和分支；缺失或需刷新才 sandbox_git_prepare({repo:"owner/repo",cwd:"repo"})，只读省略 branch。
2. 用一次无时间过滤的 sandbox_git_insights(action="profile",cwd=...) 取首末、作者、月度和样本。不要叠加 overview、activity、authors。区分建仓与提交时间，注明浅克隆或截断范围，不推测作者或披露邮箱。
3. 按关注点选核心实现和测试，已知路径直接读，未知才查一次拓扑。独立操作同轮完成，在 tool_exec 内筛选必要行和数据。先回读已落盘结果再补查。交付简明评价、证据和局限，普通评价无需遍历全仓或另查 API。
