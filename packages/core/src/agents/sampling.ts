import {
  TOOL_GROUPS,
  normalizeToolGroups,
  type AgentDefinition,
  type ToolGroup,
} from "@agent-platform/domains";
import type { ModelRouter, ReasoningEffort } from "@agent-platform/models";

export type SamplingTier = "casual" | "lookup" | "deep";
export type TurnMode = "direct" | "execute";

export interface TurnPlan {
  mode: TurnMode;
  toolGroups: ToolGroup[];
  reasoning: "low" | "high";
  parallelDig: boolean;
  tier: SamplingTier;
  temperature: number;
  reasoningEffort: ReasoningEffort;
  modelId: string;
  durationMs: number;
}

const ROUTER_SYSTEM = [
  "你是一个极速能力意图路由器。结合用户轻记忆卡片、最近对话和当前消息，只输出一行紧凑 JSON（不要输出解释、Markdown 代码块或多余文字）：",
  '{"mode":"direct"|"execute","groups":[],"reasoning":"low"|"high","parallelDig":false}',
  "规则：",
  '- mode="direct"：无需调用外部 MCP 工具即可直接作答（闲聊、情绪安慰、常识/语言/实用建议、猜谜反问、数学计算、记住某事、列出可用工具等）。此时 groups 必须为 []。',
  '- mode="execute"：需要查询或管理自身平台、外部实时资料、百科、资讯速览、图片核对、开源项目检索或仓库/代码分析。从可用工具组中按需多选最小集合放入 groups：',
  "  · platform：询问你自己或本平台的版本、更新、运行状态、当前或可用模型，查看或调整模型、思考强度与温度，或要求重新核实本人最新平台权限。常规发言人身份已在上下文中，直接回答。",
  "  · web：联网搜索、近期事件/新闻/游戏/产品动态、官网版本与定价核实、抓网页原文、识图比对。",
  "  · info_feeds：近期科技/AI/安全/国际要闻速览（info_digest）、科技社区/论文检索（info_search）、维基百科词条/作品剧情查询（wiki_lookup）。",
  "  · github：按功能搜索 GitHub 开源项目、查仓库详情/README/提交/Release/Issue。",
  "  · sandbox：本地 /workspace 仓库缓存分析、git 历史/最早提交、源码排错、代码结构/拓扑、脚本计算或文件读写。",
  '- reasoning：常规查询与速览选 "low"；代码排错、源码分析、复杂架构/多源深度对比或附件分析选 "high"。',
  "- parallelDig：仅当问题需拆成至少两路独立核实的多维深度调研（例如查多个开源项目对比、查某故障的起因+影响+恢复、或同时核实版本+部署硬件）时设为 true；常规单点查证、近期动态速览或本地仓库分析设为 false。",
].join("\n");

export function parseSamplingTier(raw: string): SamplingTier | null {
  const match = /\b(casual|lookup|deep)\b/i.exec(raw.trim());
  return match ? (match[1]!.toLowerCase() as SamplingTier) : null;
}

export function parseTurnPlan(
  raw: string,
  availableGroups: readonly ToolGroup[],
): {
  mode: TurnMode;
  toolGroups: ToolGroup[];
  reasoning: "low" | "high";
  parallelDig: boolean;
} | null {
  const cleaned = raw.trim().replace(/^```(?:json)?\s*|\s*```$/gi, "");
  const start = cleaned.indexOf("{");
  const end = cleaned.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  try {
    const parsed = JSON.parse(cleaned.slice(start, end + 1)) as {
      mode?: unknown;
      groups?: unknown;
      reasoning?: unknown;
      parallelDig?: unknown;
    };
    const mode: TurnMode =
      parsed.mode === "execute" ? "execute" : parsed.mode === "direct" ? "direct" : "direct";
    const allowed = new Set(availableGroups);
    const rawGroups = Array.isArray(parsed.groups)
      ? parsed.groups.filter(
          (g): g is ToolGroup =>
            typeof g === "string" &&
            (TOOL_GROUPS as readonly string[]).includes(g) &&
            allowed.has(g as ToolGroup),
        )
      : [];
    const toolGroups = mode === "execute" ? normalizeToolGroups(rawGroups) : [];
    const effectiveMode: TurnMode =
      mode === "execute" && toolGroups.length > 0 ? "execute" : "direct";
    const reasoning: "low" | "high" = parsed.reasoning === "high" ? "high" : "low";
    const parallelDig = effectiveMode === "execute" && parsed.parallelDig === true;
    return { mode: effectiveMode, toolGroups, reasoning, parallelDig };
  } catch {
    return null;
  }
}

/**
 * Lightweight LLM capability router (zero hardcoded regexes).
 * Decides whether a turn can be answered directly by the ATRI expression layer or needs
 * the persona-free execution layer with a minimal, progressively disclosed subset of MCP tool groups.
 */
export async function routeTurnPlan(
  router: ModelRouter,
  agent: Pick<AgentDefinition, "id" | "domain" | "purpose" | "temperature" | "reasoningEffort">,
  recentContext: readonly { role: "user" | "assistant"; content: string }[],
  currentMessage: string,
  lightMemoryCard: string,
  availableGroups: readonly ToolGroup[],
  hasAttachments: boolean,
  signal: AbortSignal,
): Promise<TurnPlan | null> {
  if (agent.domain !== "chat") return null;

  const first =
    router.options("scene", agent.id).find((c) => !c.provider.simulated) ??
    router.options("guard", agent.id).find((c) => !c.provider.simulated) ??
    router.options(agent.purpose, agent.id).find((c) => !c.provider.simulated);
  if (!first) return null;

  const started = performance.now();
  const timeout = AbortSignal.timeout(4_500);
  const combined = AbortSignal.any([signal, timeout]);
  const snippet = recentContext
    .slice(-4)
    .map(
      (m) =>
        `${m.role === "assistant" ? "ATRI" : "用户"}: ${m.content.replace(/\s+/g, " ").slice(0, 140)}`,
    )
    .join("\n");
  const prompt = [
    `[当前可用工具组] ${availableGroups.length ? availableGroups.join(", ") : "无"}`,
    lightMemoryCard ? `[用户轻记忆卡片]\n${lightMemoryCard}` : "",
    snippet ? `[最近主对话]\n${snippet}` : "",
    `[当前消息${hasAttachments ? "（含图片/文件附件）" : ""}]\n${currentMessage.slice(0, 500)}`,
    "请仅输出一行 JSON：",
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
        maxOutputTokens: 96,
        temperature: 0,
        reasoningEffort: "none",
      },
      combined,
    )) {
      if (event.type === "text_delta") text += event.text;
    }
    const plan = parseTurnPlan(text, availableGroups);
    if (!plan) return null;
    const tier: SamplingTier =
      plan.mode === "direct" ? "casual" : plan.reasoning === "high" ? "deep" : "lookup";
    const reasoningEffort: ReasoningEffort =
      agent.reasoningEffort ?? (plan.reasoning === "high" ? "high" : "low");
    const temperature =
      agent.temperature ?? (plan.mode === "direct" ? 0.75 : plan.reasoning === "high" ? 0.25 : 0.3);
    return {
      ...plan,
      tier,
      temperature,
      reasoningEffort,
      modelId: first.model.modelId,
      durationMs: Math.round(performance.now() - started),
    };
  } catch {
    return null;
  }
}
