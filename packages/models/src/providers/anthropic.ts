import Anthropic from "@anthropic-ai/sdk";
import type { ModelEvent, ModelProvider, ModelRequest } from "../contracts.js";
import { messages, parseArguments, start, type ConnectionOptions } from "./shared.js";

export class AnthropicProvider implements ModelProvider {
  readonly id: string;
  private readonly client: Anthropic;
  constructor(options: ConnectionOptions) {
    this.id = options.id;
    this.client = new Anthropic({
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
    const history: Anthropic.MessageParam[] = messages(request).map((message) => {
      if (message.role === "tool")
        return {
          role: "user",
          content: [
            { type: "tool_result", tool_use_id: message.toolCallId, content: message.content },
          ],
        };
      if (message.role === "assistant")
        return {
          role: "assistant",
          content: [
            ...(message.content ? [{ type: "text" as const, text: message.content }] : []),
            ...(message.toolCalls ?? []).map((call) => ({
              type: "tool_use" as const,
              id: call.id,
              name: call.name,
              input: call.args as Record<string, unknown>,
            })),
          ],
        };
      if (message.attachments?.length) {
        const blocks: Anthropic.ContentBlockParam[] = [];
        if (message.content) blocks.push({ type: "text", text: message.content });
        for (const att of message.attachments) {
          if (att.kind === "image") {
            const mediaType = (
              ["image/jpeg", "image/png", "image/gif", "image/webp"].includes(att.mimeType)
                ? att.mimeType
                : "image/png"
            ) as "image/jpeg" | "image/png" | "image/gif" | "image/webp";
            blocks.push({
              type: "image",
              source: { type: "base64", media_type: mediaType, data: att.dataBase64 },
            });
          } else if (att.mimeType === "application/pdf") {
            blocks.push({
              type: "document",
              source: { type: "base64", media_type: "application/pdf", data: att.dataBase64 },
            });
          }
        }
        return { role: "user", content: blocks };
      }
      return { role: "user", content: message.content };
    });
    const stream = await this.client.messages.create(
      {
        model: request.modelId,
        system: request.system,
        messages: history,
        max_tokens: request.maxOutputTokens,
        stream: true,
        ...(request.tools?.length
          ? {
              tools: request.tools.map((tool) => ({
                name: tool.name,
                description: tool.description,
                input_schema: tool.inputSchema as Anthropic.Tool.InputSchema,
              })),
              ...(request.toolChoice
                ? {
                    tool_choice: {
                      type: request.toolChoice === "required" ? "any" : request.toolChoice,
                    },
                  }
                : {}),
            }
          : {}),
        ...(request.temperature === undefined ? {} : { temperature: request.temperature }),
        ...(request.reasoningEffort === "none"
          ? { thinking: { type: "disabled" as const } }
          : request.reasoningEffort && request.maxOutputTokens > 1024
            ? {
                thinking: {
                  type: "enabled" as const,
                  budget_tokens: Math.min(
                    request.reasoningEffort === "low"
                      ? 1024
                      : request.reasoningEffort === "medium"
                        ? 4096
                        : 8192,
                    request.maxOutputTokens - 256,
                  ),
                },
              }
            : {}),
      },
      { signal },
    );
    let first = true;
    let input = 0;
    let cacheWrite = 0;
    let cacheRead: number | undefined;
    let output = 0;
    let stopped = false;
    let toolUse = false;
    const pending = new Map<number, { id: string; name: string; args: string; initial: unknown }>();
    for await (const event of stream) {
      if (event.type === "message_start") {
        input = event.message.usage.input_tokens;
        cacheWrite = event.message.usage.cache_creation_input_tokens ?? 0;
        cacheRead = event.message.usage.cache_read_input_tokens ?? undefined;
      }
      if (event.type === "content_block_start" && event.content_block.type === "tool_use")
        pending.set(event.index, {
          id: event.content_block.id,
          name: event.content_block.name,
          args: "",
          initial: event.content_block.input,
        });
      if (event.type === "content_block_delta") {
        if (
          event.delta.type === "text_delta" ||
          event.delta.type === "thinking_delta" ||
          event.delta.type === "input_json_delta"
        ) {
          if (first) {
            first = false;
            yield { type: "first_token", at: Date.now() };
          }
        }
        if (event.delta.type === "text_delta") yield { type: "text_delta", text: event.delta.text };
        if (event.delta.type === "thinking_delta")
          yield { type: "thinking_delta", text: event.delta.thinking };
        if (event.delta.type === "input_json_delta") {
          const item = pending.get(event.index);
          if (item) item.args += event.delta.partial_json;
        }
      }
      if (event.type === "content_block_stop") {
        const call = pending.get(event.index);
        if (call) {
          yield {
            type: "tool_call",
            call: {
              id: call.id,
              name: call.name,
              args: call.args ? parseArguments(call.args) : call.initial,
            },
          };
          pending.delete(event.index);
        }
      }
      if (event.type === "message_delta") {
        input = event.usage.input_tokens ?? input;
        cacheWrite = event.usage.cache_creation_input_tokens ?? cacheWrite;
        cacheRead = event.usage.cache_read_input_tokens ?? cacheRead;
        output = event.usage.output_tokens;
        stopped = event.delta.stop_reason === "end_turn" || event.delta.stop_reason === "tool_use";
        toolUse = event.delta.stop_reason === "tool_use";
      }
    }
    yield {
      type: "usage",
      input: input + cacheWrite + (cacheRead ?? 0),
      output,
      ...(cacheRead === undefined ? {} : { cachedInput: cacheRead }),
    };
    yield { type: "end", reason: stopped ? (toolUse ? "tool_use" : "stop") : "error" };
  }
}
