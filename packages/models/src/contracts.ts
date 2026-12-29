export type Purpose =
  | "scene"
  | "extract"
  | "quarantine"
  | "memory"
  | "plan"
  | "synth"
  | "math"
  | "preview"
  | "polish"
  | "guard"
  | "judge";
export type ReasoningEffort = "none" | "low" | "medium" | "high";
export interface PromptCacheOptions {
  /** Opaque logical scope key hashed inside the models layer; never sent raw to providers. */
  scopeKey?: string;
  /** Volatile per-turn guidance placed in the dynamic tail so stable history stays cacheable. */
  volatileTail?: string;
  /** Position of the active user message before subsequent tool results or runtime prompts. */
  activeUserIndex?: number;
}
export interface ModelRequest {
  modelId: string;
  purpose: Purpose;
  input: string;
  system: string;
  context?: string;
  maxOutputTokens?: number | undefined;
  temperature?: number;
  reasoningEffort?: ReasoningEffort;
  messages?: ModelMessage[];
  tools?: ModelTool[];
  toolChoice?: "auto" | "none" | "required";
  cache?: PromptCacheOptions;
}
export interface ModelTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}
export interface ModelToolCall {
  id: string;
  name: string;
  args: unknown;
  providerMetadata?: Record<string, unknown>;
}
export type ModelAttachment =
  | { kind: "image"; mimeType: string; dataBase64: string; fileName?: string }
  | { kind: "file"; mimeType: string; dataBase64: string; fileName?: string };
export type ModelMessage =
  | { role: "system"; content: string }
  | { role: "user"; content: string; attachments?: ModelAttachment[] }
  | { role: "assistant"; content: string; toolCalls?: ModelToolCall[] }
  | { role: "tool"; content: string; toolCallId: string; name: string };
export type ModelEvent =
  | { type: "start"; requestId: string; at: number }
  | { type: "first_token"; at: number }
  | { type: "thinking_delta"; text: string }
  | { type: "text_delta"; text: string }
  | {
      type: "usage";
      input: number;
      output: number;
      cachedInput?: number;
      costUsd?: number;
      cacheWrite?: number;
      upstreamProvider?: string;
    }
  | { type: "tool_call"; call: ModelToolCall }
  | { type: "end"; reason: "stop" | "tool_use" | "length" | "error" | "aborted" };
export interface ModelProvider {
  id: string;
  simulated?: boolean;
  stream(request: ModelRequest, signal: AbortSignal): AsyncIterable<ModelEvent>;
  health(): Promise<{ ok: boolean }>;
}
export interface ModelProfile {
  modelId: string;
  providerId: string;
  remoteModelId?: string;
  contextWindow: number;
  description: string;
}
export interface ModelConfiguration {
  models: ModelProfile[];
  routes: Partial<Record<Purpose, string[]>>;
  agentRoutes?: Record<string, string[]>;
  mockDelayMs: number;
}
export const defaultModelConfiguration: ModelConfiguration = {
  models: [
    {
      modelId: "mock-chat",
      providerId: "mock",
      contextWindow: 256_000,
      description: "脚本化 mock，不调用外部模型",
    },
  ],
  routes: {
    scene: ["mock-chat"],
    synth: ["mock-chat"],
    guard: ["mock-chat"],
    extract: ["mock-chat"],
  },
  mockDelayMs: 30,
};
