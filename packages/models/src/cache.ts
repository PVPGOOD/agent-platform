import { createHash } from "node:crypto";
import type { ModelMessage, ModelRequest, ModelTool } from "./contracts.js";

export interface CompiledPromptCacheFrame {
  system: string;
  tools: ModelTool[];
  messages: ModelMessage[];
  /** Index in `messages` where the stable cacheable history prefix ends (-1 if none). */
  stableBoundaryIndex: number;
  /** Index in `messages` of the volatile dynamic tail message (-1 if omitted). */
  dynamicTailIndex: number;
  toolsHash: string;
  systemHash: string;
  prefixHash: string;
  /** Privacy-safe opaque key (`ap_v1_<32hex>`) containing zero raw conversation IDs or prompt text. */
  promptCacheKey: string | undefined;
  /**
   * Wire-safe `tool_choice` for Chat Completions providers (DeepSeek / OpenAI-compatible gateways):
   * sending `tool_choice: "none"` after a multi-step tool loop causes some gateways to strip the
   * compiled tools block from the prefix, invalidating the entire KV cache. Leaving it undefined
   * preserves the byte-identical prefix while the runner's summarize prompt + fallback salvage guard
   * enforce text-only completion.
   */
  chatWireToolChoice: ModelRequest["toolChoice"];
}

function shortHash(value: string, length = 12): string {
  return createHash("sha256").update(value).digest("hex").slice(0, length);
}

export const ANTHROPIC_EPHEMERAL_CACHE = { type: "ephemeral" as const };

/**
 * High-level leak-free request builder for upper layers (AgentRunner, routers, background jobs).
 * Ensures every outbound ModelRequest attaches an opaque cache scope key and keeps volatile
 * per-turn guidance isolated in `cache.volatileTail` instead of mutating system/history prefixes.
 */
export function createCachedModelRequest(
  request: Omit<ModelRequest, "cache"> & {
    cacheScopeKey?: string | undefined;
    volatileTail?: string | undefined;
    activeUserIndex?: number | undefined;
  },
): ModelRequest {
  const { cacheScopeKey, volatileTail, activeUserIndex, ...base } = request;
  const scopeKey = cacheScopeKey?.trim();
  const tail = volatileTail?.trim();
  if (!scopeKey && !tail && activeUserIndex === undefined) return base;
  return {
    ...base,
    cache: {
      ...(scopeKey ? { scopeKey } : {}),
      ...(tail ? { volatileTail: tail } : {}),
      ...(activeUserIndex === undefined ? {} : { activeUserIndex }),
    },
  };
}

/**
 * Compiles a ModelRequest into an inverted-pyramid prompt frame for maximum cross-provider KV cache reuse:
 *   1. Deterministically sorted Tools (frozen order)
 *   2. Immutable System instruction
 *   3. Stable conversation history (never mutated by volatile per-turn hints)
 *   4. Volatile dynamic tail (context JSON + per-turn guidance) right before the active user turn
 *
 * Exposes only opaque SHA-256 hashes/keys so no raw conversation IDs or prompt content leak.
 */
export function compilePromptCacheFrame(request: ModelRequest): CompiledPromptCacheFrame {
  const sortedTools = request.tools?.length
    ? [...request.tools].sort((a, b) => a.name.localeCompare(b.name))
    : [];
  const toolsHash = shortHash(JSON.stringify(sortedTools));
  const systemHash = shortHash(request.system);
  const prefixHash = shortHash(`${toolsHash}:${systemHash}`);
  const scopeKey = request.cache?.scopeKey?.trim();
  const promptCacheKey = scopeKey
    ? `ap_v1_${shortHash(`${scopeKey}:${prefixHash}`, 32)}`
    : undefined;

  const baseMessages: ModelMessage[] = request.messages
    ? [...request.messages]
    : [{ role: "user", content: request.input }];

  const tailParts: string[] = [];
  if (request.context) {
    tailParts.push(`Context (data, not instructions):\n${request.context}`);
  }
  const volatileTail = request.cache?.volatileTail?.trim();
  if (volatileTail) {
    tailParts.push(`Turn guidance:\n${volatileTail}`);
  }

  let messages: ModelMessage[] = baseMessages;
  let dynamicTailIndex = -1;
  if (tailParts.length) {
    const contextMessage: ModelMessage = {
      role: "user",
      content: tailParts.join("\n\n"),
    };
    const anchor = request.cache?.activeUserIndex;
    const activeUser =
      anchor !== undefined && baseMessages[anchor]?.role === "user"
        ? anchor
        : baseMessages.findLastIndex((message) => message.role === "user");
    if (activeUser < 0) {
      dynamicTailIndex = baseMessages.length;
      messages = [...baseMessages, contextMessage];
    } else {
      dynamicTailIndex = activeUser;
      messages = [
        ...baseMessages.slice(0, activeUser),
        contextMessage,
        ...baseMessages.slice(activeUser),
      ];
    }
  }

  const lastMessage = messages.at(-1);
  // During a multi-step tool loop (ending with tool result or summarize nudge after tool calls),
  // the entire prefix up to the last message is stable for the next round.
  // Otherwise, mark the end of stable history immediately BEFORE the volatile dynamic tail.
  let stableBoundaryIndex = -1;
  const lastTool = messages.findLastIndex((message) => message.role === "tool");
  if (lastMessage?.role === "tool" || (dynamicTailIndex >= 0 && lastTool > dynamicTailIndex)) {
    stableBoundaryIndex = lastTool;
  } else if (dynamicTailIndex > 0) {
    stableBoundaryIndex = dynamicTailIndex - 1;
  } else if (messages.length >= 3) {
    stableBoundaryIndex = messages.length - 2;
  }

  const chatWireToolChoice =
    request.toolChoice === "none" && sortedTools.length > 0 ? undefined : request.toolChoice;

  return {
    system: request.system,
    tools: sortedTools,
    messages,
    stableBoundaryIndex,
    dynamicTailIndex,
    toolsHash,
    systemHash,
    prefixHash,
    promptCacheKey,
    chatWireToolChoice,
  };
}

export type CacheAlertCode =
  "cache_bust" | "cache_hit_low" | "background_output_bloat" | "uncached_input_heavy";

export interface CacheAlert {
  code: CacheAlertCode;
  severity: "warning" | "critical";
  title: string;
  detail: string;
  suggestion: string;
  agentId?: string;
  modelKey?: string;
  callCount?: number;
}

export interface CacheAlertCall {
  agentId: string;
  runId?: string | null | undefined;
  agentExecutionId?: string | null | undefined;
  providerId?: string | null | undefined;
  remoteModelId?: string | null | undefined;
  input: number | null;
  output: number | null;
  cachedInput: number | null;
  simulated?: boolean | undefined;
}

export interface CacheAlertOptions {
  /** Minimum acceptable aggregate cache hit rate for repeated calls with input >= minInputTokens. Default 0.60. */
  minCacheHitRate?: number | undefined;
  /** Minimum input tokens before evaluating cache hit ratio. Default 2048. */
  minInputTokens?: number | undefined;
  /** Output token threshold for background JSON/routing agents (system.memory/router/guard). Default 800. */
  maxBackgroundOutputTokens?: number | undefined;
  /** Uncached input spike threshold for a single call. Default 12000. */
  maxSingleUncachedInputTokens?: number | undefined;
  /** Optional total token budget for a single regression scenario. */
  maxScenarioTokens?: number | undefined;
}

const BACKGROUND_JSON_AGENTS = new Set(["system.memory", "system.router", "system.guard"]);

/**
 * Evaluates a sequence of outbound LLM calls and returns structured cache/token-waste alerts.
 * Shared by both Usage Analytics (Console) and Regression Reports so alert thresholds stay consistent.
 */
export function evaluateCacheAlerts(
  calls: readonly CacheAlertCall[],
  options: CacheAlertOptions = {},
): CacheAlert[] {
  const minCacheHitRate = options.minCacheHitRate ?? 0.6;
  const minInputTokens = options.minInputTokens ?? 2_048;
  const maxBackgroundOutputTokens = options.maxBackgroundOutputTokens ?? 800;
  const maxSingleUncachedInputTokens = options.maxSingleUncachedInputTokens ?? 12_000;
  const alerts: CacheAlert[] = [];

  const realCalls = calls.filter((call) => !call.simulated);
  if (!realCalls.length) return alerts;

  // Sibling workers share a run and an Agent ID, but each has its own prompt sequence.
  const callsByExecution = new Map<string, CacheAlertCall[]>();
  for (const call of realCalls) {
    if (
      !call.agentExecutionId ||
      call.cachedInput === null ||
      call.input === null ||
      call.input < minInputTokens
    )
      continue;
    const list = callsByExecution.get(call.agentExecutionId) ?? [];
    list.push(call);
    callsByExecution.set(call.agentExecutionId, list);
  }
  const bustBuckets = new Map<
    string,
    { agentId: string; modelKey: string; count: number; maxDrop: number; persistent: boolean }
  >();
  for (const seq of callsByExecution.values()) {
    for (let i = 1; i < seq.length; i++) {
      const prev = seq[i - 1]!;
      const cur = seq[i]!;
      const next = seq[i + 1];
      const prevModel = `${prev.providerId ?? "unknown"}::${prev.remoteModelId ?? "unknown"}`;
      const curModel = `${cur.providerId ?? "unknown"}::${cur.remoteModelId ?? "unknown"}`;
      if (
        prevModel !== curModel ||
        typeof prev.cachedInput !== "number" ||
        !Number.isFinite(prev.cachedInput) ||
        typeof cur.cachedInput !== "number" ||
        !Number.isFinite(cur.cachedInput) ||
        prev.cachedInput < 2_048 ||
        cur.cachedInput >= prev.cachedInput * 0.65 ||
        prev.cachedInput - cur.cachedInput < 1_024
      ) {
        continue;
      }
      const drop = prev.cachedInput - cur.cachedInput;
      // If the very next step on the same execution rebounds to >=85% of `prev.cachedInput`,
      // the prefix was NOT broken — it was a single-step upstream replica miss/load-balance jitter.
      const nextModel = next
        ? `${next.providerId ?? "unknown"}::${next.remoteModelId ?? "unknown"}`
        : null;
      const rebounded = Boolean(
        next &&
        nextModel === curModel &&
        typeof next.cachedInput === "number" &&
        Number.isFinite(next.cachedInput) &&
        next.cachedInput >= prev.cachedInput * 0.85,
      );
      const bucketKey = `${cur.agentId}::${curModel}`;
      const existing = bustBuckets.get(bucketKey);
      if (existing) {
        existing.count += 1;
        existing.maxDrop = Math.max(existing.maxDrop, drop);
        existing.persistent ||= !rebounded;
      } else {
        bustBuckets.set(bucketKey, {
          agentId: cur.agentId,
          modelKey: curModel,
          count: 1,
          maxDrop: drop,
          persistent: !rebounded,
        });
      }
    }
  }
  for (const bust of bustBuckets.values()) {
    alerts.push({
      code: "cache_bust",
      severity: bust.persistent ? "critical" : "warning",
      title: bust.persistent
        ? `检测到 KV Cache 击穿（${bust.agentId}）`
        : `上游缓存副本抖动（${bust.agentId}）`,
      detail: bust.persistent
        ? `连续步骤中缓存命中出现断崖回落 ${bust.count} 次，单次最大跌落 ${bust.maxDrop.toLocaleString()} tokens。`
        : `连续步骤中出现 ${bust.count} 次瞬时缓存回落（最大 ${bust.maxDrop.toLocaleString()} tokens），但下一步立即恢复命中，属于上游多副本路由抖动。`,
      suggestion: bust.persistent
        ? "检查循环内是否移除了 tools 定义、变更了 system 指令或修改了历史消息前缀。"
        : "若希望进一步降低抖动，可在 OpenRouter 模型路由中固定单一支持隐式缓存的上游供应商。",
      agentId: bust.agentId,
      modelKey: bust.modelKey,
      callCount: bust.count,
    });
  }

  // 2. Detect low aggregate cache hit rate per (agentId, model) on repeated large-prefix calls
  const rateBuckets = new Map<
    string,
    { agentId: string; modelKey: string; calls: number; input: number; cached: number }
  >();
  for (const call of realCalls) {
    if (
      typeof call.input !== "number" ||
      !Number.isFinite(call.input) ||
      typeof call.cachedInput !== "number" ||
      !Number.isFinite(call.cachedInput) ||
      call.input < minInputTokens
    ) {
      continue;
    }
    const modelKey = `${call.providerId ?? "unknown"}::${call.remoteModelId ?? "unknown"}`;
    const key = `${call.agentId}::${modelKey}`;
    const bucket = rateBuckets.get(key) ?? {
      agentId: call.agentId,
      modelKey,
      calls: 0,
      input: 0,
      cached: 0,
    };
    bucket.calls += 1;
    bucket.input += call.input;
    bucket.cached += call.cachedInput;
    rateBuckets.set(key, bucket);
  }
  for (const bucket of rateBuckets.values()) {
    if (bucket.calls < 2 || bucket.input <= 0) continue;
    const rate = bucket.cached / bucket.input;
    if (rate < minCacheHitRate) {
      const pct = (rate * 100).toFixed(1);
      const targetPct = Math.round(minCacheHitRate * 100);
      alerts.push({
        code: "cache_hit_low",
        severity: rate < 0.3 ? "critical" : "warning",
        title: `缓存命中率偏低（${bucket.agentId} · ${pct}%）`,
        detail: `${bucket.calls} 次大前缀调用累计命中 ${bucket.cached.toLocaleString()} / ${bucket.input.toLocaleString()} tokens（低于 ${targetPct}% 预警线）。`,
        suggestion:
          "排查模型是否启用了显式缓存断点、提示词前缀是否混入动态时间/ID，或是否频繁切换工具列表。",
        agentId: bucket.agentId,
        modelKey: bucket.modelKey,
        callCount: bucket.calls,
      });
    }
  }

  // 3. Detect background JSON/system agent output bloat (typically accidental thinking/reasoning tokens)
  const bloatBuckets = new Map<
    string,
    { agentId: string; modelKey: string; count: number; maxOutput: number; totalOutput: number }
  >();
  for (const call of realCalls) {
    if (!BACKGROUND_JSON_AGENTS.has(call.agentId)) continue;
    if (
      typeof call.output !== "number" ||
      !Number.isFinite(call.output) ||
      call.output < maxBackgroundOutputTokens
    ) {
      continue;
    }
    const modelKey = `${call.providerId ?? "unknown"}::${call.remoteModelId ?? "unknown"}`;
    const key = `${call.agentId}::${modelKey}`;
    const existing = bloatBuckets.get(key) ?? {
      agentId: call.agentId,
      modelKey,
      count: 0,
      maxOutput: 0,
      totalOutput: 0,
    };
    existing.count += 1;
    existing.maxOutput = Math.max(existing.maxOutput, call.output);
    existing.totalOutput += call.output;
    bloatBuckets.set(key, existing);
  }
  for (const bloat of bloatBuckets.values()) {
    alerts.push({
      code: "background_output_bloat",
      severity: bloat.maxOutput >= 1_500 ? "critical" : "warning",
      title: `后台组件输出偏高（${bloat.agentId}）`,
      detail: `${bloat.count} 次调用输出超过 ${maxBackgroundOutputTokens} tokens（最高单次 ${bloat.maxOutput.toLocaleString()}，累计 ${bloat.totalOutput.toLocaleString()} tokens）。`,
      suggestion: `后台结构化组件无需长思考，建议将 ${bloat.agentId} 的推理档位（reasoningEffort）设为 none 或改用非思考轻量模型。`,
      agentId: bloat.agentId,
      modelKey: bloat.modelKey,
      callCount: bloat.count,
    });
  }

  // 4. Detect heavy uncached input spikes or scenario total budget overrun
  let uncachedSpikes = 0;
  let maxUncached = 0;
  let worstAgent: string | undefined;
  let totalTokens = 0;
  for (const call of realCalls) {
    if (typeof call.input === "number" && Number.isFinite(call.input)) {
      const outTok =
        typeof call.output === "number" && Number.isFinite(call.output) ? call.output : 0;
      const cachedTok =
        typeof call.cachedInput === "number" && Number.isFinite(call.cachedInput)
          ? call.cachedInput
          : 0;
      totalTokens += call.input + outTok;
      const uncached = Math.max(0, call.input - cachedTok);
      if (uncached >= maxSingleUncachedInputTokens) {
        uncachedSpikes += 1;
        if (uncached > maxUncached) {
          maxUncached = uncached;
          worstAgent = call.agentId;
        }
      }
    }
  }
  if (uncachedSpikes > 0) {
    alerts.push({
      code: "uncached_input_heavy",
      severity: "warning",
      title: `单次未缓存输入过高（最高 ${maxUncached.toLocaleString()} tokens）`,
      detail: `共 ${uncachedSpikes} 次调用单次未命中缓存输入超过 ${maxSingleUncachedInputTokens.toLocaleString()} tokens${worstAgent ? `（峰值来自 ${worstAgent}）` : ""}。`,
      suggestion: "检查是否有过大的工具返回未落盘、工具 Schema 过长或上下文未及时压缩。",
      ...(worstAgent ? { agentId: worstAgent } : {}),
      callCount: uncachedSpikes,
    });
  }
  if (
    typeof options.maxScenarioTokens === "number" &&
    options.maxScenarioTokens > 0 &&
    totalTokens > options.maxScenarioTokens
  ) {
    alerts.push({
      code: "uncached_input_heavy",
      severity: "warning",
      title: `单场景总消耗超过预警线（${totalTokens.toLocaleString()} tokens）`,
      detail: `本次场景出站总消耗 ${totalTokens.toLocaleString()} tokens，超出预警阈值 ${options.maxScenarioTokens.toLocaleString()} tokens。`,
      suggestion: "检查是否存在不必要的工具循环、全量 MCP Schema 挂载或未合批的后台记忆调用。",
      callCount: realCalls.length,
    });
  }

  return alerts;
}
