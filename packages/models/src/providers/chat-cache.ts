import type OpenAI from "openai";
type ChatUsage = OpenAI.CompletionUsage & {
  prompt_cache_hit_tokens?: number;
  cache_read_input_tokens?: number;
};
type ChatChunk = OpenAI.Chat.Completions.ChatCompletionChunk & {
  usage?: ChatUsage | null;
  usageMetadata?: { promptTokenCount?: number; cachedContentTokenCount?: number };
};
function tokenCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

export class ChatUsageMeter {
  private usage: { input: number; output: number } | undefined;
  private cache: { input: number; read: number } | undefined;

  update(event: ChatChunk) {
    const { usage: counts, usageMetadata: gemini } = event;
    const input = counts?.prompt_tokens;
    const output = counts?.completion_tokens;
    if (tokenCount(input) && tokenCount(output)) this.usage = { input, output };

    // Compatibility gateways may pass through native counters instead of OpenAI details.
    // Keep meters from separate chunks paired by prompt size; final usage may omit cache.
    const geminiInput = gemini?.promptTokenCount ?? input;
    const geminiRead = gemini?.cachedContentTokenCount;
    if (tokenCount(geminiInput) && tokenCount(geminiRead) && geminiRead <= geminiInput)
      this.cache = { input: geminiInput, read: geminiRead };
    const read = [
      counts?.prompt_tokens_details?.cached_tokens,
      counts?.prompt_cache_hit_tokens,
      counts?.cache_read_input_tokens,
    ].find((value) => tokenCount(input) && tokenCount(value) && value <= input);
    if (tokenCount(input) && read !== undefined) this.cache = { input, read };
  }
  result() {
    const { usage, cache } = this;
    return (
      usage && {
        type: "usage" as const,
        ...usage,
        ...(cache?.input === usage.input ? { cachedInput: cache.read } : {}),
      }
    );
  }
}
