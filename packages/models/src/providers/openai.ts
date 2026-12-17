import OpenAI from "openai";
import type {
  ResponseInput,
  ResponseInputMessageContentList,
} from "openai/resources/responses/responses";
import { compilePromptCacheFrame } from "../cache.js";
import type { ModelEvent, ModelProvider, ModelRequest, ModelToolCall } from "../contracts.js";
import { parseArguments, start, type ConnectionOptions } from "./shared.js";

type ChatUsage = OpenAI.CompletionUsage & {
  prompt_cache_hit_tokens?: number;
  cache_read_input_tokens?: number;
};
type ChatChunk = OpenAI.Chat.Completions.ChatCompletionChunk & {
  usage?: ChatUsage | null;
  usageMetadata?: { promptTokenCount?: number; cachedContentTokenCount?: number };
};
type ChatMessage = OpenAI.Chat.Completions.ChatCompletionMessageParam & {
  reasoning_content?: string;
};

export const deepSeekBaseUrl = "https://api.deepseek.com";

function tokenCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

export class OpenAIProvider implements ModelProvider {
  readonly id: string;
  private readonly client: OpenAI;
  constructor(
    options: ConnectionOptions,
    private readonly chatProtocol: boolean | "deepseek" = false,
  ) {
    this.id = options.id;
    this.client = new OpenAI({
      apiKey: options.apiKey,
      ...(options.baseUrl ? { baseURL: options.baseUrl } : {}),
      maxRetries: 0,
      timeout: 600_000,
    });
  }
  async health(): Promise<{ ok: boolean }> {
    await this.client.models.list();
    return { ok: true };
  }
  async *stream(request: ModelRequest, signal: AbortSignal): AsyncIterable<ModelEvent> {
    yield start();
    const frame = compilePromptCacheFrame(request);
    let first = true;
    if (this.chatProtocol) {
      const historyMessages = frame.messages;
      const replayReasoning =
        this.chatProtocol === "deepseek" &&
        request.reasoningEffort !== "none" &&
        Boolean(
          frame.tools.length ||
          historyMessages.some(
            (message) => message.role === "assistant" && message.toolCalls?.length,
          ),
        );
      const history: ChatMessage[] = [{ role: "system", content: frame.system }];
      for (const message of historyMessages) {
        if (message.role === "tool")
          history.push({
            role: "tool",
            content: message.content,
            tool_call_id: message.toolCallId,
          });
        else if (message.role === "assistant") {
          const metadata = message.toolCalls?.[0]?.providerMetadata;
          history.push({
            role: "assistant",
            content: message.content || null,
            ...(replayReasoning && {
              reasoning_content:
                metadata?.deepSeekConnectionId === this.id &&
                typeof metadata.deepSeekReasoning === "string"
                  ? metadata.deepSeekReasoning
                  : "",
            }),
            ...(message.toolCalls?.length
              ? {
                  tool_calls: message.toolCalls.map((call) => ({
                    id: call.id,
                    type: "function" as const,
                    function: { name: call.name, arguments: JSON.stringify(call.args) },
                  })),
                }
              : {}),
          });
        } else if (message.attachments?.length) {
          const parts: OpenAI.Chat.Completions.ChatCompletionContentPart[] = [];
          if (message.content) parts.push({ type: "text", text: message.content });
          for (const att of message.attachments) {
            if (att.kind === "image") {
              parts.push({
                type: "image_url",
                image_url: { url: `data:${att.mimeType};base64,${att.dataBase64}` },
              });
            } else {
              parts.push({
                type: "file",
                file: {
                  filename: att.fileName ?? "document.pdf",
                  file_data: `data:${att.mimeType};base64,${att.dataBase64}`,
                },
              } as OpenAI.Chat.Completions.ChatCompletionContentPart);
            }
          }
          history.push({ role: "user", content: parts });
        } else history.push({ role: "user", content: message.content });
      }
      const stream = await this.client.chat.completions.create(
        {
          model: request.modelId,
          messages: history,
          max_tokens: request.maxOutputTokens,
          stream: true,
          stream_options: { include_usage: true },
          ...(frame.tools.length
            ? {
                tools: frame.tools.map((tool) => ({
                  type: "function" as const,
                  function: {
                    name: tool.name,
                    description: tool.description,
                    parameters: tool.inputSchema,
                  },
                })),
                ...(frame.chatWireToolChoice
                  ? {
                      tool_choice:
                        frame.chatWireToolChoice === "required" && frame.tools.length === 1
                          ? { type: "function", function: { name: frame.tools[0]!.name } }
                          : frame.chatWireToolChoice,
                    }
                  : {}),
              }
            : {}),
          ...(request.temperature === undefined ? {} : { temperature: request.temperature }),
          ...(request.reasoningEffort === undefined
            ? {}
            : { reasoning_effort: request.reasoningEffort }),
        },
        { signal },
      );
      const pending = new Map<number, { id: string; name: string; args: string }>();
      let stopped = false;
      let toolUse = false;
      let reasoningContent = "";
      let usage: { input: number; output: number } | undefined;
      let cache: { input: number; read: number } | undefined;
      for await (const event of stream) {
        const choice = event.choices?.[0];
        const delta = choice?.delta as
          | (OpenAI.Chat.Completions.ChatCompletionChunk.Choice.Delta & {
              reasoning_content?: unknown;
              reasoning?: unknown;
            })
          | undefined;
        const reasoning =
          typeof delta?.reasoning_content === "string"
            ? delta.reasoning_content
            : typeof delta?.reasoning === "string"
              ? delta.reasoning
              : "";
        if (reasoning) {
          if (first) {
            first = false;
            yield { type: "first_token", at: Date.now() };
          }
          if (replayReasoning) reasoningContent += reasoning;
          yield { type: "thinking_delta", text: reasoning };
        }
        if (delta?.content || delta?.tool_calls?.length) {
          if (first) {
            first = false;
            yield { type: "first_token", at: Date.now() };
          }
        }
        if (delta?.content) yield { type: "text_delta", text: delta.content };
        for (const toolDelta of delta?.tool_calls ?? []) {
          const item = pending.get(toolDelta.index) ?? { id: "", name: "", args: "" };
          item.id += toolDelta.id ?? "";
          item.name += toolDelta.function?.name ?? "";
          item.args += toolDelta.function?.arguments ?? "";
          pending.set(toolDelta.index, item);
        }
        const { usage: counts, usageMetadata: gemini } = event as ChatChunk;
        const input = counts?.prompt_tokens;
        const output = counts?.completion_tokens;
        if (tokenCount(input) && tokenCount(output)) usage = { input, output };

        // Compatibility gateways may pass through native counters instead of OpenAI details.
        // Keep meters from separate chunks paired by prompt size; final usage may omit cache.
        const geminiInput = gemini?.promptTokenCount ?? input;
        const geminiRead = gemini?.cachedContentTokenCount;
        if (tokenCount(geminiInput) && tokenCount(geminiRead) && geminiRead <= geminiInput)
          cache = { input: geminiInput, read: geminiRead };
        const read = [
          counts?.prompt_tokens_details?.cached_tokens,
          counts?.prompt_cache_hit_tokens,
          counts?.cache_read_input_tokens,
        ].find((value) => tokenCount(input) && tokenCount(value) && value <= input);
        if (tokenCount(input) && read !== undefined) cache = { input, read };
        if (choice?.finish_reason === "stop") stopped = true;
        else if (choice?.finish_reason === "tool_calls") {
          stopped = true;
          toolUse = true;
        } else if (choice?.finish_reason === "length") {
          throw new Error("Provider output hit max_tokens length limit");
        } else if (choice?.finish_reason) throw new Error("Provider completion was interrupted");
      }
      if (usage)
        yield {
          type: "usage",
          ...usage,
          ...(cache?.input === usage.input ? { cachedInput: cache.read } : {}),
        };
      // Reasoning belongs to the assistant turn, not to each of its parallel calls.
      let firstCall = true;
      for (const call of pending.values()) {
        if (!call.id || !call.name) throw new Error("Incomplete tool call");
        yield {
          type: "tool_call",
          call: {
            id: call.id,
            name: call.name,
            args: parseArguments(call.args),
            ...(replayReasoning &&
              firstCall && {
                providerMetadata: {
                  deepSeekConnectionId: this.id,
                  deepSeekReasoning: reasoningContent,
                },
              }),
          },
        };
        firstCall = false;
      }
      yield { type: "end", reason: stopped ? (toolUse ? "tool_use" : "stop") : "error" };
    } else {
      const history = frame.messages;
      const lastAssistantIndex = history.findLastIndex(
        (message) => message.role === "assistant" && Boolean(message.toolCalls?.length),
      );
      const previousAssistant = history[lastAssistantIndex];
      const metadata =
        previousAssistant?.role === "assistant"
          ? previousAssistant.toolCalls?.[0]?.providerMetadata
          : undefined;
      const previousResponseId =
        metadata?.openaiConnectionId === this.id && typeof metadata.openaiResponseId === "string"
          ? metadata.openaiResponseId
          : undefined;
      const input: ResponseInput = [];
      for (const message of previousResponseId ? history.slice(lastAssistantIndex + 1) : history) {
        if (message.role === "tool")
          input.push({
            type: "function_call_output",
            call_id: message.toolCallId,
            output: message.content,
          });
        else {
          if (message.role === "user" && message.attachments?.length) {
            const parts: ResponseInputMessageContentList = [];
            if (message.content) parts.push({ type: "input_text", text: message.content });
            for (const att of message.attachments) {
              if (att.kind === "image") {
                parts.push({
                  type: "input_image",
                  image_url: `data:${att.mimeType};base64,${att.dataBase64}`,
                  detail: "auto",
                });
              } else {
                parts.push({
                  type: "input_file",
                  filename: att.fileName ?? "document.pdf",
                  file_data: `data:${att.mimeType};base64,${att.dataBase64}`,
                });
              }
            }
            input.push({ role: "user", content: parts });
          } else if (message.content) {
            input.push({ role: message.role, content: message.content });
          }
          if (message.role === "assistant")
            for (const call of message.toolCalls ?? [])
              input.push({
                type: "function_call",
                call_id: call.id,
                name: call.name,
                arguments: JSON.stringify(call.args),
              });
        }
      }
      const stream = await this.client.responses.create(
        {
          model: request.modelId,
          instructions: frame.system,
          input,
          ...(previousResponseId ? { previous_response_id: previousResponseId } : {}),
          ...(frame.promptCacheKey ? { prompt_cache_key: frame.promptCacheKey } : {}),
          max_output_tokens: request.maxOutputTokens,
          stream: true,
          ...(frame.tools.length
            ? {
                tools: frame.tools.map((tool) => ({
                  type: "function" as const,
                  name: tool.name,
                  description: tool.description,
                  parameters: tool.inputSchema,
                  strict: false,
                })),
                ...(request.toolChoice
                  ? {
                      tool_choice:
                        request.toolChoice === "required" && frame.tools.length === 1
                          ? { type: "function", name: frame.tools[0]!.name }
                          : request.toolChoice,
                    }
                  : {}),
              }
            : {}),
          ...(request.temperature === undefined ? {} : { temperature: request.temperature }),
          ...(request.reasoningEffort === undefined
            ? {}
            : { reasoning: { effort: request.reasoningEffort } }),
        },
        { signal },
      );
      let completed = false;
      let toolUse = false;
      let responseId: string | undefined;
      const calls: ModelToolCall[] = [];
      for await (const event of stream) {
        if (
          event.type === "response.output_text.delta" ||
          event.type === "response.function_call_arguments.delta" ||
          event.type === "response.reasoning_summary_text.delta" ||
          event.type === "response.reasoning_text.delta"
        ) {
          if (first) {
            first = false;
            yield { type: "first_token", at: Date.now() };
          }
        }
        if (event.type === "response.output_text.delta")
          yield { type: "text_delta", text: event.delta };
        else if (
          event.type === "response.reasoning_summary_text.delta" ||
          event.type === "response.reasoning_text.delta"
        )
          yield { type: "thinking_delta", text: event.delta };
        else if (
          event.type === "response.output_item.done" &&
          event.item.type === "function_call"
        ) {
          toolUse = true;
          calls.push({
            id: event.item.call_id,
            name: event.item.name,
            args: parseArguments(event.item.arguments),
          });
        } else if (event.type === "response.completed") {
          completed = true;
          responseId = event.response.id;
          if (event.response.usage)
            yield {
              type: "usage",
              input: event.response.usage.input_tokens,
              output: event.response.usage.output_tokens,
              ...(typeof event.response.usage.input_tokens_details?.cached_tokens === "number"
                ? { cachedInput: event.response.usage.input_tokens_details.cached_tokens }
                : {}),
            };
        } else if (
          event.type === "response.failed" ||
          event.type === "response.incomplete" ||
          event.type === "error"
        )
          throw new Error("Provider generation failed or incomplete");
      }
      for (const call of calls)
        yield {
          type: "tool_call",
          call: {
            ...call,
            ...(responseId
              ? { providerMetadata: { openaiResponseId: responseId, openaiConnectionId: this.id } }
              : {}),
          },
        };
      yield { type: "end", reason: completed ? (toolUse ? "tool_use" : "stop") : "error" };
    }
  }
}

export class DeepSeekProvider extends OpenAIProvider {
  constructor(options: ConnectionOptions) {
    super({ ...options, baseUrl: options.baseUrl ?? deepSeekBaseUrl }, "deepseek");
  }
}
