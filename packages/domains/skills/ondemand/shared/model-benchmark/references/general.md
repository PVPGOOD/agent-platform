# 综合、专业推理与使用体验

| 要回答的问题 | 优先查 | 取证方法 |
|---|---|---|
| 综合能力、延迟、吞吐和成本 | [Artificial Analysis](https://artificialanalysis.ai/leaderboards/models) | 先找各自的单模型页和推理档位，再用 Release Comparison 复核。先读表头和指数版本，再找同一行两个值。不能拼接高档精度和低档速度。 |
| 哪个回答更受欢迎 | [Arena Text](https://arena.ai/leaderboard/chat/text) | 核对赛道、语言、截止日、票数及置信区间。只说明偏好，避免把 Elo 类分数解释成准确率。 |
| 新题和学科推理 | [LiveBench](https://livebench.ai/) · [项目](https://github.com/LiveBench/LiveBench) | 选择相同题目时间段和类别，旧批次与新批次分列。 |
| 高难度跨学科问答 | [Humanity’s Last Exam](https://lastexam.ai/) · [Scale 公布结果](https://labs.scale.com/leaderboard/humanitys_last_exam) | 看是否允许搜索、工具、多模态和额外采样。同一题集的两份转载只算一组证据。 |
| 抽象归纳与成本约束 | [ARC Prize](https://arcprize.org/leaderboard) | 锁定同一代题集、公开或私有测试集、每题尝试次数与预算，区分系统和单模型。 |
| 多维评估方法与场景复核 | [Stanford HELM](https://crfm.stanford.edu/helm/capabilities/latest/) | 找具体场景的运行配置、提示与指标，记录实际版本，不能只写 latest。 |

价格按厂商计费页统一为每百万 token 的输入、缓存、输出或单任务成本。给定负载才估算总账。相同任务的用时、首 token 延迟和输出吞吐不能互换。回答“写代码哪个好”时综合榜只作背景，必须再看编程证据。
