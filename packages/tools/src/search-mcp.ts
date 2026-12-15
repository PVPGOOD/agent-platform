import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { CallToolResultSchema } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";

export const webSearchName = "web_search";
export const webSearchDescription =
  "并行搜索 Exa、Tavily（在 scope=news 且未限域名时同时并发聚合免费实时的 Google News RSS），适合定位官网、官方公告、博客、状态页及近期国内外事件、行业/产品/游戏动态。支持 depth='standard'（默认，已含加长摘要）或 depth='deep'（Tavily advanced 多段上下文 + Exa 深摘录，单次最多返回 10 条高密度证据，适合需要深度细节、时间线、参数规格或政策条文的问题，可直接省去多轮串行 web_fetch）。鼓励单轮并发 2–3 个互补关键词（如中英文并行或按子维度拆分）提速。非科技社区/开源生态话题不必调 info_search；搜索摘要已覆盖关键事实与日期时直接归类汇总并附链接，仅在关键原文缺失时再定向 web_fetch。已有明确 GitHub 仓库或网页 URL 时优先直接读取对应来源。不要传会话隐私或密钥。";
const date = z.iso.date();
const timeRangeValues = ["24h", "7d", "14d", "30d", "90d", "1y", "2y", "custom"] as const;
const scopeValues = ["concept", "docs", "news", "publication", "finance", "general"] as const;

function shanghaiToday(): string {
  return new Intl.DateTimeFormat("sv-SE", {
    timeZone: "Asia/Shanghai",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date());
}

function shiftDateDays(isoDate: string, days: number): string {
  const ms = Date.parse(`${isoDate}T00:00:00Z`) + days * 86_400_000;
  return new Date(ms).toISOString().slice(0, 10);
}

export function resolveSearchFilters(input: SearchInput): {
  scope: (typeof scopeValues)[number];
  topic: "general" | "news" | "finance" | "publication";
  timeRange: (typeof timeRangeValues)[number] | null;
  startDate: string | undefined;
  endDate: string | undefined;
} {
  const scope = input.scope ?? input.topic ?? "general";
  const topic: "general" | "news" | "finance" | "publication" =
    scope === "news" || scope === "finance" || scope === "publication" ? scope : "general";
  const timeRange = input.timeRange ?? null;
  if (timeRange && timeRange !== "custom") {
    const today = shanghaiToday();
    const daysMap: Record<Exclude<(typeof timeRangeValues)[number], "custom">, number> = {
      "24h": 1,
      "7d": 7,
      "14d": 14,
      "30d": 30,
      "90d": 90,
      "1y": 365,
      "2y": 730,
    };
    return {
      scope,
      topic,
      timeRange,
      startDate: input.startDate ?? shiftDateDays(today, -daysMap[timeRange]),
      endDate: input.endDate ?? today,
    };
  }
  return {
    scope,
    topic,
    timeRange,
    startDate: input.startDate,
    endDate: input.endDate,
  };
}

export const searchInput = z
  .strictObject({
    query: z.string().trim().min(2).max(400).describe("公开检索词（实体、术语、技术关键词）"),
    scope: z
      .enum(scopeValues)
      .optional()
      .describe(
        "检索范围（强烈建议必填）：concept（概念与现状）、docs（官方文档与技术）、news（近期动态）、publication（学术论文）、finance（财经）、general（综合）",
      ),
    timeRange: z
      .enum(timeRangeValues)
      .optional()
      .describe(
        "时间窗（强烈建议必填）：24h / 7d / 14d / 30d / 90d / 1y / 2y / custom；非 custom 时自动按 Asia/Shanghai 当前日期换算绝对日期区间",
      ),
    topic: z
      .enum(["general", "news", "finance", "publication"])
      .optional()
      .describe("兼容字段（同 scope 的子集）"),
    startDate: date.optional().describe("最早发布日期 YYYY-MM-DD（timeRange=custom 时使用）"),
    endDate: date.optional().describe("最晚发布日期 YYYY-MM-DD（timeRange=custom 时使用）"),
    domains: z
      .array(
        z
          .string()
          .toLowerCase()
          .max(100)
          .regex(/^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z][a-z0-9-]*$/),
      )
      .max(10)
      .optional()
      .describe("仅限这些公开来源域名及其子域名，不传 URL"),
    depth: z
      .enum(["standard", "deep", "basic", "advanced"])
      .optional()
      .describe(
        "检索深度：standard（默认，快速且含加长摘要）或 deep（深检索：返回更长多段正文摘录与更多结果，适合事件深度梳理、技术细节、参数/价格对比等，减少后续 web_fetch 往返）",
      ),
  })
  .refine(
    ({ startDate, endDate }) => !startDate || !endDate || startDate <= endDate,
    "开始日期不能晚于结束日期",
  );
export const searchInputSchema = z.toJSONSchema(searchInput, { io: "input" });
export type SearchInput = z.infer<typeof searchInput>;
export type SearchProvider = "exa" | "tavily";
export type SearchResultProvider = SearchProvider | "google_news";
export type SearchHealth = "ok" | "auth" | "limited" | "unavailable";
type Hit = { title: string; url: string; snippet: string; publishedAt: string | null };
type ProviderResult = { status: SearchHealth; hits: Hit[] };
type Keys = Partial<Record<SearchProvider, string | readonly string[]>>;
const providers = ["exa", "tavily"] as const;
const AUTHORITATIVE_NEWS_HOST =
  /(?:^|\.)(?:reuters\.com|apnews\.com|bbc\.(?:com|co\.uk)|zaobao\.com\.sg|aljazeera\.com|channelnewsasia\.com|theguardian\.com|nhk\.or\.jp|dw\.com|bloomberg\.com|ft\.com|economist\.com|thejakartapost\.com|straitstimes\.com|nikkei\.com|xinhuanet\.com|news\.cn|caixin\.com|thepaper\.cn|un\.org|who\.int|gov\.[a-z]{2}|go\.[a-z]{2}|gov)$/i;
const LOW_SIGNAL_NEWS_HOST =
  /(?:^|\.)(?:sohu\.com|baijiahao\.baidu\.com|10jqka\.com\.cn|eastmoney\.com|sina\.com\.cn|163\.com|qq\.com)$/i;

function decodeXmlEntities(raw: string): string {
  return raw
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function normalizeTitleFingerprint(title: string): string {
  return title
    .toLowerCase()
    .replace(/\s*[-|–—｜]\s*[^-|–—｜]{2,30}$/u, "")
    .replace(/[^\p{L}\p{N}]+/gu, "")
    .slice(0, 32);
}

function newsAuthorityAdjustment(url: string, topic: string): number {
  if (topic !== "news") return 0;
  try {
    const host = new URL(url).hostname;
    if (AUTHORITATIVE_NEWS_HOST.test(host)) return 0.06;
    if (LOW_SIGNAL_NEWS_HOST.test(host)) return -0.08;
  } catch {
    // Ignore malformed URL.
  }
  return 0;
}

export function parseGoogleNewsRss(
  xml: string,
  limit: number,
  startDate?: string,
  endDate?: string,
): Hit[] {
  const hits: Hit[] = [];
  for (const match of xml.matchAll(/<item>([\s\S]*?)<\/item>/gi)) {
    if (hits.length >= limit) break;
    const block = match[1] ?? "";
    const rawTitle = block.match(/<title>([\s\S]*?)<\/title>/i)?.[1];
    const rawLink = block.match(/<link>([\s\S]*?)<\/link>/i)?.[1];
    const rawPubDate = block.match(/<pubDate>([\s\S]*?)<\/pubDate>/i)?.[1];
    const rawSource = block.match(/<source[^>]*>([\s\S]*?)<\/source>/i)?.[1];
    const title = rawTitle ? decodeXmlEntities(rawTitle) : "";
    const link = rawLink ? decodeXmlEntities(rawLink) : "";
    if (!title || !link || !URL.canParse(link)) continue;
    const parsedUrl = new URL(link);
    if (!["https:", "http:"].includes(parsedUrl.protocol)) continue;
    const ts = rawPubDate ? Date.parse(decodeXmlEntities(rawPubDate)) : NaN;
    const publishedAt = Number.isFinite(ts) ? new Date(ts).toISOString().slice(0, 10) : null;
    if (
      publishedAt &&
      ((startDate && publishedAt < startDate) || (endDate && publishedAt > endDate))
    )
      continue;
    const sourceName = rawSource ? decodeXmlEntities(rawSource) : "";
    hits.push({
      url: parsedUrl.href,
      title: title.slice(0, 160),
      snippet: (sourceName ? `来源：${sourceName} | ${title}` : title).slice(0, 500),
      publishedAt,
    });
  }
  return hits;
}
const hitSchema = z.object({
  url: z.string().max(1500),
  title: z.string().nullish(),
  highlights: z.array(z.string()).nullish(),
  text: z.string().nullish(),
  content: z.string().nullish(),
  publishedDate: z.string().nullish(),
  published_date: z.string().nullish(),
});
const responseSchema = z.object({ results: z.array(z.unknown()) });

export class HybridSearch {
  constructor(private readonly request: typeof fetch = fetch) {}

  async provider(
    id: SearchProvider,
    key: string,
    input: SearchInput,
    limit: number,
    signal?: AbortSignal,
  ): Promise<ProviderResult> {
    const isDeep = input.depth === "deep" || input.depth === "advanced";
    const deadline = AbortSignal.timeout(isDeep ? 10_000 : 8_000);
    const { query, domains } = input;
    const { topic, startDate, endDate } = resolveSearchFilters(input);
    const options =
      id === "exa"
        ? {
            query,
            type: "auto",
            numResults: limit,
            contents: isDeep
              ? {
                  highlights: { numSentences: 4, highlightsPerUrl: 3 },
                  text: { maxCharacters: 1600 },
                }
              : { highlights: { numSentences: 3, highlightsPerUrl: 2 } },
            ...(topic === "news" || topic === "publication" ? { category: topic } : {}),
            ...(startDate ? { startPublishedDate: `${startDate}T00:00:00.000Z` } : {}),
            ...(endDate ? { endPublishedDate: `${endDate}T23:59:59.999Z` } : {}),
            ...(domains?.length ? { includeDomains: domains } : {}),
          }
        : {
            query,
            search_depth: isDeep ? "advanced" : "basic",
            max_results: limit,
            include_answer: false,
            include_published_date: true,
            ...(isDeep ? { chunks_per_source: 3 } : {}),
            ...(topic === "news" || topic === "finance" ? { topic } : {}),
            ...(startDate ? { start_date: startDate } : {}),
            ...(endDate ? { end_date: endDate } : {}),
            ...(domains?.length ? { include_domains: domains } : {}),
          };
    try {
      const response = await this.request(
        id === "exa" ? "https://api.exa.ai/search" : "https://api.tavily.com/search",
        {
          method: "POST",
          redirect: "error",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${key}` },
          body: JSON.stringify(options),
          signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
        },
      );
      if (!response.ok) {
        await response.body?.cancel();
        return {
          status: [401, 403].includes(response.status)
            ? "auth"
            : [402, 429, 432, 433].includes(response.status)
              ? "limited"
              : "unavailable",
          hits: [],
        };
      }
      if (!response.body) return { status: "unavailable", hits: [] };
      const chunks: Uint8Array[] = [];
      let bytes = 0;
      for await (const chunk of response.body) {
        bytes += chunk.length;
        if (bytes > 512_000) throw new Error("Search response too large");
        chunks.push(chunk);
      }
      const data = responseSchema.parse(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      const hits = data.results.slice(0, limit).flatMap((raw): Hit[] => {
        const hit = hitSchema.safeParse(raw);
        if (!hit.success || !URL.canParse(hit.data.url)) return [];
        const url = new URL(hit.data.url);
        if (!["https:", "http:"].includes(url.protocol) || url.username || url.password) return [];
        if (
          domains?.length &&
          !domains.some((domain) => url.hostname === domain || url.hostname.endsWith(`.${domain}`))
        )
          return [];
        const rawDate = hit.data.publishedDate ?? hit.data.published_date;
        const timestamp = rawDate ? Date.parse(rawDate) : NaN;
        const publishedAt = Number.isFinite(timestamp)
          ? new Date(timestamp).toISOString().slice(0, 10)
          : null;
        if (
          publishedAt &&
          ((startDate && publishedAt < startDate) || (endDate && publishedAt > endDate))
        )
          return [];
        url.hash = "";
        for (const param of [...url.searchParams.keys()])
          if (/^(utm_.+|gclid|fbclid)$/i.test(param)) url.searchParams.delete(param);
        url.searchParams.sort();
        if (url.pathname !== "/") url.pathname = url.pathname.replace(/\/+$/, "");
        const snippetLimit = isDeep ? 1_400 : 900;
        const primarySnippet = hit.data.highlights?.join(" … ") ?? hit.data.content ?? "";
        const rawSnippet =
          isDeep && hit.data.text && primarySnippet.length < 700
            ? [primarySnippet, hit.data.text].filter(Boolean).join("\n")
            : primarySnippet || (hit.data.text ?? "");
        return [
          {
            url: url.href,
            title: (hit.data.title || url.hostname).slice(0, 160),
            snippet: rawSnippet.slice(0, snippetLimit),
            publishedAt,
          },
        ];
      });
      return { status: "ok", hits };
    } catch {
      signal?.throwIfAborted();
      return { status: "unavailable", hits: [] };
    }
  }

  async googleNews(
    input: SearchInput,
    limit: number,
    signal?: AbortSignal,
  ): Promise<ProviderResult> {
    const deadline = AbortSignal.timeout(4_500);
    const { timeRange, startDate, endDate } = resolveSearchFilters(input);
    const whenToken =
      timeRange === "24h"
        ? " when:1d"
        : timeRange === "7d" || timeRange === "14d" || timeRange === "30d" || timeRange === "90d"
          ? ` when:${timeRange}`
          : timeRange === "1y"
            ? " when:1y"
            : "";
    const hasCjk = /[\u4e00-\u9fff]/.test(input.query);
    const locale = hasCjk ? "hl=zh-CN&gl=CN&ceid=CN:zh-Hans" : "hl=en-US&gl=US&ceid=US:en";
    const url = `https://news.google.com/rss/search?q=${encodeURIComponent(`${input.query}${whenToken}`)}&${locale}`;
    try {
      const response = await this.request(url, {
        method: "GET",
        headers: { Accept: "application/rss+xml, application/xml, text/xml" },
        signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
      });
      if (!response.ok) {
        await response.body?.cancel();
        return { status: "unavailable", hits: [] };
      }
      if (!response.body) return { status: "unavailable", hits: [] };
      const chunks: Uint8Array[] = [];
      let bytes = 0;
      for await (const chunk of response.body) {
        bytes += chunk.length;
        if (bytes > 512_000) break;
        chunks.push(chunk);
      }
      const xml = Buffer.concat(chunks).toString("utf8");
      const hits = parseGoogleNewsRss(xml, limit, startDate, endDate);
      return hits.length > 0 ? { status: "ok", hits } : { status: "unavailable", hits: [] };
    } catch {
      signal?.throwIfAborted();
      return { status: "unavailable", hits: [] };
    }
  }

  async search(input: SearchInput, keys: Keys, signal: AbortSignal) {
    const resolved = resolveSearchFilters(input);
    const isNews = resolved.topic === "news";
    const isDeep = input.depth === "deep" || input.depth === "advanced";
    const perProviderLimit = isDeep || isNews ? 8 : 6;
    const useGoogleNews = isNews && !input.domains?.length;
    const [responses, googleNewsResult] = await Promise.all([
      Promise.all(
        providers.map(async (id) => {
          const configured = keys[id];
          const candidates = typeof configured === "string" ? [configured] : (configured ?? []);
          let result: ProviderResult | null = null;
          for (const key of candidates.slice(0, 2)) {
            signal.throwIfAborted();
            result = await this.provider(id, key, input, perProviderLimit, signal);
            if (result.status !== "auth" && result.status !== "limited") break;
          }
          return result;
        }),
      ),
      useGoogleNews
        ? this.googleNews(input, 6, signal)
        : Promise.resolve<ProviderResult | null>(null),
    ]);
    signal.throwIfAborted();
    if (!responses.some((entry) => entry?.status === "ok") && googleNewsResult?.status !== "ok")
      throw new Error("Search providers unavailable");
    const hits = new Map<string, Hit & { providers: SearchResultProvider[]; score: number }>();
    const titleFingerprints = new Set<string>();
    responses.forEach((entry, index) =>
      entry?.hits.forEach((hit, rank) => {
        const id = providers[index]!;
        const existing = hits.get(hit.url);
        if (existing?.providers.includes(id)) return;
        const fp = normalizeTitleFingerprint(hit.title);
        if (fp.length >= 6) titleFingerprints.add(fp);
        if (existing) {
          existing.providers.push(id);
          existing.score += 1 / (rank + 4);
          existing.snippet ||= hit.snippet;
          existing.publishedAt ??= hit.publishedAt;
        } else hits.set(hit.url, { ...hit, providers: [id], score: 1 / (rank + 4) });
      }),
    );
    if (googleNewsResult?.status === "ok") {
      googleNewsResult.hits.forEach((hit, rank) => {
        const fp = normalizeTitleFingerprint(hit.title);
        if ((fp.length >= 6 && titleFingerprints.has(fp)) || hits.has(hit.url)) return;
        if (fp.length >= 6) titleFingerprints.add(fp);
        // Slightly lower base score than direct article URLs from Exa/Tavily so Google News
        // complements event breadth and serves as a zero-cost fallback without crowding out direct links.
        hits.set(hit.url, { ...hit, providers: ["google_news"], score: 0.72 / (rank + 4) });
      });
    }
    const sorted = [...hits.values()].sort((a, b) => {
      if (resolved.startDate || resolved.endDate || isNews) {
        const freshness = (hit: Hit) => {
          if (!hit.publishedAt) return -0.2;
          const age = Math.max(
            0,
            (Date.parse(resolved.endDate ?? new Date().toISOString()) -
              Date.parse(hit.publishedAt)) /
              86_400_000,
          );
          return 0.12 / (1 + age / 14);
        };
        return (
          b.score +
          freshness(b) +
          newsAuthorityAdjustment(b.url, resolved.topic) -
          (a.score + freshness(a) + newsAuthorityAdjustment(a.url, resolved.topic))
        );
      }
      return b.score - a.score;
    });
    const maxResults = isDeep || isNews ? 10 : 8;
    const totalSnippetBudget = isDeep ? 11_000 : 8_000;
    let usedSnippetChars = 0;
    const hostCounts = new Map<string, number>();
    const selected: (Hit & { providers: SearchResultProvider[]; score: number })[] = [];
    for (const hit of sorted) {
      if (selected.length >= maxResults) break;
      if (isNews && !input.domains?.length) {
        try {
          const host = new URL(hit.url).hostname;
          const cap = host === "news.google.com" ? 3 : 2;
          const used = hostCounts.get(host) ?? 0;
          if (used >= cap) continue;
          hostCounts.set(host, used + 1);
        } catch {
          // Ignore malformed URL.
        }
      }
      const remaining = Math.max(240, totalSnippetBudget - usedSnippetChars);
      const trimmedHit =
        hit.snippet.length > remaining ? { ...hit, snippet: hit.snippet.slice(0, remaining) } : hit;
      usedSnippetChars += trimmedHit.snippet.length;
      selected.push(trimmedHit);
    }
    return {
      untrusted: true,
      retrievedAt: new Date().toISOString(),
      filters: {
        scope: resolved.scope,
        topic: resolved.topic,
        timeRange: resolved.timeRange,
        startDate: resolved.startDate ?? null,
        endDate: resolved.endDate ?? null,
        domains: input.domains ?? [],
      },
      sources: selected.map(({ score: _, ...hit }) => hit),
      providers: {
        exa: responses[0]?.status ?? ("not_configured" as const),
        tavily: responses[1]?.status ?? ("not_configured" as const),
        ...(googleNewsResult?.status === "ok" ? { google_news: "ok" as const } : {}),
      },
    };
  }
}

// Use MCP in-process; do not expose a separate HTTP listener or bypass ToolRegistry.
export async function callSearchMcp(
  search: HybridSearch,
  keys: Keys,
  input: SearchInput,
  signal: AbortSignal,
) {
  const server = new McpServer({ name: "hybrid-web-search", version: "1.0.0" });
  const client = new Client({ name: "agent-platform", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  server.registerTool(
    webSearchName,
    {
      description: webSearchDescription,
      inputSchema: searchInput,
      annotations: { readOnlyHint: true },
    },
    async (args, extra) => ({
      content: [
        {
          type: "text",
          text: JSON.stringify(
            await search.search(
              searchInput.parse(args),
              keys,
              AbortSignal.any([signal, extra.signal]),
            ),
          ),
        },
      ],
    }),
  );
  try {
    await server.connect(serverTransport);
    await client.connect(clientTransport, { signal });
    const result = await client.request(
      { method: "tools/call", params: { name: webSearchName, arguments: input } },
      CallToolResultSchema,
      { signal },
    );
    if (result.isError) throw new Error("混合搜索失败，请检查供应商健康状态");
    return {
      source: "hybrid-web-search",
      untrusted: true,
      text: result.content.flatMap((entry) => (entry.type === "text" ? [entry.text] : [])),
    };
  } finally {
    await client.close();
    await server.close();
  }
}
