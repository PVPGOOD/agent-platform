import type {
  ChatMessages,
  ChatContentItems,
  ChatRequest,
  ChatUsage,
  ReasoningDetailUnion,
} from "@openrouter/sdk/models";
import { compilePromptCacheFrame, ANTHROPIC_EPHEMERAL_CACHE } from "../cache.js";
import type { ModelEvent, ModelProvider, ModelRequest } from "../contracts.js";
import { parseArguments, start, type ConnectionOptions } from "./shared.js";

// OpenRouter documents explicit caching for specific Alibaba endpoints only.
// Snapshot models and other Qwen routes must keep their plain text prefix.
// https://openrouter.ai/docs/guides/best-practices/prompt-caching#alibaba-qwen
const explicitQwenModels = new Set([
  "qwen/qwen3-max",
  "qwen/qwen-plus",
  "qwen/qwen3.6-plus",
  "qwen/qwen3-coder-plus",
  "qwen/qwen3-coder-flash",
]);

interface Preferences {
  sort: "auto" | "price" | "latency" | "throughput";
  modelRoutes: { model: string; only: string[] }[];
  sessionAffinity: boolean;
  allowFallbacks: boolean;
  explicitCache: boolean;
}

export async function listOpenRouterEndpoints(model: string, apiKey?: string) {
  const [author, slug, ...rest] = model.split(":")[0]!.split("/");
  if (
    !author ||
    !slug ||
    rest.length ||
    ![author, slug].every((part) => /^~?[a-z0-9][a-z0-9._-]*$/i.test(part))
  )
    return [];
  const { Endpoints } = await import("@openrouter/sdk/sdk/endpoints");
  const load = (key?: string) =>
    new Endpoints({
      ...(key ? { apiKey: key } : {}),
      retryConfig: { strategy: "none" },
      timeoutMs: 8000,
    }).list({ author, slug });
  const { data } = await (apiKey ? load(apiKey).catch(() => load()) : load());
  const price = (v: string | undefined) =>
    v && Number.isFinite(Number(v)) ? Number(v) * 1e6 : null;
  return data.endpoints.map((e) => ({
    name: e.providerName,
    tag: e.tag,
    implicit: e.supportsImplicitCaching,
    precision: e.quantization && e.quantization !== "unknown" ? e.quantization.toUpperCase() : null,
    tier: e.serviceTier,
    tools: e.supportedParameters.includes("tools"),
    uptime: e.uptimeLast30m,
    latencyMs: e.latencyLast30m?.p50 ?? null,
    throughput: e.throughputLast30m?.p50 ?? null,
    outputPerMillion: price(e.pricing.completion),
    readPerMillion: price(e.pricing.inputCacheRead),
    inputPerMillion: price(e.pricing.prompt),
  }));
}

// A routed provider can intermittently reject a valid model. Keep the raw
// provider response (which may include account identifiers) out of traces.
function isUpstream404(error: Error) {
  if (!("body" in error) || typeof error.body !== "string") return false;
  try {
    const detail = JSON.parse(error.body)?.error;
    return (
      detail?.message === "Provider returned error" &&
      typeof detail.metadata?.provider_name === "string" &&
      !!detail.metadata.provider_name
    );
  } catch {
    return false;
  }
}

export class OpenRouterProvider implements ModelProvider {
  readonly id: string;
  constructor(
    private readonly options: ConnectionOptions,
    private readonly settings?: Preferences,
  ) {
    this.id = options.id;
  }
  private clientOptions() {
    return {
      apiKey: this.options.apiKey,
      ...(this.options.baseUrl ? { serverURL: this.options.baseUrl.replace(/\/+$/, "") } : {}),
      retryConfig: { strategy: "none" as const },
      timeoutMs: 600000,
    };
  }
  async health() {
    const { APIKeys } = await import("@openrouter/sdk/sdk/apikeys");
    const client = new APIKeys(this.clientOptions());
    await client.getCurrentKeyMetadata(undefined, { timeoutMs: 8000 });
    return { ok: true };
  }
  private payload(request: ModelRequest): ChatRequest & { stream: true } {
    const frame = compilePromptCacheFrame(request);
    const id = request.modelId.toLowerCase().split(":")[0]!;
    const explicit =
      this.settings?.explicitCache !== false &&
      (id.startsWith("anthropic/claude") || explicitQwenModels.has(id));
    const content = (text: string, mark: boolean) =>
      explicit && mark && text
        ? [{ type: "text" as const, text, cacheControl: ANTHROPIC_EPHEMERAL_CACHE }]
        : text;
    const messages: ChatMessages[] = [{ role: "system", content: content(frame.system, true) }];
    for (const [index, m] of frame.messages.entries()) {
      const mark = index === frame.stableBoundaryIndex && index !== frame.dynamicTailIndex;
      if (m.role === "tool")
        messages.push({
          role: "tool",
          toolCallId: m.toolCallId,
          content: content(m.content, mark),
        });
      else if (m.role === "assistant") {
        const meta = m.toolCalls?.[0]?.providerMetadata;
        const details =
          meta?.openRouterConnectionId === this.id &&
          meta.openRouterModel === request.modelId &&
          Array.isArray(meta.reasoningDetails)
            ? meta.reasoningDetails
            : undefined;
        messages.push({
          role: "assistant",
          content: content(m.content, mark) || null,
          ...(details?.length ? { reasoningDetails: details } : {}),
          ...(m.toolCalls?.length
            ? {
                toolCalls: m.toolCalls.map((call) => ({
                  type: "function" as const,
                  id: call.id,
                  function: { name: call.name, arguments: JSON.stringify(call.args) },
                })),
              }
            : {}),
        });
      } else if (m.role === "system") {
        messages.push({ role: "system", content: content(m.content, mark) });
      } else if (m.attachments?.length) {
        const parts: ChatContentItems[] = m.content ? [{ type: "text", text: m.content }] : [];
        for (const a of m.attachments) {
          const url = `data:${a.mimeType};base64,${a.dataBase64}`;
          parts.push(
            a.kind === "image"
              ? { type: "image_url", imageUrl: { url } }
              : { type: "file", file: { filename: a.fileName ?? "document.pdf", fileData: url } },
          );
        }
        messages.push({ role: "user", content: parts });
      } else messages.push({ role: "user", content: content(m.content, mark) });
    }
    const p = this.settings;
    const only = p?.modelRoutes.find((r) => r.model === request.modelId)?.only;
    const choice = frame.chatWireToolChoice;
    return {
      model: request.modelId,
      messages,
      stream: true,
      streamOptions: { includeUsage: true },
      ...(request.maxOutputTokens === undefined ? {} : { maxTokens: request.maxOutputTokens }),
      ...(p?.sessionAffinity !== false && frame.promptCacheKey
        ? { sessionId: frame.promptCacheKey }
        : {}),
      ...(p
        ? {
            provider: {
              allowFallbacks: only?.length === 1 ? false : p.allowFallbacks,
              ...(only?.length ? { only } : {}),
              ...(p.sort !== "auto" ? { sort: p.sort } : {}),
            },
          }
        : {}),
      ...(request.temperature !== undefined ? { temperature: request.temperature } : {}),
      ...(request.reasoningEffort ? { reasoning: { effort: request.reasoningEffort } } : {}),
      ...(frame.tools.length
        ? {
            tools: frame.tools.map((t) => ({
              type: "function" as const,
              function: { name: t.name, description: t.description, parameters: t.inputSchema },
            })),
            ...(choice
              ? {
                  toolChoice:
                    choice === "required" && frame.tools.length === 1
                      ? { type: "function" as const, function: { name: frame.tools[0]!.name } }
                      : choice,
                }
              : {}),
          }
        : {}),
    };
  }
  async *stream(request: ModelRequest, signal: AbortSignal): AsyncIterable<ModelEvent> {
    yield start();
    // Load the chat resource alone so the SDK's unrelated APIs stay off the first-token path.
    const { Chat } = await import("@openrouter/sdk/sdk/chat");
    const client = new Chat(this.clientOptions());
    const stream = await client
      .send({ chatRequest: this.payload(request), xOpenRouterMetadata: "enabled" }, { signal })
      .catch((error: unknown) => {
        if (error instanceof Error && "statusCode" in error && typeof error.statusCode === "number")
          throw Object.assign(new Error("OpenRouter request failed"), {
            status: error.statusCode,
            ...(error.statusCode === 404 && isUpstream404(error)
              ? { code: "OPENROUTER_UPSTREAM_404" }
              : {}),
          });
        throw error;
      });
    const pending = new Map<number, { id: string; name: string; args: string }>();
    const details: ReasoningDetailUnion[] = [];
    let usage: ChatUsage | undefined,
      upstream: string | undefined,
      first = true;
    let finish: string | undefined;
    for await (const chunk of stream) {
      if (chunk.error)
        throw Object.assign(new Error("OpenRouter stream failed"), { status: chunk.error.code });
      const meta = chunk.openrouterMetadata;
      upstream =
        meta?.attempts?.findLast((a) => a.status >= 200 && a.status < 300)?.provider ??
        meta?.endpoints.available.find((e) => e.selected)?.provider ??
        upstream;
      if (chunk.usage) usage = chunk.usage;
      const choice = chunk.choices[0];
      if (!choice) continue;
      const d = choice.delta;
      if (first && (d.content || d.reasoning || d.toolCalls?.length)) {
        first = false;
        yield { type: "first_token", at: Date.now() };
      }
      if (d.reasoning) yield { type: "thinking_delta", text: d.reasoning };
      if (d.reasoningDetails) details.push(...d.reasoningDetails);
      if (d.content) yield { type: "text_delta", text: d.content };
      for (const part of d.toolCalls ?? []) {
        const item = pending.get(part.index) ?? { id: "", name: "", args: "" };
        item.id += part.id ?? "";
        item.name += part.function?.name ?? "";
        item.args += part.function?.arguments ?? "";
        pending.set(part.index, item);
      }
      if (choice.finishReason) finish = choice.finishReason;
    }
    if (finish === "length") throw new Error("Provider output hit max_tokens length limit");
    if (finish && finish !== "stop" && finish !== "tool_calls")
      throw new Error("Provider completion was interrupted");
    if (usage) {
      const {
        promptTokens: input,
        completionTokens: output,
        promptTokensDetails: counts,
        cost,
      } = usage;
      const valid = (n: unknown): n is number =>
        typeof n === "number" && Number.isSafeInteger(n) && n >= 0 && n <= input;
      yield {
        type: "usage",
        input,
        output,
        ...(valid(counts?.cachedTokens) ? { cachedInput: counts.cachedTokens } : {}),
        ...(valid(counts?.cacheWriteTokens) ? { cacheWrite: counts.cacheWriteTokens } : {}),
        ...(typeof cost === "number" && Number.isFinite(cost) && cost >= 0
          ? { costUsd: cost }
          : {}),
        ...(upstream && /^[\p{L}\p{N} ._+()/-]{1,100}$/u.test(upstream)
          ? { upstreamProvider: upstream }
          : {}),
      };
    }
    let firstCall = true;
    for (const c of pending.values()) {
      if (!c.id || !c.name) throw new Error("Incomplete tool call");
      yield {
        type: "tool_call",
        call: {
          id: c.id,
          name: c.name,
          args: parseArguments(c.args),
          ...(firstCall && details.length
            ? {
                providerMetadata: {
                  openRouterConnectionId: this.id,
                  openRouterModel: request.modelId,
                  reasoningDetails: details,
                },
              }
            : {}),
        },
      };
      firstCall = false;
    }
    yield {
      type: "end",
      reason: finish === "tool_calls" ? "tool_use" : finish === "stop" ? "stop" : "error",
    };
  }
}
