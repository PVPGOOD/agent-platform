# 中文、长上下文和多模态

- 中文综合与本土场景查 [SuperCLUE](https://www.superclueai.com/) 和[公开报告](https://github.com/CLUEbenchmark/SuperCLUE)，再看 [OpenCompass 语言榜](https://rank.opencompass.org.cn/leaderboard-llm-v2) 和[评测配置](https://github.com/open-compass/opencompass)。取同一月份、语言、场景及裁判。知识考试可补 [CMMLU](https://github.com/haonan-li/CMMLU)，它只支持相关学科判断。中文对话偏好看 Arena 的中文筛选是否可用。
- 长文理解查 [LongBench](https://github.com/THUDM/LongBench)，区分原版和 v2。多长度检索用 [RULER](https://github.com/NVIDIA/RULER)，超长输入可补 [InfiniteBench](https://github.com/OpenBMB/InfiniteBench)。对齐输入长度、任务和截断方式。标称上下文窗口和有效召回能力分开写。
- 图文推理查 [MMMU](https://mmmu-benchmark.github.io/)，核对子集、图像输入和评分。补 [OpenCompass 多模态](https://rank.opencompass.org.cn/leaderboard-multimodal) 或 [Open VLM](https://huggingface.co/spaces/opencompass/open_vlm_leaderboard)，确认相同数据和评测脚本，不能重复计作独立验证。
- 图文对话偏好查 [Arena Vision](https://arena.ai/leaderboard/chat/vision)。偏好票不能替代 OCR 正确率，理解图片也不能证明生图质量。

网页只返回动态壳时改查发布方的报告、表格或项目记录。仅有协议或题库时只用于解释方法，不能列为已取得的成绩。
