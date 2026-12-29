import { FunctionCallingConfigMode, GoogleGenAI, type Content } from "@google/genai";
import { compilePromptCacheFrame } from "../cache.js";
import type { ModelEvent, ModelProvider, ModelRequest } from "../contracts.js";
import { start, type ConnectionOptions } from "./shared.js";

export class GoogleProvider implements ModelProvider {
  readonly id: string;
  private readonly client: GoogleGenAI;
  constructor(options: ConnectionOptions) {
    this.id = options.id;
    this.client = new GoogleGenAI({
      apiKey: options.apiKey,
      ...(options.baseUrl ? { httpOptions: { baseUrl: options.baseUrl } } : {}),
    });
  }
  async health(): Promise<{ ok: boolean }> {
    await this.client.models.list({ config: { pageSize: 1 } });
    return { ok: true };
  }
  async *stream(request: ModelRequest, signal: AbortSignal): AsyncIterable<ModelEvent> {
    yield start();
    const frame = compilePromptCacheFrame(request);
    const contents: Content[] = frame.messages.map((message) => {
      if (message.role === "tool")
        return {
          role: "user",
          parts: [
            {
              functionResponse: {
                id: message.toolCallId,
                name: message.name,
                response: { result: JSON.parse(message.content) as unknown },
              },
            },
          ],
        };
      return {
        role: message.role === "assistant" ? "model" : "user",
        parts: [
          ...(message.content ? [{ text: message.content }] : []),
          ...(message.role === "user" && message.attachments?.length
            ? message.attachments.map((att) => ({
                inlineData: { mimeType: att.mimeType, data: att.dataBase64 },
              }))
            : []),
          ...(message.role === "assistant"
            ? (message.toolCalls ?? []).map((call) => ({
                functionCall: {
                  id: call.id,
                  name: call.name,
                  args: call.args as Record<string, unknown>,
                },
                ...(typeof call.providerMetadata?.googleThoughtSignature === "string"
                  ? { thoughtSignature: call.providerMetadata.googleThoughtSignature }
                  : {}),
              }))
            : []),
        ],
      };
    });
    const stream = await this.client.models.generateContentStream({
      model: request.modelId,
      contents,
      config: {
        systemInstruction: frame.system,
        ...(request.maxOutputTokens === undefined
          ? {}
          : { maxOutputTokens: request.maxOutputTokens }),
        abortSignal: signal,
        ...(frame.tools.length
          ? {
              tools: [
                {
                  functionDeclarations: frame.tools.map((tool) => ({
                    name: tool.name,
                    description: tool.description,
                    parametersJsonSchema: tool.inputSchema,
                  })),
                },
              ],
              ...(request.toolChoice
                ? {
                    toolConfig: {
                      functionCallingConfig: {
                        mode:
                          request.toolChoice === "none"
                            ? FunctionCallingConfigMode.NONE
                            : request.toolChoice === "required"
                              ? FunctionCallingConfigMode.ANY
                              : FunctionCallingConfigMode.AUTO,
                      },
                    },
                  }
                : {}),
            }
          : {}),
        ...(request.temperature === undefined ? {} : { temperature: request.temperature }),
        ...(request.reasoningEffort === undefined
          ? {}
          : {
              thinkingConfig: {
                thinkingBudget:
                  request.reasoningEffort === "none"
                    ? 0
                    : request.reasoningEffort === "low"
                      ? 1024
                      : request.reasoningEffort === "medium"
                        ? 4096
                        : 8192,
              },
            }),
      },
    });
    let first = true;
    let stopped = false;
    let toolUse = false;
    const seen = new Set<string>();
    for await (const event of stream) {
      const parts = event.candidates?.[0]?.content?.parts ?? [];
      const thinking = parts
        .filter((part) => part.thought && part.text)
        .map((part) => part.text)
        .join("");
      if (thinking) {
        if (first) {
          first = false;
          yield { type: "first_token", at: Date.now() };
        }
        yield { type: "thinking_delta", text: thinking };
      }
      const text = parts
        .filter((part) => !part.thought && part.text)
        .map((part) => part.text)
        .join("");
      if (text || event.functionCalls?.length) {
        if (first) {
          first = false;
          yield { type: "first_token", at: Date.now() };
        }
      }
      if (text) yield { type: "text_delta", text };
      for (const part of event.candidates?.[0]?.content?.parts ?? []) {
        const call = part.functionCall;
        if (!call) continue;
        const id = call.id ?? crypto.randomUUID();
        if (seen.has(id)) continue;
        seen.add(id);
        if (!call.name) throw new Error("Missing function name");
        toolUse = true;
        yield {
          type: "tool_call",
          call: {
            id,
            name: call.name,
            args: call.args ?? {},
            ...(part.thoughtSignature
              ? { providerMetadata: { googleThoughtSignature: part.thoughtSignature } }
              : {}),
          },
        };
      }
      if (event.usageMetadata)
        yield {
          type: "usage",
          input: event.usageMetadata.promptTokenCount ?? 0,
          output: event.usageMetadata.candidatesTokenCount ?? 0,
          ...(typeof event.usageMetadata.cachedContentTokenCount === "number"
            ? { cachedInput: event.usageMetadata.cachedContentTokenCount }
            : {}),
        };
      const reason = event.candidates?.[0]?.finishReason;
      if (reason) stopped = reason === "STOP";
    }
    yield { type: "end", reason: stopped ? (toolUse ? "tool_use" : "stop") : "error" };
  }
}
