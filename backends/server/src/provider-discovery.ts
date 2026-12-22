import { z } from "zod";
import {
  chatEndpoint,
  chatEndpoints,
  isOpenRouterConnection,
  providerModelSchema,
  type CatalogSource,
  type ProviderModel,
  type ProviderProbe,
  type ProviderProbeResult,
} from "@agent-platform/api-contracts";
import { deepSeekBaseUrl } from "@agent-platform/models";
import { HttpError } from "./errors.js";

const PRIMARY_CATALOG_URL = "https://models.loveloli.de/models.json";
const FALLBACK_CATALOG_URL = "https://models.dev/api.json";
const CATALOG_TIMEOUT_MS = 6_000;
const CATALOG_RETRY_DELAY_MS = 150;

/**
 * Built-in baseline context windows for well-known frontier models when remote
 * public catalogs are unreachable or have not indexed a newly released alias yet.
 */
export function lookupBuiltinContextWindow(remoteModelId: string): number | undefined {
  const short = remoteModelId
    .trim()
    .toLowerCase()
    .split("/")
    .at(-1)!
    .replace(
      /(?:-(?:none|minimal|low|medium|high|xhigh|max|thinking|fast|tiered)|\((?:none|minimal|low|medium|high|xhigh|max|thinking|fast|tiered)\))+$/g,
      "",
    );
  if (/^deepseek-(?:v4(?:\.\d+)?-)?(?:flash|pro)(?:[-.]|$)/.test(short)) return 1_000_000;
  if (/^deepseek-(?:chat|reasoner|r1|v3(?:\.\d+)?)(?:[-.]|$)/.test(short)) return 128_000;
  if (/^gemini-(?:1\.5|2(?:\.\d+)?|3(?:\.\d+)?)(?:[-.]|$)/.test(short)) return 1_000_000;
  if (/^claude-(?:3\.[57]|4|opus-4|sonnet-4|haiku-4)(?:[-.]|$)/.test(short)) return 200_000;
  if (/^gpt-4\.1(?:[-.]|$)/.test(short)) return 1_047_576;
  if (/^gpt-5(?:[-.]|$)/.test(short)) return 400_000;
  if (/^o[34](?:[-.]|$)/.test(short)) return 200_000;
  if (/^gpt-4o(?:[-.]|$)/.test(short)) return 128_000;
  return undefined;
}

interface CatalogLoadResult {
  entries?: CatalogIndex;
  source: CatalogSource;
  warning?: string;
}

function insertCatalogEntry(
  entries: CatalogIndex,
  rawEntry: unknown,
  providerPrefix?: string,
): void {
  const result = entrySchema.safeParse(rawEntry);
  if (!result.success) return;
  const parsed = result.data;
  const fullId =
    providerPrefix && !parsed.id.includes("/") ? `${providerPrefix}/${parsed.id}` : parsed.id;
  const entry = fullId === parsed.id ? parsed : { ...parsed, id: fullId };
  const key = entry.id.toLowerCase();
  entries.set(key, entry);
  const short = key.split("/").at(-1)!;
  if (short !== key) entries.set(short, entries.has(short) ? null : entry);
}

function parseCatalogEntries(raw: Record<string, unknown>): CatalogIndex {
  const entries: CatalogIndex = new Map();
  for (const [topKey, value] of Object.entries(raw)) {
    if (
      value &&
      typeof value === "object" &&
      !Array.isArray(value) &&
      "models" in value &&
      value.models &&
      typeof value.models === "object" &&
      !Array.isArray(value.models)
    ) {
      // models.dev nested schema: { [providerId]: { models: { [modelId]: entry } } }
      for (const nested of Object.values(value.models as Record<string, unknown>)) {
        insertCatalogEntry(entries, nested, topKey);
      }
      continue;
    }
    insertCatalogEntry(entries, value);
  }
  return entries;
}

function describeCatalogFailure(error: unknown): string {
  if (error instanceof Error) {
    if (error.name === "TimeoutError" || error.name === "AbortError") return "请求超时";
    if (/^HTTP \d+/.test(error.message)) return error.message;
    if (error.message === "Empty catalog") return "目录内容为空";
  }
  return "网络不可达";
}
const entrySchema = z.object({
  id: z.string().max(250),
  name: z.string().trim().min(1).max(100),
  limit: z.object({ context: z.number().int().positive().max(10_000_000) }).optional(),
  tool_call: z.boolean().optional(),
  reasoning: z.boolean().optional(),
  temperature: z.boolean().optional(),
  modalities: z.object({ input: z.array(z.string()) }).optional(),
  release_date: z.iso.date().optional().catch(undefined),
  last_updated: z.iso.date().optional().catch(undefined),
});
type CatalogEntry = z.infer<typeof entrySchema>;
type CatalogIndex = Map<string, CatalogEntry | null>;

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function pickNewestEntry(entries: CatalogEntry[]): CatalogEntry | undefined {
  if (!entries.length) return undefined;
  return [...entries].sort((a, b) => {
    const dateA = a.release_date ?? a.last_updated ?? "";
    const dateB = b.release_date ?? b.last_updated ?? "";
    if (dateA !== dateB) return dateB.localeCompare(dateA);
    return b.id.localeCompare(a.id, undefined, { numeric: true });
  })[0];
}

function matchCatalog(catalog: CatalogIndex, id: string) {
  const key = id.toLowerCase();
  const lookup = (candidate: string) =>
    catalog.get(candidate) ?? catalog.get(candidate.split("/").at(-1)!);
  const exact = lookup(key);
  // Gateways append routing/effort options. Do not strip version, preview, or product suffixes.
  const short = key.split("/").at(-1)!;
  const suffix = /^(?:gemini|claude|gpt|chatgpt|o[1-9]|deepseek|qwen|glm|grok)[.-]/.test(short)
    ? /(?:-(none|minimal|low|medium|high|xhigh|max|thinking|fast|tiered)|\((none|minimal|low|medium|high|xhigh|max|thinking|fast|tiered)\))$/
    : undefined;
  let effort: string | undefined;
  let speed: string | undefined;
  let nearest: CatalogEntry | undefined;
  let candidate = key;
  for (let count = 0; suffix && count < 3; count++) {
    const variant = candidate.match(suffix);
    if (!variant) break;
    const tier = (variant[1] ?? variant[2])!;
    if (tier === "fast" || tier === "tiered") speed ??= tier;
    else effort ??= tier;
    candidate = candidate.slice(0, -variant[0].length);
    nearest ??= lookup(candidate) ?? undefined;
  }
  if (exact) return { entry: exact, baseModel: false, effort, speed };
  if (nearest) return { entry: nearest, baseModel: true, effort, speed };

  // Versionless / -latest alias fallback (e.g. deepseek-flash -> deepseek-v4.1-flash, subq-savant-latest -> subq-savant-1.4).
  const strippedShort = candidate.split("/").at(-1)!;
  const deepseekAlias = /^deepseek-(flash|pro)$/.exec(strippedShort);
  const latestAlias = /^(.+)-latest$/.exec(strippedShort);
  const aliasPattern = deepseekAlias
    ? new RegExp(`^deepseek-v\\d+(?:\\.\\d+)?-${escapeRegExp(deepseekAlias[1]!)}$`)
    : latestAlias
      ? new RegExp(`^${escapeRegExp(latestAlias[1]!)}-[\\d.]+$`)
      : undefined;
  if (aliasPattern) {
    const candidates: CatalogEntry[] = [];
    for (const [entryKey, entry] of catalog.entries()) {
      if (!entry || entryKey.includes("/")) continue;
      if (aliasPattern.test(entryKey)) candidates.push(entry);
    }
    const matched = pickNewestEntry(candidates);
    if (matched) return { entry: matched, baseModel: true, effort, speed };
  }
}

const upstreamEntry = z.object({ id: z.string() });
const routerEntry = upstreamEntry.extend({
  name: z.string().trim().min(1).optional().catch(undefined),
  context_length: z.number().int().positive().max(10_000_000).optional().catch(undefined),
  supported_parameters: z.array(z.string()).optional().catch(undefined),
  architecture: z
    .object({ input_modalities: z.array(z.string()) })
    .optional()
    .catch(undefined),
});
const googleEntry = z.object({
  name: z.string(),
  supportedGenerationMethods: z.array(z.string()).optional(),
});
const googlePage = z.object({
  models: z.array(googleEntry).default([]),
  nextPageToken: z.string().optional(),
});
const dataPage = z.object({
  data: z.array(upstreamEntry),
  has_more: z.boolean().optional(),
  last_id: z.string().optional(),
});

async function readJson(response: Response, limit = 4 * 1024 * 1024): Promise<unknown> {
  if (!response.body) throw new Error("Empty response");
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let text = "";
  let bytes = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > limit) throw new Error("Response too large");
      text += decoder.decode(value, { stream: true });
    }
    return JSON.parse(text + decoder.decode());
  } finally {
    void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

export class ProviderDiscovery {
  private cached?: {
    until: number;
    entries: Map<string, CatalogEntry | null>;
    source: "primary" | "fallback";
  };
  private loading?: Promise<CatalogLoadResult> | undefined;

  constructor(private readonly request: typeof fetch = (...args) => fetch(...args)) {}

  private async detectGateway(base: string): Promise<NonNullable<ProviderProbeResult["gateway"]>> {
    const root = new URL(base);
    const prefix = root.pathname.replace(/\/+$/, "").replace(/\/v1$/, "");
    const markers = [
      ["/", "cliproxyapi", z.object({ message: z.literal("CLI Proxy API Server") })],
      [
        "/api/v1/settings/public",
        "sub2api",
        z.object({
          code: z.literal(0),
          data: z.object({
            site_name: z.string(),
            api_base_url: z.string(),
            registration_enabled: z.boolean(),
          }),
        }),
      ],
      [
        "/api/status",
        "newapi",
        z.object({
          success: z.literal(true),
          data: z.object({
            system_name: z.string(),
            version: z.string(),
            enable_drawing: z.boolean(),
          }),
        }),
      ],
    ] as const;
    const signal = AbortSignal.timeout(1800);
    const matches = await Promise.all(
      markers.map(async ([path, brand, schema]) => {
        const url = new URL(root);
        url.pathname = `${prefix}${path}`;
        try {
          const response = await this.request(url, { redirect: "error", signal });
          if (!response.ok || !response.headers.get("content-type")?.includes("application/json")) {
            void response.body?.cancel().catch(() => {});
            return;
          }
          if (schema.safeParse(await readJson(response, 256 * 1024)).success) return brand;
        } catch {
          // Detection is advisory; some reverse proxies hide these routes.
        }
      }),
    );
    const found = matches.filter((match) => match !== undefined);
    return found.length === 1 ? found[0]! : "unknown";
  }

  private catalog(): Promise<CatalogLoadResult> {
    if (this.cached && this.cached.until > Date.now()) {
      return Promise.resolve({ entries: this.cached.entries, source: this.cached.source });
    }
    return (this.loading ??= this.loadCatalog().finally(() => {
      this.loading = undefined;
    }));
  }

  private async fetchCatalogWithRetry(url: string, attempts = 2): Promise<CatalogIndex> {
    let lastError: unknown;
    for (let attempt = 1; attempt <= attempts; attempt++) {
      try {
        const response = await this.request(url, {
          redirect: "error",
          signal: AbortSignal.timeout(CATALOG_TIMEOUT_MS),
        });
        if (!response.ok) {
          void response.body?.cancel().catch(() => {});
          throw new Error(`HTTP ${response.status}`);
        }
        const raw = z
          .record(z.string(), z.unknown())
          .parse(await readJson(response, 12 * 1024 * 1024));
        const entries = parseCatalogEntries(raw);
        if (!entries.size) throw new Error("Empty catalog");
        return entries;
      } catch (error) {
        lastError = error;
        if (attempt < attempts) {
          await new Promise((resolve) => setTimeout(resolve, CATALOG_RETRY_DELAY_MS));
        }
      }
    }
    throw lastError;
  }

  private async loadCatalog(): Promise<CatalogLoadResult> {
    let primaryReason: string;
    try {
      const entries = await this.fetchCatalogWithRetry(PRIMARY_CATALOG_URL, 2);
      this.cached = { entries, until: Date.now() + 60 * 60_000, source: "primary" };
      return { entries, source: "primary" };
    } catch (error) {
      primaryReason = describeCatalogFailure(error);
    }

    let fallbackReason: string;
    try {
      const entries = await this.fetchCatalogWithRetry(FALLBACK_CATALOG_URL, 2);
      this.cached = { entries, until: Date.now() + 60 * 60_000, source: "fallback" };
      return {
        entries,
        source: "fallback",
        warning: `主目录 models.loveloli.de 获取失败（${primaryReason}），已自动回退到备用目录 models.dev。`,
      };
    } catch (error) {
      fallbackReason = describeCatalogFailure(error);
    }

    if (this.cached?.entries) {
      return {
        entries: this.cached.entries,
        source: "cache",
        warning: `主目录（${primaryReason}）与备用目录 models.dev（${fallbackReason}）暂不可用，已沿用上次缓存的模型目录。`,
      };
    }
    return {
      source: "unavailable",
      warning: `公共模型目录获取失败（主目录：${primaryReason}；备用 models.dev：${fallbackReason}），已回退到内置已知模型规格与默认窗口，可稍后重试。`,
    };
  }

  async probe(input: ProviderProbe): Promise<ProviderProbeResult> {
    const started = performance.now();
    const routerModels = new Map<string, z.infer<typeof routerEntry>>();
    const ids = input.adapter === "mock" ? ["mock-chat"] : await this.list(input, routerModels);
    const latencyMs = Math.round(performance.now() - started);
    const [gateway, catalogResult] = await Promise.all([
      input.adapter === "openai-compatible" && input.baseUrl && !isOpenRouterConnection(input)
        ? this.detectGateway(input.baseUrl)
        : undefined,
      input.includeModels && input.adapter !== "mock" ? this.catalog() : undefined,
    ]);
    if (!input.includeModels) return { latencyMs, gateway };
    const catalog = catalogResult?.entries;
    const models: ProviderModel[] = [];
    for (const id of [...new Set(ids.map((id) => id.trim()).filter(Boolean))].sort()) {
      const match = catalog && matchCatalog(catalog, id);
      const entry = match?.entry;
      const remote = routerModels.get(id);
      const params = remote?.supported_parameters;
      const contextWindow =
        remote?.context_length ?? entry?.limit?.context ?? lookupBuiltinContextWindow(id);
      const model = providerModelSchema.safeParse({
        remoteModelId: id,
        name: (remote?.name ?? entry?.name ?? id).slice(0, 100),
        contextWindow,
        ...((entry || remote) && {
          metadata: {
            catalogId: entry?.id ?? id,
            ...(match?.baseModel && { match: "base-model" }),
            effort: match?.effort,
            speed: match?.speed,
            tools: params?.includes("tools") ?? entry?.tool_call,
            reasoning: params?.includes("reasoning") ?? entry?.reasoning,
            temperature: params?.includes("temperature") ?? entry?.temperature,
            images:
              remote?.architecture?.input_modalities.includes("image") ??
              entry?.modalities?.input.includes("image"),
            releaseDate: entry?.release_date,
            lastUpdated: entry?.last_updated,
          },
        }),
      });
      if (model.success) models.push(model.data);
    }
    return {
      latencyMs,
      gateway,
      models,
      ...(input.adapter !== "mock" &&
        catalogResult && {
          catalogAvailable: Boolean(catalog),
          catalogSource: catalogResult.source,
          ...(catalogResult.warning && { catalogWarning: catalogResult.warning }),
        }),
    };
  }

  private async list(
    input: ProviderProbe,
    routerModels: Map<string, z.infer<typeof routerEntry>>,
  ): Promise<string[]> {
    const defaults = {
      openai: "https://api.openai.com/v1",
      anthropic: "https://api.anthropic.com/v1",
      google: "https://generativelanguage.googleapis.com/v1beta",
      deepseek: deepSeekBaseUrl,
    };
    const base =
      input.baseUrl ??
      chatEndpoint(input.adapter) ??
      (input.adapter in defaults ? defaults[input.adapter as keyof typeof defaults] : undefined);
    if (!base || !input.apiKey)
      throw new HttpError(400, "MISSING_CONNECTION", "请填写 API 地址和密钥");
    const google = input.adapter === "google";
    const anthropic = input.adapter === "anthropic";
    const url = new URL(base);
    const path = url.pathname.replace(/\/+$/, "");
    url.pathname = `${path}${google && !/\/v1(?:beta|alpha)?$/.test(path) ? "/v1beta" : ""}/models`;
    const headers: Record<string, string> = google
      ? { "x-goog-api-key": input.apiKey }
      : anthropic
        ? { "x-api-key": input.apiKey, "anthropic-version": "2023-06-01" }
        : { Authorization: `Bearer ${input.apiKey}` };
    const signal = AbortSignal.timeout(8000);
    const ids: string[] = [];
    const cursors = new Set<string>();
    try {
      const get = async (endpoint: URL) => {
        const response = await this.request(endpoint, { headers, signal, redirect: "error" });
        if (!response.ok) {
          void response.body?.cancel().catch(() => {});
          if (response.status === 401 || response.status === 403)
            throw new HttpError(
              502,
              "PROVIDER_KEY_REJECTED",
              "供应商拒绝认证，请检查 API key 与权限",
            );
          if (response.status === 429)
            throw new HttpError(
              502,
              "PROVIDER_RATE_LIMITED",
              "供应商限流或配额不足，暂时无法验证密钥",
            );
          throw new HttpError(
            502,
            "MODEL_LIST_FAILED",
            `上游模型列表返回 HTTP ${response.status}，请检查 API 地址及协议`,
          );
        }
        return readJson(response);
      };
      const openRouter = isOpenRouterConnection(input);
      // OpenRouter's public model list accepts unauthenticated requests.
      if (openRouter && url.origin === new URL(chatEndpoints.openrouter).origin) {
        z.object({ data: z.object({}) }).parse(await get(new URL("key", url)));
        if (!input.includeModels) return [];
      }
      for (let pageNumber = 0; pageNumber < 50; pageNumber++) {
        const json = await get(url);
        let cursor: string | undefined;
        if (google) {
          const page = googlePage.parse(json);
          ids.push(
            ...page.models
              .filter(
                (item) =>
                  !item.supportedGenerationMethods ||
                  item.supportedGenerationMethods.includes("generateContent"),
              )
              .map((item) => item.name.replace(/^models\//, "")),
          );
          cursor = page.nextPageToken;
        } else {
          if (openRouter) {
            const page = z.object({ data: z.array(routerEntry) }).parse(json);
            for (const item of page.data) routerModels.set(item.id.trim(), item);
            return [...routerModels.keys()];
          }
          const page = dataPage.parse(json);
          ids.push(...page.data.map((item) => item.id));
          cursor = anthropic && page.has_more ? page.last_id : undefined;
        }
        if (!input.includeModels || !cursor) return ids;
        if (cursors.has(cursor)) throw new Error("Repeated pagination cursor");
        cursors.add(cursor);
        url.searchParams.set(google ? "pageToken" : "after_id", cursor);
      }
      throw new Error("Too many pages");
    } catch (error) {
      if (error instanceof HttpError) throw error;
      throw new HttpError(
        502,
        "MODEL_LIST_FAILED",
        "无法读取上游模型列表，请检查网络、地址和接口协议",
      );
    }
  }
}
