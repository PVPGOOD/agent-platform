import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { CallToolResultSchema } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";

export const webSearchName = "web_search";
export const webSearchDescription =
  "多源交叉并行搜索：聚合 Exa、Tavily 与免费公开检索源（Bing Web/News RSS、Hacker News Algolia 社区讨论、Google News RSS，以及按 scope 自动联动 Wikipedia 概念与 arXiv 论文），自动去重并对多源交叉印证结果加权排序。适合定位官网、官方定价/公告、社区实测、国内外动态与学术/技术资料。支持 depth='standard'（默认，已含加长摘要）或 depth='deep'（多段深摘录，单次最多 12 条高密度证据，减少串行 web_fetch）。鼓励单轮并发 2–3 个互补关键词（如不限时间窗实体/官网检索 + 带时间窗近期状态检索）。搜索摘要已覆盖关键事实与日期时直接汇总附链接，仅关键原文缺失时定向 web_fetch。已有明确 GitHub 仓库或网页 URL 时优先直接读取对应来源。不要传会话隐私或密钥。";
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
        "时间窗（按需选填）：24h / 7d / 14d / 30d / 90d / 1y / 2y / custom。查近期新闻/最新动态/是否变更时建议传入；做实体识别、冷门词消歧或查常驻官网/定价/文档页时建议留空不传，避免过滤掉常驻页面",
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
export type SearchResultProvider =
  SearchProvider | "google_news" | "bing_web" | "bing_news" | "hn_algolia" | "wikipedia" | "arxiv";
export type SearchHealth = "ok" | "auth" | "limited" | "unavailable";
const FREE_USER_AGENT = "agent-platform/0.7 (+https://github.com/PVPGOOD/agent-platform)";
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

function normalizeHitUrl(rawUrl: string): string | null {
  let candidate = rawUrl.trim();
  if (!candidate || !URL.canParse(candidate)) return null;
  let parsed = new URL(candidate);
  if (
    parsed.hostname.endsWith("bing.com") &&
    parsed.pathname.toLowerCase().includes("/news/apiclick")
  ) {
    const unwrapped = parsed.searchParams.get("url");
    if (unwrapped && URL.canParse(unwrapped)) {
      candidate = unwrapped;
      parsed = new URL(candidate);
    }
  }
  if (!["https:", "http:"].includes(parsed.protocol) || parsed.username || parsed.password) {
    return null;
  }
  parsed.hash = "";
  for (const param of [...parsed.searchParams.keys()]) {
    if (/^(utm_.+|gclid|fbclid)$/i.test(param)) parsed.searchParams.delete(param);
  }
  parsed.searchParams.sort();
  if (parsed.pathname !== "/") parsed.pathname = parsed.pathname.replace(/\/+$/, "");
  return parsed.href;
}

function matchesDomains(urlHref: string, domains?: readonly string[]): boolean {
  if (!domains?.length) return true;
  try {
    const host = new URL(urlHref).hostname.toLowerCase();
    return domains.some((domain) => host === domain || host.endsWith(`.${domain}`));
  } catch {
    return false;
  }
}

export function parseBingRss(
  xml: string,
  limit: number,
  options?: { startDate?: string; endDate?: string; domains?: readonly string[] },
): Hit[] {
  const hits: Hit[] = [];
  for (const match of xml.matchAll(/<item>([\s\S]*?)<\/item>/gi)) {
    if (hits.length >= limit) break;
    const block = match[1] ?? "";
    const rawTitle = block.match(/<title>([\s\S]*?)<\/title>/i)?.[1];
    const rawLink = block.match(/<link>([\s\S]*?)<\/link>/i)?.[1];
    const rawDesc = block.match(/<description>([\s\S]*?)<\/description>/i)?.[1];
    const rawPubDate = block.match(/<pubDate>([\s\S]*?)<\/pubDate>/i)?.[1];
    const rawSource = block.match(/<News:Source>([\s\S]*?)<\/News:Source>/i)?.[1];
    const title = rawTitle ? decodeXmlEntities(rawTitle) : "";
    const link = rawLink ? normalizeHitUrl(decodeXmlEntities(rawLink)) : null;
    if (!title || !link || !matchesDomains(link, options?.domains)) continue;
    const ts = rawPubDate ? Date.parse(decodeXmlEntities(rawPubDate)) : NaN;
    const publishedAt = Number.isFinite(ts) ? new Date(ts).toISOString().slice(0, 10) : null;
    if (
      publishedAt &&
      ((options?.startDate && publishedAt < options.startDate) ||
        (options?.endDate && publishedAt > options.endDate))
    ) {
      continue;
    }
    const desc = rawDesc ? decodeXmlEntities(rawDesc) : "";
    const source = rawSource ? decodeXmlEntities(rawSource) : "";
    const snippet = [source ? `来源：${source}` : "", desc || title]
      .filter(Boolean)
      .join(" · ")
      .slice(0, 900);
    hits.push({
      url: link,
      title: title.slice(0, 160),
      snippet,
      publishedAt,
    });
  }
  return hits;
}

export function parseHnAlgolia(
  payload: unknown,
  limit: number,
  options?: { startDate?: string; endDate?: string; domains?: readonly string[] },
): Hit[] {
  if (!payload || typeof payload !== "object") return [];
  const rawHits = (payload as { hits?: unknown }).hits;
  if (!Array.isArray(rawHits)) return [];
  const hits: Hit[] = [];
  for (const raw of rawHits) {
    if (hits.length >= limit) break;
    if (!raw || typeof raw !== "object") continue;
    const rec = raw as Record<string, unknown>;
    const objectId = typeof rec.objectID === "string" ? rec.objectID : "";
    const storyUrl =
      typeof rec.url === "string" && rec.url.trim()
        ? rec.url.trim()
        : typeof rec.story_url === "string" && rec.story_url.trim()
          ? rec.story_url.trim()
          : objectId
            ? `https://news.ycombinator.com/item?id=${objectId}`
            : "";
    const url = normalizeHitUrl(storyUrl);
    if (!url || !matchesDomains(url, options?.domains)) continue;
    const createdAt = typeof rec.created_at === "string" ? rec.created_at : "";
    const ts = createdAt ? Date.parse(createdAt) : NaN;
    const publishedAt = Number.isFinite(ts) ? new Date(ts).toISOString().slice(0, 10) : null;
    if (
      publishedAt &&
      ((options?.startDate && publishedAt < options.startDate) ||
        (options?.endDate && publishedAt > options.endDate))
    ) {
      continue;
    }
    const title = String(rec.title ?? rec.story_title ?? "").trim();
    const comment = typeof rec.comment_text === "string" ? decodeXmlEntities(rec.comment_text) : "";
    const storyText = typeof rec.story_text === "string" ? decodeXmlEntities(rec.story_text) : "";
    const points = typeof rec.points === "number" ? `${rec.points} pts` : "";
    const comments = typeof rec.num_comments === "number" ? `${rec.num_comments} comments` : "";
    const meta = [points, comments].filter(Boolean).join(" · ");
    const body = comment || storyText || title;
    if (!title && !body) continue;
    hits.push({
      url,
      title: (title || body).slice(0, 160),
      snippet: [meta ? `HN (${meta})` : "Hacker News", body]
        .filter(Boolean)
        .join(" · ")
        .slice(0, 900),
      publishedAt,
    });
  }
  return hits;
}

export function parseWikipediaSearch(payload: unknown, lang: "zh" | "en", limit: number): Hit[] {
  if (!payload || typeof payload !== "object") return [];
  const results = (payload as { query?: { search?: unknown } }).query?.search;
  if (!Array.isArray(results)) return [];
  const hits: Hit[] = [];
  for (const raw of results) {
    if (hits.length >= limit) break;
    if (!raw || typeof raw !== "object") continue;
    const rec = raw as Record<string, unknown>;
    const title = typeof rec.title === "string" ? rec.title.trim() : "";
    if (!title) continue;
    const snippet = typeof rec.snippet === "string" ? decodeXmlEntities(rec.snippet) : title;
    const ts = typeof rec.timestamp === "string" ? Date.parse(rec.timestamp) : NaN;
    const publishedAt = Number.isFinite(ts) ? new Date(ts).toISOString().slice(0, 10) : null;
    hits.push({
      url: `https://${lang}.wikipedia.org/wiki/${encodeURIComponent(title.replace(/ /g, "_"))}`,
      title: `${title} - Wikipedia`.slice(0, 160),
      snippet: snippet.slice(0, 900),
      publishedAt,
    });
  }
  return hits;
}

export function parseArxivAtom(
  xml: string,
  limit: number,
  options?: { startDate?: string; endDate?: string },
): Hit[] {
  const hits: Hit[] = [];
  for (const match of xml.matchAll(/<entry>([\s\S]*?)<\/entry>/gi)) {
    if (hits.length >= limit) break;
    const block = match[1] ?? "";
    const rawId = block.match(/<id>([\s\S]*?)<\/id>/i)?.[1];
    const rawTitle = block.match(/<title>([\s\S]*?)<\/title>/i)?.[1];
    const rawSummary = block.match(/<summary>([\s\S]*?)<\/summary>/i)?.[1];
    const rawPublished = block.match(/<published>([\s\S]*?)<\/published>/i)?.[1];
    const url = rawId ? normalizeHitUrl(decodeXmlEntities(rawId)) : null;
    const title = rawTitle ? decodeXmlEntities(rawTitle) : "";
    if (!url || !title) continue;
    const ts = rawPublished ? Date.parse(decodeXmlEntities(rawPublished)) : NaN;
    const publishedAt = Number.isFinite(ts) ? new Date(ts).toISOString().slice(0, 10) : null;
    if (
      publishedAt &&
      ((options?.startDate && publishedAt < options.startDate) ||
        (options?.endDate && publishedAt > options.endDate))
    ) {
      continue;
    }
    const summary = rawSummary ? decodeXmlEntities(rawSummary) : title;
    hits.push({
      url,
      title: title.slice(0, 160),
      snippet: `arXiv · ${summary}`.slice(0, 900),
      publishedAt,
    });
  }
  return hits;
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

  async bingWeb(input: SearchInput, limit: number, signal?: AbortSignal): Promise<ProviderResult> {
    const deadline = AbortSignal.timeout(4_500);
    const { startDate, endDate } = resolveSearchFilters(input);
    const domainFilter = input.domains?.length
      ? ` (${input.domains.map((d) => `site:${d}`).join(" OR ")})`
      : "";
    const url = `https://www.bing.com/search?q=${encodeURIComponent(`${input.query}${domainFilter}`)}&format=rss`;
    try {
      const response = await this.request(url, {
        method: "GET",
        headers: {
          Accept: "application/rss+xml, application/xml, text/xml",
          "User-Agent": FREE_USER_AGENT,
        },
        signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
      });
      if (!response.ok || !response.body) {
        await response.body?.cancel();
        return { status: "unavailable", hits: [] };
      }
      const chunks: Uint8Array[] = [];
      let bytes = 0;
      for await (const chunk of response.body) {
        bytes += chunk.length;
        if (bytes > 512_000) break;
        chunks.push(chunk);
      }
      const xml = Buffer.concat(chunks).toString("utf8");
      const hits = parseBingRss(xml, limit, {
        ...(startDate ? { startDate } : {}),
        ...(endDate ? { endDate } : {}),
        ...(input.domains?.length ? { domains: input.domains } : {}),
      });
      return hits.length > 0 ? { status: "ok", hits } : { status: "unavailable", hits: [] };
    } catch {
      signal?.throwIfAborted();
      return { status: "unavailable", hits: [] };
    }
  }

  async bingNews(input: SearchInput, limit: number, signal?: AbortSignal): Promise<ProviderResult> {
    const deadline = AbortSignal.timeout(4_500);
    const { startDate, endDate } = resolveSearchFilters(input);
    const url = `https://www.bing.com/news/search?q=${encodeURIComponent(input.query)}&format=rss`;
    try {
      const response = await this.request(url, {
        method: "GET",
        headers: {
          Accept: "application/rss+xml, application/xml, text/xml",
          "User-Agent": FREE_USER_AGENT,
        },
        signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
      });
      if (!response.ok || !response.body) {
        await response.body?.cancel();
        return { status: "unavailable", hits: [] };
      }
      const chunks: Uint8Array[] = [];
      let bytes = 0;
      for await (const chunk of response.body) {
        bytes += chunk.length;
        if (bytes > 512_000) break;
        chunks.push(chunk);
      }
      const xml = Buffer.concat(chunks).toString("utf8");
      const hits = parseBingRss(xml, limit, {
        ...(startDate ? { startDate } : {}),
        ...(endDate ? { endDate } : {}),
      });
      return hits.length > 0 ? { status: "ok", hits } : { status: "unavailable", hits: [] };
    } catch {
      signal?.throwIfAborted();
      return { status: "unavailable", hits: [] };
    }
  }

  async hnAlgolia(
    input: SearchInput,
    limit: number,
    signal?: AbortSignal,
  ): Promise<ProviderResult> {
    const deadline = AbortSignal.timeout(3_500);
    const { startDate, endDate } = resolveSearchFilters(input);
    const endpoint = startDate ? "search_by_date" : "search";
    const numericFilters: string[] = [];
    if (startDate) {
      const startSec = Math.floor(Date.parse(`${startDate}T00:00:00Z`) / 1000);
      if (Number.isFinite(startSec)) numericFilters.push(`created_at_i>=${startSec}`);
    }
    if (endDate) {
      const endSec = Math.floor(Date.parse(`${endDate}T23:59:59Z`) / 1000);
      if (Number.isFinite(endSec)) numericFilters.push(`created_at_i<=${endSec}`);
    }
    const params = new URLSearchParams({
      query: input.query,
      tags: "(story,comment)",
      hitsPerPage: String(Math.min(10, limit + 2)),
    });
    if (numericFilters.length) params.set("numericFilters", numericFilters.join(","));
    const url = `https://hn.algolia.com/api/v1/${endpoint}?${params.toString()}`;
    try {
      const response = await this.request(url, {
        method: "GET",
        headers: { Accept: "application/json", "User-Agent": FREE_USER_AGENT },
        signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
      });
      if (!response.ok || !response.body) {
        await response.body?.cancel();
        return { status: "unavailable", hits: [] };
      }
      const data = await response.json();
      const hits = parseHnAlgolia(data, limit, {
        ...(startDate ? { startDate } : {}),
        ...(endDate ? { endDate } : {}),
        ...(input.domains?.length ? { domains: input.domains } : {}),
      });
      return hits.length > 0 ? { status: "ok", hits } : { status: "unavailable", hits: [] };
    } catch {
      signal?.throwIfAborted();
      return { status: "unavailable", hits: [] };
    }
  }

  async wikipedia(
    input: SearchInput,
    limit: number,
    signal?: AbortSignal,
  ): Promise<ProviderResult> {
    const deadline = AbortSignal.timeout(3_500);
    const lang: "zh" | "en" = /[\u4e00-\u9fff]/.test(input.query) ? "zh" : "en";
    const params = new URLSearchParams({
      action: "query",
      list: "search",
      srsearch: input.query,
      srlimit: String(limit),
      format: "json",
    });
    const url = `https://${lang}.wikipedia.org/w/api.php?${params.toString()}`;
    try {
      const response = await this.request(url, {
        method: "GET",
        headers: { Accept: "application/json", "User-Agent": FREE_USER_AGENT },
        signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
      });
      if (!response.ok || !response.body) {
        await response.body?.cancel();
        return { status: "unavailable", hits: [] };
      }
      const data = await response.json();
      const hits = parseWikipediaSearch(data, lang, limit);
      return hits.length > 0 ? { status: "ok", hits } : { status: "unavailable", hits: [] };
    } catch {
      signal?.throwIfAborted();
      return { status: "unavailable", hits: [] };
    }
  }

  async arxiv(input: SearchInput, limit: number, signal?: AbortSignal): Promise<ProviderResult> {
    const deadline = AbortSignal.timeout(4_500);
    const { startDate, endDate } = resolveSearchFilters(input);
    const params = new URLSearchParams({
      search_query: `all:${input.query}`,
      start: "0",
      max_results: String(limit),
      sortBy: startDate ? "submittedDate" : "relevance",
      sortOrder: "descending",
    });
    const url = `https://export.arxiv.org/api/query?${params.toString()}`;
    try {
      const response = await this.request(url, {
        method: "GET",
        headers: { Accept: "application/atom+xml, application/xml", "User-Agent": FREE_USER_AGENT },
        signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
      });
      if (!response.ok || !response.body) {
        await response.body?.cancel();
        return { status: "unavailable", hits: [] };
      }
      const xml = await response.text();
      const hits = parseArxivAtom(xml, limit, {
        ...(startDate ? { startDate } : {}),
        ...(endDate ? { endDate } : {}),
      });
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
    const hasDomains = Boolean(input.domains?.length);
    const useGoogleNews = isNews && !hasDomains;
    const useBingNews = (isNews || Boolean(resolved.startDate)) && !hasDomains;
    const useBingWeb = !isNews;
    const useHnAlgolia =
      !hasDomains &&
      (resolved.scope === "general" ||
        resolved.scope === "docs" ||
        resolved.scope === "news" ||
        resolved.scope === "concept");
    const useWikipedia = !hasDomains && resolved.scope === "concept";
    const useArxiv = !hasDomains && resolved.scope === "publication";

    const [
      responses,
      googleNewsResult,
      bingWebResult,
      bingNewsResult,
      hnResult,
      wikiResult,
      arxivResult,
    ] = await Promise.all([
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
      useBingWeb ? this.bingWeb(input, 6, signal) : Promise.resolve<ProviderResult | null>(null),
      useBingNews ? this.bingNews(input, 6, signal) : Promise.resolve<ProviderResult | null>(null),
      useHnAlgolia
        ? this.hnAlgolia(input, 5, signal)
        : Promise.resolve<ProviderResult | null>(null),
      useWikipedia
        ? this.wikipedia(input, 3, signal)
        : Promise.resolve<ProviderResult | null>(null),
      useArxiv ? this.arxiv(input, 5, signal) : Promise.resolve<ProviderResult | null>(null),
    ]);
    signal.throwIfAborted();
    const freeEntries: {
      id: Exclude<SearchResultProvider, SearchProvider>;
      result: ProviderResult | null;
      weight: number;
    }[] = [
      { id: "bing_web", result: bingWebResult, weight: 0.85 },
      { id: "bing_news", result: bingNewsResult, weight: 0.82 },
      { id: "hn_algolia", result: hnResult, weight: 0.78 },
      { id: "wikipedia", result: wikiResult, weight: 0.8 },
      { id: "arxiv", result: arxivResult, weight: 0.88 },
      { id: "google_news", result: googleNewsResult, weight: 0.72 },
    ];
    const anyPaidOk = responses.some((entry) => entry?.status === "ok");
    const anyFreeOk = freeEntries.some((entry) => entry.result?.status === "ok");
    if (!anyPaidOk && !anyFreeOk) throw new Error("Search providers unavailable");

    const hits = new Map<string, Hit & { providers: SearchResultProvider[]; score: number }>();
    const titleFingerprints = new Map<string, string>();
    const mergeHit = (id: SearchResultProvider, hit: Hit, rank: number, weight: number) => {
      const fp = normalizeTitleFingerprint(hit.title);
      const matchedUrl = hits.has(hit.url)
        ? hit.url
        : fp.length >= 8
          ? titleFingerprints.get(fp)
          : undefined;
      if (matchedUrl) {
        const existing = hits.get(matchedUrl)!;
        if (existing.providers.includes(id)) return;
        existing.providers.push(id);
        // Independent multi-source corroboration boost.
        existing.score += weight / (rank + 4) + 0.12;
        if (!existing.snippet || hit.snippet.length > existing.snippet.length + 120) {
          existing.snippet = hit.snippet;
        }
        existing.publishedAt ??= hit.publishedAt;
        return;
      }
      if (fp.length >= 8) titleFingerprints.set(fp, hit.url);
      hits.set(hit.url, { ...hit, providers: [id], score: weight / (rank + 4) });
    };

    responses.forEach((entry, index) =>
      entry?.hits.forEach((hit, rank) => mergeHit(providers[index]!, hit, rank, 1)),
    );
    for (const free of freeEntries) {
      if (free.result?.status !== "ok") continue;
      free.result.hits.forEach((hit, rank) => mergeHit(free.id, hit, rank, free.weight));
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
    const maxResults = isDeep || isNews ? 12 : 10;
    const totalSnippetBudget = isDeep ? 12_500 : 9_000;
    let usedSnippetChars = 0;
    const hostCounts = new Map<string, number>();
    const selected: (Hit & { providers: SearchResultProvider[]; score: number })[] = [];
    for (const hit of sorted) {
      if (selected.length >= maxResults) break;
      if (isNews && !hasDomains) {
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
    const providerStatuses: Record<string, string> = {
      exa: responses[0]?.status ?? "not_configured",
      tavily: responses[1]?.status ?? "not_configured",
    };
    for (const free of freeEntries) {
      if (free.result?.status === "ok") providerStatuses[free.id] = "ok";
    }
    const crossVerifiedCount = selected.filter((item) => item.providers.length >= 2).length;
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
      crossVerifiedCount,
      sources: selected.map(({ score: _, ...hit }) => hit),
      providers: providerStatuses,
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
