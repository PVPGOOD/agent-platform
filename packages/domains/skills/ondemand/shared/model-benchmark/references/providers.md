# 型号、厂商与托管服务

先用用户原名分别查官方目录。系列页只用于找候选，点进具体模型页核对展示名、精确 ID、可用区域、快照和预览状态。平台别名只能据映射表还原。第三方托管要同时记录模型发布方和实际推理服务商。

| 来源 | 查法与易错点 |
|---|---|
| [OpenAI](https://developers.openai.com/api/docs/models) | 找型号详情、快照和支持的推理配置，产品订阅名不能代替 API 型号。 |
| [Google Gemini](https://ai.google.dev/gemini-api/docs/models) | 用 Model code 确认省略代际的简称。区分预览、稳定、动态别名、消费端模式。 |
| [Claude](https://platform.claude.com/docs/en/models/overview) | 记录具体系列、版本、思考设置与平台 ID。托管平台可使用不同标识。 |
| [Grok](https://docs.x.ai/docs/models) · [Mistral](https://docs.mistral.ai/models) | 核对系列后缀、推理与非推理版本，区分文本和专用模型。 |
| [DeepSeek](https://api-docs.deepseek.com/quick_start/pricing/) | 查看别名当前映射、思考模式和缓存价格。旧榜使用当时映射。 |
| [通义千问 API](https://www.alibabacloud.com/help/en/model-studio/models) · [Qwen 权重](https://huggingface.co/Qwen) | 对照区域、日期、基础版、指令版、参数量、量化与思考开关。 |
| [Kimi](https://platform.kimi.ai/docs/pricing/chat) · [GLM](https://docs.z.ai/guides/overview/overview) · [MiniMax](https://platform.minimax.io/docs/guides/models-intro) | 从产品页进入模型详情，核对国际站、国内站、快速版和编码套餐的适用条件。 |
| [Meta Llama](https://huggingface.co/meta-llama) | 用发布组织下的模型卡确认权重版本、变体和许可。延迟与收费另查部署方。 |

检索示例：对每个简称先搜对应官方域名加核心型号词。再分别用「正式名 + 测试名 + 站点域名」定位各自的成绩，最后核对表头与测试日期。只有搜索摘要提及、官方暂不可访问时，标为榜单展示名，保留未确认的映射。不要让用户重复提供能从目录核实的版本。
