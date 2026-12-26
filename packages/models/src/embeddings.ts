export interface EmbeddingClientConfig {
  baseUrl: string;
  apiKey: string;
  model: string;
  timeoutMs?: number | undefined;
  fetchImpl?: typeof fetch | undefined;
}

export type TextEmbedder = (text: string, signal: AbortSignal) => Promise<Float32Array | null>;

const NEUTRAL_USER_AGENT = "Mozilla/5.0 (compatible; Client/1.0)";

/**
 * Lightweight OpenAI-compatible `/embeddings` primitive (zero new dependencies,
 * neutral outbound `User-Agent`, strict timeout, fail-open returning `null` on error).
 */
export function createOpenAiEmbeddingClient(config: EmbeddingClientConfig): TextEmbedder {
  const base = config.baseUrl.replace(/\/+$/, "");
  const endpoint = base.endsWith("/embeddings") ? base : `${base}/embeddings`;
  const fetchFn = config.fetchImpl ?? fetch;
  const timeoutMs = config.timeoutMs ?? 8_000;

  return async (text: string, signal: AbortSignal): Promise<Float32Array | null> => {
    const cleaned = text.trim();
    if (!cleaned || !config.apiKey || !config.model) return null;
    const timeout = AbortSignal.timeout(timeoutMs);
    const combined = AbortSignal.any([signal, timeout]);
    try {
      const response = await fetchFn(endpoint, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${config.apiKey}`,
          "user-agent": NEUTRAL_USER_AGENT,
        },
        body: JSON.stringify({
          model: config.model,
          input: cleaned.slice(0, 4_000),
        }),
        signal: combined,
      });
      if (!response.ok) return null;
      const body = (await response.json()) as {
        data?: { embedding?: unknown }[];
      };
      const raw = body.data?.[0]?.embedding;
      if (!Array.isArray(raw) || raw.length === 0) return null;
      const nums = new Float32Array(raw.length);
      for (let i = 0; i < raw.length; i++) {
        const val = Number(raw[i]);
        if (!Number.isFinite(val)) return null;
        nums[i] = val;
      }
      return nums;
    } catch {
      return null;
    }
  };
}
