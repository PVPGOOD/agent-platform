import { now } from "@agent-platform/protocol";
import { parseStreamingSegments, type AgentDefinition } from "@agent-platform/domains";
import type { ModelProvider, ModelRequest, ModelToolCall } from "@agent-platform/models";
import type { ExecutionNode } from "@agent-platform/store";
import { EXECUTION_GUARDRAILS, resolveMaxOutputCharacters } from "./execution-guardrails.js";
import type {
  AgentInput,
  ExecutionEnvironment,
  TraceSink,
  UsageContextMeta,
  UsageRecorder,
} from "./runner.js";

export class ExecutionBudgetError extends Error {}
export class OutputStartedError extends Error {}

const upstreamModelMissing = "OpenRouter 上游返回模型未找到（HTTP 404），请检查该模型的上游设置";

export function providerFailure(error: unknown): string {
  if (error instanceof Error) {
    if (error.message.includes("max_tokens length limit"))
      return "Provider output hit max_tokens length limit";
    if (error.message.includes("Provider completion was interrupted"))
      return "Provider completion was interrupted";
    if (error.message.includes("Incomplete tool call"))
      return "Provider emitted an incomplete tool call";
    if (error.message.includes("Model did not produce a complete answer"))
      return "Model did not produce a complete answer";
  }
  for (let depth = 0; depth < 4 && typeof error === "object" && error !== null; depth++) {
    const cause = error as { code?: string; status?: number; message?: string; cause?: unknown };
    switch (cause.code) {
      case "SELF_SIGNED_CERT_IN_CHAIN":
      case "DEPTH_ZERO_SELF_SIGNED_CERT":
      case "UNABLE_TO_VERIFY_LEAF_SIGNATURE":
      case "UNABLE_TO_GET_ISSUER_CERT_LOCALLY":
        return "TLS certificate verification failed; check the system certificate store";
      case "ECONNRESET":
      case "ETIMEDOUT":
      case "EPIPE":
      case "ENOTFOUND":
      case "EAI_AGAIN":
      case "UND_ERR_SOCKET":
      case "UND_ERR_BODY_TIMEOUT":
      case "UND_ERR_HEADERS_TIMEOUT":
      case "UND_ERR_CONNECT_TIMEOUT":
        return `Provider stream failed (${cause.code})`;
    }
    if (
      typeof cause.message === "string" &&
      /premature close|socket hang up|other side closed|terminated/i.test(cause.message)
    ) {
      const tag = /premature close|socket hang up|other side closed|terminated/i.exec(
        cause.message,
      )![0];
      return `Provider stream failed (${tag.toLowerCase()})`;
    }
    switch (cause.status) {
      case 400:
      case 422:
        return `Provider rejected the request parameters (HTTP ${cause.status})`;
      case 401:
      case 403:
        return `Provider rejected the API key or account permissions (HTTP ${cause.status})`;
      case 402:
        return "Provider balance or quota is insufficient (HTTP 402)";
      case 404:
        if (cause.code === "OPENROUTER_UPSTREAM_404") return upstreamModelMissing;
        return "Provider endpoint or model was not found (HTTP 404)";
      case 429:
        return "Provider rate limit or quota reached (HTTP 429)";
    }
    if (typeof cause.status === "number" && cause.status >= 500 && cause.status <= 599)
      return `Provider is temporarily unavailable (HTTP ${cause.status})`;
    error = cause.cause;
  }
  return "Provider stream failed; raw upstream errors are not exposed";
}

const TRANSIENT_MODEL_ERROR_RE =
  /temporarily unavailable|rate limit|\b(?:429|500|502|503|504|529)\b|overloaded|Provider stream failed|Provider completion was interrupted|Provider emitted an incomplete tool call|Model did not produce a complete answer|fetch failed|ECONNRESET|ETIMEDOUT|EAI_AGAIN|ENOTFOUND|UND_ERR_|socket hang up|premature close|other side closed|terminated|timed?\s*out/i;
const PERMANENT_MODEL_ERROR_RE =
  /TLS certificate|SELF_SIGNED|CERT_|invalid api key|unauthorized|forbidden|\b(?:400|401|403|404)\b/i;

export function isTransientModelError(errorMessage?: string): boolean {
  if (!errorMessage) return false;
  if (errorMessage === upstreamModelMissing) return true;
  if (PERMANENT_MODEL_ERROR_RE.test(errorMessage)) return false;
  return TRANSIENT_MODEL_ERROR_RE.test(errorMessage);
}

export async function sleepWithAbort(ms: number, signal: AbortSignal): Promise<void> {
  if (ms <= 0) return;
  signal.throwIfAborted();
  await new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason instanceof Error ? signal.reason : new Error("Aborted"));
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

export async function streamModelGeneration(params: {
  provider: ModelProvider;
  request: ModelRequest;
  node: ExecutionNode;
  agent: AgentDefinition;
  signal: AbortSignal;
  execution: ExecutionEnvironment | undefined;
  trace: TraceSink;
  onUsage?: UsageRecorder | undefined;
  usageMeta?: UsageContextMeta | undefined;
  onSegment?: ((segment: string) => void) | undefined;
  hasPendingMidRunUpdates?: (() => boolean) | undefined;
  workerContext?: AgentInput["workerContext"] | undefined;
}): Promise<{
  text: string;
  calls: ModelToolCall[];
  deliveredSegments: number;
  totalTokens: number;
}> {
  const {
    provider,
    request,
    node,
    agent,
    signal,
    execution,
    trace,
    onUsage,
    usageMeta,
    onSegment,
    hasPendingMidRunUpdates,
    workerContext,
  } = params;
  const started = performance.now();
  let text = "";
  let thinking = "";
  let thinkingTruncated = false;
  const calls: ModelToolCall[] = [];
  let completed = false;
  let outputTokens = 0;
  let lastSave = 0;
  let deliveredSegments = 0;
  const segmentConfig = agent.responseSegment?.enabled ? agent.responseSegment : undefined;
  const snapshot = () => {
    const parsed = segmentConfig ? parseStreamingSegments(text, segmentConfig) : null;
    return {
      text,
      ...(thinking ? { thinking } : {}),
      ...(thinkingTruncated ? { thinkingTruncated: true } : {}),
      ...(parsed
        ? {
            segments: parsed.completed,
            ...(parsed.currentText ? { segmentCurrent: parsed.currentText } : {}),
            segmentPending: parsed.pending,
            ...(parsed.fallbackText ? { segmentFallback: parsed.fallbackText } : {}),
            segmentSplit: segmentConfig!.splitDeliveries,
          }
        : {}),
      toolCalls: [...calls],
    };
  };
  try {
    for await (const event of provider.stream(request, signal)) {
      signal.throwIfAborted();
      if (completed) throw new Error("Model emitted events after end");
      let segmentClosedNow = false;
      if (event.type === "text_delta") {
        text += event.text;
        if (segmentConfig && onSegment) {
          const parsed = parseStreamingSegments(text, segmentConfig);
          while (parsed.completed.length > deliveredSegments) {
            if (deliveredSegments === 0 && hasPendingMidRunUpdates?.()) {
              break;
            }
            const segment = parsed.completed[deliveredSegments]!;
            deliveredSegments++;
            segmentClosedNow = true;
            onSegment(execution?.validateOutput ? execution.validateOutput(segment) : segment);
          }
        }
      } else if (event.type === "thinking_delta") {
        const remaining = 16_000 - thinking.length;
        thinkingTruncated ||= event.text.length > remaining;
        thinking += event.text.slice(0, remaining);
      } else if (event.type === "tool_call") {
        if (calls.some((call) => call.id === event.call.id))
          throw new Error("Duplicate tool call ID");
        calls.push(event.call);
      } else if (event.type === "first_token") {
        node.firstTokenAt ??= new Date(event.at).toISOString();
        node.ttftMs ??= Math.max(0, event.at - new Date(node.startedAt).getTime());
        node.ttftIncludesThinking = true;
        trace("model.first_token", JSON.stringify(event));
      } else if (event.type === "usage") {
        node.usage = {
          input: event.input,
          output: event.output,
          estimated: provider.simulated ?? false,
          ...(event.costUsd !== undefined && Number.isFinite(event.costUsd) && event.costUsd >= 0
            ? { costUsd: event.costUsd }
            : {}),
          ...(event.upstreamProvider ? { upstreamProvider: event.upstreamProvider } : {}),
          ...(event.cacheWrite !== undefined &&
          Number.isSafeInteger(event.cacheWrite) &&
          event.cacheWrite >= 0 &&
          event.cacheWrite <= event.input
            ? { cacheWrite: event.cacheWrite }
            : {}),
          ...(event.cachedInput !== undefined &&
          Number.isSafeInteger(event.cachedInput) &&
          event.cachedInput >= 0 &&
          event.cachedInput <= event.input
            ? { cachedInput: event.cachedInput }
            : {}),
        };
        outputTokens = event.output;
        trace("model.usage", JSON.stringify(event));
      } else if (event.type === "end") {
        if (event.reason !== "stop" && event.reason !== "tool_use")
          throw new Error(`Model did not complete: ${event.reason}`);
        if (event.reason === "tool_use" && !calls.length)
          throw new Error("Tool-use completion is missing calls");
        completed = true;
      } else trace("model.start", JSON.stringify(event));
      const callChars = calls.reduce(
        (sum, call) => sum + call.name.length + JSON.stringify(call.args ?? {}).length,
        0,
      );
      const maxOutputChars = resolveMaxOutputCharacters(agent.budget);
      const maxOutputTokens = agent.budget.maxOutputTokens;
      // Note: providers often include hidden reasoning/thinking tokens inside `usage.output`
      // even when visible text obeys `maxOutputTokens`. Only abort as a runaway anomaly if
      // reported output tokens exceed 2.5x the requested cap (normal truncation comes via reason="length").
      if (
        text.length + callChars > maxOutputChars ||
        (maxOutputTokens !== undefined && outputTokens > Math.ceil(maxOutputTokens * 2.5)) ||
        calls.length > EXECUTION_GUARDRAILS.maxToolCallsPerStream
      )
        throw new ExecutionBudgetError("Agent output budget exceeded");
      if (
        segmentClosedNow ||
        ((event.type === "text_delta" || event.type === "thinking_delta") &&
          (lastSave === 0 || performance.now() - lastSave > 40))
      ) {
        node.output = snapshot();
        execution?.save(node);
        lastSave = performance.now();
      }
    }
    if (!completed) throw new Error("Model did not produce a complete answer");
    node.state = "done";
    node.output = snapshot();
    return {
      text,
      calls,
      deliveredSegments,
      totalTokens: (node.usage?.input ?? 0) + (node.usage?.output ?? 0),
    };
  } catch (error) {
    node.state = "failed";
    node.error = signal.aborted
      ? "Request aborted or timed out"
      : error instanceof ExecutionBudgetError
        ? error.message
        : providerFailure(error);
    node.output = snapshot();
    if (error instanceof ExecutionBudgetError) throw error;
    // Only block automatic retry/fallback once at least one segment has actually been
    // delivered to the user; non-streaming workers, tool-call turns, and pre-segment chat
    // turns have zero external side effects and are 100% safe to retry on mid-stream drops.
    if (deliveredSegments > 0) throw new OutputStartedError();
    throw error;
  } finally {
    node.endedAt = now();
    node.durationMs = Math.round(performance.now() - started);
    execution?.save(node);
    workerContext?.record(node);
    if (onUsage) {
      const meta = usageMeta ?? execution?.usageMeta;
      try {
        onUsage({
          executionNodeId: execution ? node.id : null,
          agentExecutionId: execution ? (node.parentId ?? null) : null,
          runId: execution?.runId || null,
          conversationKey: meta?.conversationKey ?? null,
          connectorId: meta?.connectorId ?? null,
          platform: meta?.platform ?? (meta?.conversationKey ? "unknown" : "system"),
          agentId: meta?.agentId ?? node.agentId,
          purpose: node.purpose ?? agent.purpose,
          source: meta?.source ?? "runtime",
          providerId: node.providerId ?? null,
          modelId: node.modelId ?? null,
          remoteModelId: node.remoteModelId ?? null,
          state: node.state,
          simulated: Boolean(node.simulated),
          startedAt: node.startedAt,
          ttftMs: node.ttftMs ?? null,
          durationMs: node.durationMs ?? null,
          hasThinking: Boolean(
            node.output &&
            typeof node.output === "object" &&
            typeof (node.output as { thinking?: unknown }).thinking === "string" &&
            (node.output as { thinking: string }).thinking.length > 0,
          ),
          ttftIncludesThinking: node.ttftIncludesThinking ?? true,
          input: node.usage?.input ?? null,
          output: node.usage?.output ?? null,
          cachedInput: node.usage?.cachedInput ?? null,
          estimated: Boolean(node.usage?.estimated),
        });
      } catch {
        // Usage telemetry must never break execution.
      }
    }
  }
}
