import { z } from "zod";
import {
  providerModelSchema,
  type ProviderModel,
  type ProviderProbe,
  type ProviderProbeResult,
} from "@agent-platform/api-contracts";
import { deepSeekBaseUrl } from "@agent-platform/models";
import { HttpError } from "./errors.js";

const catalogUrl = "https://models.loveloli.de/models.json";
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
  private cached?: { until: number; entries: Map<string, CatalogEntry | null> };
  private loading?: Promise<Map<string, CatalogEntry | null> | undefined> | undefined;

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

  private catalog() {
    if (this.cached && this.cached.until > Date.now()) return Promise.resolve(this.cached.entries);
    return (this.loading ??= this.loadCatalog().finally(() => {
      this.loading = undefined;
    }));
  }

  private async loadCatalog() {
    try {
      const response = await this.request(catalogUrl, {
        redirect: "error",
        signal: AbortSignal.timeout(4000),
      });
      if (!response.ok) {
        void response.body?.cancel().catch(() => {});
        return;
      }
      const raw = z.record(z.string(), z.unknown()).parse(await readJson(response));
      const entries = new Map<string, CatalogEntry | null>();
      for (const value of Object.values(raw)) {
        const result = entrySchema.safeParse(value);
        if (!result.success) continue;
        const entry = result.data;
        const key = entry.id.toLowerCase();
        entries.set(key, entry);
        const short = key.split("/").at(-1)!;
        if (short !== key) entries.set(short, entries.has(short) ? null : entry);
      }
      if (!entries.size) return;
      this.cached = { entries, until: Date.now() + 60 * 60_000 };
      return entries;
    } catch {
      return this.cached?.entries;
    }
  }

  async probe(input: ProviderProbe): Promise<ProviderProbeResult> {
    const started = performance.now();
    const ids = input.adapter === "mock" ? ["mock-chat"] : await this.list(input);
    const latencyMs = Math.round(performance.now() - started);
    const [gateway, catalog] = await Promise.all([
      input.adapter === "openai-compatible" && input.baseUrl
        ? this.detectGateway(input.baseUrl)
        : undefined,
      input.includeModels && input.adapter !== "mock" ? this.catalog() : undefined,
    ]);
    if (!input.includeModels) return { latencyMs, gateway };
    const models: ProviderModel[] = [];
    for (const id of [...new Set(ids.map((id) => id.trim()).filter(Boolean))].sort()) {
      const match = catalog && matchCatalog(catalog, id);
      const entry = match?.entry;
      const model = providerModelSchema.safeParse({
        remoteModelId: id,
        name: entry?.name ?? id.slice(0, 100),
        contextWindow: entry?.limit?.context,
        ...(entry && {
          metadata: {
            catalogId: entry.id,
            ...(match?.baseModel && { match: "base-model" }),
            effort: match?.effort,
            speed: match?.speed,
            tools: entry.tool_call,
            reasoning: entry.reasoning,
            temperature: entry.temperature,
            images: entry.modalities?.input.includes("image"),
            releaseDate: entry.release_date,
            lastUpdated: entry.last_updated,
          },
        }),
      });
      if (model.success) models.push(model.data);
    }
    return {
      latencyMs,
      gateway,
      models,
      ...(input.adapter !== "mock" && { catalogAvailable: Boolean(catalog) }),
    };
  }

  private async list(input: ProviderProbe): Promise<string[]> {
    const defaults = {
      openai: "https://api.openai.com/v1",
      anthropic: "https://api.anthropic.com/v1",
      google: "https://generativelanguage.googleapis.com/v1beta",
      deepseek: deepSeekBaseUrl,
    };
    const base =
      input.baseUrl ??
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
      for (let pageNumber = 0; pageNumber < 50; pageNumber++) {
        const response = await this.request(url, { headers, signal, redirect: "error" });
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
        const json = await readJson(response);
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
