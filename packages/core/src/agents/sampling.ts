import type { AgentDefinition } from "@agent-platform/domains";
import type { ModelRouter, ReasoningEffort } from "@agent-platform/models";

export type SamplingTier = "casual" | "lookup" | "deep";

export interface SamplingRouteResult {
  tier: SamplingTier;
  temperature: number;
  reasoningEffort: ReasoningEffort;
  modelId: string;
  durationMs: number;
  parallelWeb: boolean;
}

const TIER_PRESETS: Record<
  SamplingTier,
  { temperature: number; reasoningEffort: ReasoningEffort }
> = {
  // Non-thinking mode lets temperature take effect on DeepSeek for lively, warm casual chat.
  casual: { temperature: 1.05, reasoningEffort: "none" },
  lookup: { temperature: 0.75, reasoningEffort: "low" },
  deep: { temperature: 0.3, reasoningEffort: "high" },
};

const ROUTER_SYSTEM = [
  "你是一个极速对话语义分类器。结合最近几条上下文和当前用户消息，只输出以下标签之一（不要输出任何解释或标点）：",
  "- parallel_web：当前问题需要查公开网页原文，且可拆成至少两项应由不同原文、主体或口径独立核实的事实。不以主题或特定措辞作判断；版本与部署、政策内容与执行口径、事件原因与影响都只是例子。单点查证、资讯速览、候选项目发现或本地代码分析不选此项。",
  "- casual：仅限明确的纯情绪宣泄、撒娇求安慰、喊妈妈、打招呼、玩梗吐槽或纯表情（不含任何事实/身份/是非疑问）。",
  "- lookup：涉及核对人物身份（如「我是 A 还是 B」）、回忆过往记忆/画像、判断是非、日常实用建议、百科/资讯/版本/价格查询、跨轮追问。拿不准时优先归 lookup。",
  "- deep：代码排错、仓库源码或提交历史分析、架构设计、复杂数学计算、多源深度对比、图片/文件附件分析。",
].join("\n");

export function parseSamplingTier(raw: string): SamplingTier | null {
  const match = /\b(casual|lookup|deep)\b/i.exec(raw.trim());
  return match ? (match[1]!.toLowerCase() as SamplingTier) : null;
}

/**
 * Uses a fast non-thinking LLM turn (no hardcoded keyword regexes) to classify
 * the current conversation context into casual / lookup / deep, then maps it to
 * adaptive temperature and reasoningEffort.
 *
 * Skips the call when the Agent is not chat-domain or already has both explicit overrides.
 * Fails open (returns null) on timeout or provider error so main execution is never blocked.
 */
export async function routeAdaptiveSampling(
  router: ModelRouter,
  agent: Pick<AgentDefinition, "id" | "domain" | "purpose" | "temperature" | "reasoningEffort">,
  recentContext: readonly { role: "user" | "assistant"; content: string }[],
  currentMessage: string,
  hasAttachments: boolean,
  signal: AbortSignal,
): Promise<SamplingRouteResult | null> {
  if (agent.domain !== "chat") return null;
  if (agent.temperature !== undefined && agent.reasoningEffort !== undefined) return null;

  // Prefer a lightweight scene/guard model for low classification latency; fall back to the main model.
  const first =
    router.options("scene", agent.id).find((c) => !c.provider.simulated) ??
    router.options("guard", agent.id).find((c) => !c.provider.simulated) ??
    router.options(agent.purpose, agent.id).find((c) => !c.provider.simulated);
  if (!first) return null;

  const started = performance.now();
  const timeout = AbortSignal.timeout(3_000);
  const combined = AbortSignal.any([signal, timeout]);
  const snippet = recentContext
    .slice(-4)
    .map(
      (m) =>
        `${m.role === "assistant" ? "ATRI" : "群友"}: ${m.content.replace(/\s+/g, " ").slice(0, 140)}`,
    )
    .join("\n");
  const prompt = [
    snippet ? `[最近上下文]\n${snippet}` : "",
    `[当前消息${hasAttachments ? "（含图片/文件附件）" : ""}]\n${currentMessage.slice(0, 400)}`,
    "请仅输出标签（casual / lookup / deep / parallel_web）：",
  ]
    .filter(Boolean)
    .join("\n\n");

  try {
    let text = "";
    for await (const event of first.provider.stream(
      {
        modelId: first.model.remoteModelId ?? first.model.modelId,
        purpose: agent.purpose,
        system: ROUTER_SYSTEM,
        input: prompt,
        context: "",
        messages: [{ role: "user", content: prompt }],
        maxOutputTokens: 16,
        temperature: 0,
        reasoningEffort: "none",
      },
      combined,
    )) {
      if (event.type === "text_delta") text += event.text;
    }
    const parallelWeb = /\bparallel_web\b/i.test(text);
    const tier = parallelWeb ? "lookup" : parseSamplingTier(text);
    if (!tier) return null;
    const preset = TIER_PRESETS[tier];
    return {
      tier,
      temperature: agent.temperature ?? preset.temperature,
      reasoningEffort: agent.reasoningEffort ?? preset.reasoningEffort,
      modelId: first.model.modelId,
      durationMs: Math.round(performance.now() - started),
      parallelWeb,
    };
  } catch {
    return null;
  }
}
