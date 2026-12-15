import { lookup } from "node:dns/promises";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { CallToolResultSchema } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { isBlockedIp } from "./web-fetch.js";

export const infoDigestName = "info_digest";
export const infoDigestDescription =
  "从内置高质量资讯资料库（每日科技/AI 日报、Hacker News、Lobsters、HF Daily Papers、OpenAI/Anthropic/Google/HF/工程官方博客、CISA KEV/GHSA 安全与 CVE 情报、BBC/CNA/Al Jazeera/Guardian/NHK/DW 国际要闻及自定义 RSS）一次聚合拉取近期热点速览（自带标题、摘要、发布时间与可核对链接）。问近期/过去一周科技动态、社区热点、新论文或 CVE 情报时优先只调用 1 次本工具（如 category='all', timeRange='7d'）；问近期国际/全球要闻时用 category='world'，拿到条目后直接筛选作答，无需重复按分类多次调用，也不必逐篇 web_fetch 原文（仅当用户追问某篇具体细节时再抓取）。";

export const infoSearchName = "info_search";
export const infoSearchDescription =
  "在内置高质量资讯资料库（Hacker News 实时检索 + Lobsters + HF Daily Papers + OpenAI/Anthropic/Google/HF/工程官方博客 + CISA KEV / GHSA 安全与 CVE 情报 + BBC/CNA/Al Jazeera/Guardian/NHK/DW 国际要闻及自定义 RSS）中按关键词与时间窗检索社区讨论、论文、官方技术文章、漏洞情报与国际新闻，不消耗付费搜索额度；若查特定国家/地区/游戏/娱乐等细分近期事件，优先直接用 web_search(scope='news')。";

export const wikiLookupName = "wiki_lookup";
export const wikiLookupDescription =
  "查询维基百科（Wikipedia，免费免鉴权，支持中文 zh 与英文 en，默认自动优先查中文、无匹配时回退英文）。当用户询问某个概念、技术术语、算法、协议、组织、人物或作品的权威定义与背景知识时优先调用，避免浪费付费联网搜索额度。";

export const infoFeedToolNames = [infoDigestName, infoSearchName, wikiLookupName] as const;
export type InfoFeedToolName = (typeof infoFeedToolNames)[number];

export const infoFeedToolsetIds = [
  "daily_digests",
  "community",
  "ai_blogs",
  "papers",
  "engineering_blogs",
  "security",
  "world_news",
] as const;
export type InfoFeedToolsetId = (typeof infoFeedToolsetIds)[number];

export const infoDigestInput = z.strictObject({
  category: z
    .enum([
      "all",
      "daily_digests",
      "ai",
      "engineering",
      "papers",
      "official_blogs",
      "security",
      "world",
    ])
    .default("all")
    .describe(
      "资讯分类：all（科技/AI/工程/安全综合，不含国际时政）、daily_digests（每日科技/AI 日报）、ai（AI 综合）、engineering（工程与系统）、papers（论文）、official_blogs（OpenAI/Anthropic/Google 等官方博客）、security（CVE 与安全漏洞情报）、world（国际与全球时政要闻）",
    ),
  timeRange: z
    .enum(["24h", "7d", "30d"])
    .default("7d")
    .describe("时间范围：24h / 7d / 30d，默认 7d"),
  sources: z
    .array(z.string().trim().min(1).max(40))
    .max(8)
    .optional()
    .describe(
      "可选：限定特定源 ID，例如 ['hn', 'hf_papers', 'openai', 'anthropic', 'google_deepmind', 'lobsters']",
    ),
  preferTopics: z
    .array(z.string().trim().min(1).max(40))
    .max(6)
    .optional()
    .describe(
      "可选：当前发言人关注的公开技术领域关键词（如 ['C#', '.NET', 'AI Agent']），用于相关性加权排序，不硬过滤且严禁传个人隐私",
    ),
  limit: z.number().int().min(3).max(30).default(10).describe("返回条目数上限，默认 10"),
  refresh: z.boolean().default(false).describe("是否跳过 10 分钟缓存强制刷新"),
});
export const infoDigestSchema = (() => {
  const { $schema: _, ...rest } = z.toJSONSchema(infoDigestInput, { io: "input" });
  return rest;
})();

export const infoSearchInput = z.strictObject({
  query: z
    .string()
    .trim()
    .min(2)
    .max(200)
    .describe("公开检索关键词（如 'Claude', 'MCP', 'Avalonia', 'DeepSeek'）"),
  timeRange: z
    .enum(["7d", "30d", "90d", "1y"])
    .default("30d")
    .describe("时间窗口：7d / 30d / 90d / 1y，默认 30d"),
  category: z
    .enum(["all", "ai", "engineering", "papers", "official_blogs", "security", "world"])
    .default("all")
    .describe("可选分类过滤，默认 all"),
  minPoints: z
    .number()
    .int()
    .min(0)
    .max(1000)
    .default(10)
    .describe("Hacker News 最低热度分数门槛，默认 10"),
  limit: z.number().int().min(3).max(25).default(12).describe("返回条目数上限，默认 12"),
});
export const infoSearchSchema = (() => {
  const { $schema: _, ...rest } = z.toJSONSchema(infoSearchInput, { io: "input" });
  return rest;
})();

export const wikiLookupInput = z.strictObject({
  query: z
    .string()
    .trim()
    .min(1)
    .max(200)
    .describe("要查询的词条名或概念关键词，如 'QUIC'、'零信任'、'Model Context Protocol'"),
  lang: z
    .enum(["auto", "zh", "en"])
    .default("auto")
    .describe("语言：auto（默认，先查中文维基，无命中自动回退英文维基）、zh、en"),
  includeDetails: z
    .boolean()
    .default(false)
    .describe("是否额外拉取较完整的纯文本正文节选（最多约 3500 字），默认仅返回词条摘要"),
});
export const wikiLookupSchema = (() => {
  const { $schema: _, ...rest } = z.toJSONSchema(wikiLookupInput, { io: "input" });
  return rest;
})();

export interface InfoItem {
  id: string;
  source: string;
  sourceName: string;
  adapter: "hn" | "hf_papers" | "lobsters" | "anthropic_blog" | "cisa_kev" | "ghsa" | "rss";
  category:
    "daily_digests" | "ai" | "engineering" | "papers" | "official_blogs" | "security" | "world";
  title: string;
  url: string;
  discussionUrl?: string;
  summary: string;
  author?: string;
  publishedAt: string | null;
  score?: number;
  comments?: number;
  tags: string[];
  untrusted: true;
}

export interface InfoFeedPreset {
  id: string;
  name: string;
  toolset: InfoFeedToolsetId;
  adapter: InfoItem["adapter"];
  category: InfoItem["category"];
  url: string;
  tags: string[];
}

export const BUILTIN_INFO_FEEDS: readonly InfoFeedPreset[] = [
  {
    id: "tldr_ai",
    name: "TLDR AI 日报",
    toolset: "daily_digests",
    adapter: "rss",
    category: "daily_digests",
    url: "https://tldr.tech/api/rss/ai",
    tags: ["daily", "ai", "llm", "digest"],
  },
  {
    id: "tldr_tech",
    name: "TLDR Tech 科技日报",
    toolset: "daily_digests",
    adapter: "rss",
    category: "daily_digests",
    url: "https://tldr.tech/api/rss/tech",
    tags: ["daily", "tech", "startup", "digest"],
  },
  {
    id: "mit_ai",
    name: "MIT Technology Review AI",
    toolset: "daily_digests",
    adapter: "rss",
    category: "daily_digests",
    url: "https://www.technologyreview.com/topic/artificial-intelligence/feed/",
    tags: ["daily", "ai", "research", "media"],
  },
  {
    id: "techcrunch_ai",
    name: "TechCrunch AI",
    toolset: "daily_digests",
    adapter: "rss",
    category: "daily_digests",
    url: "https://techcrunch.com/category/artificial-intelligence/feed/",
    tags: ["daily", "ai", "news", "startup"],
  },
  {
    id: "ars_technica",
    name: "Ars Technica",
    toolset: "daily_digests",
    adapter: "rss",
    category: "daily_digests",
    url: "https://feeds.arstechnica.com/arstechnica/index/",
    tags: ["daily", "tech", "hardware", "security"],
  },
  {
    id: "ruanyifeng",
    name: "阮一峰 · 科技爱好者周刊",
    toolset: "daily_digests",
    adapter: "rss",
    category: "daily_digests",
    url: "https://www.ruanyifeng.com/blog/atom.xml",
    tags: ["weekly", "chinese", "tech", "digest"],
  },
  {
    id: "hn",
    name: "Hacker News",
    toolset: "community",
    adapter: "hn",
    category: "engineering",
    url: "https://hn.algolia.com/api/v1/search?tags=front_page&hitsPerPage=30",
    tags: ["tech", "startup", "ai", "engineering"],
  },
  {
    id: "lobsters",
    name: "Lobsters",
    toolset: "community",
    adapter: "lobsters",
    category: "engineering",
    url: "https://lobste.rs/hottest.json",
    tags: ["engineering", "systems", "programming"],
  },
  {
    id: "9to5linux",
    name: "9to5Linux",
    toolset: "community",
    adapter: "rss",
    category: "engineering",
    url: "https://9to5linux.com/feed",
    tags: ["linux", "open-source", "kernel", "desktop"],
  },
  {
    id: "phoronix",
    name: "Phoronix",
    toolset: "community",
    adapter: "rss",
    category: "engineering",
    url: "https://www.phoronix.com/rss.php",
    tags: ["linux", "hardware", "kernel", "benchmarks"],
  },
  {
    id: "lwn",
    name: "LWN.net",
    toolset: "community",
    adapter: "rss",
    category: "engineering",
    url: "https://lwn.net/headlines/rss",
    tags: ["linux", "kernel", "systems", "open-source"],
  },
  {
    id: "hf_papers",
    name: "Hugging Face Daily Papers",
    toolset: "papers",
    adapter: "hf_papers",
    category: "papers",
    url: "https://huggingface.co/api/daily_papers",
    tags: ["ai", "ml", "papers", "llm"],
  },
  {
    id: "arxiv_ai",
    name: "arXiv AI/ML/NLP",
    toolset: "papers",
    adapter: "rss",
    category: "papers",
    url: "https://rss.arxiv.org/rss/cs.AI+cs.LG+cs.CL",
    tags: ["ai", "ml", "nlp", "papers"],
  },
  {
    id: "openai",
    name: "OpenAI News",
    toolset: "ai_blogs",
    adapter: "rss",
    category: "official_blogs",
    url: "https://openai.com/news/rss.xml",
    tags: ["ai", "openai", "llm", "official"],
  },
  {
    id: "anthropic",
    name: "Anthropic Engineering & News",
    toolset: "ai_blogs",
    adapter: "anthropic_blog",
    category: "official_blogs",
    url: "https://www.anthropic.com/engineering",
    tags: ["ai", "anthropic", "claude", "agents", "official"],
  },
  {
    id: "google_deepmind",
    name: "Google DeepMind Blog",
    toolset: "ai_blogs",
    adapter: "rss",
    category: "official_blogs",
    url: "https://deepmind.google/blog/rss.xml",
    tags: ["ai", "google", "deepmind", "gemini", "official"],
  },
  {
    id: "google_ai",
    name: "Google AI Blog",
    toolset: "ai_blogs",
    adapter: "rss",
    category: "official_blogs",
    url: "https://blog.google/technology/ai/rss/",
    tags: ["ai", "google", "gemini", "official"],
  },
  {
    id: "hf_blog",
    name: "Hugging Face Blog",
    toolset: "ai_blogs",
    adapter: "rss",
    category: "official_blogs",
    url: "https://huggingface.co/blog/feed.xml",
    tags: ["ai", "huggingface", "open-source", "llm"],
  },
  {
    id: "simon_willison",
    name: "Simon Willison's Weblog",
    toolset: "engineering_blogs",
    adapter: "rss",
    category: "engineering",
    url: "https://simonwillison.net/atom/everything/",
    tags: ["ai", "llm", "engineering", "tools"],
  },
  {
    id: "cloudflare",
    name: "Cloudflare Blog",
    toolset: "engineering_blogs",
    adapter: "rss",
    category: "engineering",
    url: "https://blog.cloudflare.com/rss/",
    tags: ["engineering", "infra", "network", "workers"],
  },
  {
    id: "dotnet_blog",
    name: ".NET Blog",
    toolset: "engineering_blogs",
    adapter: "rss",
    category: "engineering",
    url: "https://devblogs.microsoft.com/dotnet/feed/",
    tags: ["dotnet", "csharp", "engineering"],
  },
  {
    id: "github_blog",
    name: "GitHub Blog",
    toolset: "engineering_blogs",
    adapter: "rss",
    category: "engineering",
    url: "https://github.blog/feed/",
    tags: ["github", "engineering", "devtools", "security"],
  },
  {
    id: "rust_blog",
    name: "Rust Blog",
    toolset: "engineering_blogs",
    adapter: "rss",
    category: "engineering",
    url: "https://blog.rust-lang.org/feed.xml",
    tags: ["rust", "systems", "engineering"],
  },
  {
    id: "vercel_blog",
    name: "Vercel Blog",
    toolset: "engineering_blogs",
    adapter: "rss",
    category: "engineering",
    url: "https://vercel.com/atom",
    tags: ["frontend", "typescript", "ai", "engineering"],
  },
  {
    id: "cisa_kev",
    name: "CISA KEV 在野利用漏洞库",
    toolset: "security",
    adapter: "cisa_kev",
    category: "security",
    url: "https://www.cisa.gov/sites/default/files/feeds/known_exploited_vulnerabilities.json",
    tags: ["cve", "kev", "security", "vulnerability", "cisa"],
  },
  {
    id: "ghsa",
    name: "GitHub Security Advisories",
    toolset: "security",
    adapter: "ghsa",
    category: "security",
    url: "https://api.github.com/advisories?per_page=20&type=reviewed",
    tags: ["cve", "ghsa", "security", "advisory", "opensource"],
  },
  {
    id: "cisa_advisories",
    name: "CISA 网络安全公告",
    toolset: "security",
    adapter: "rss",
    category: "security",
    url: "https://www.cisa.gov/cybersecurity-advisories/all.xml",
    tags: ["cve", "security", "advisory", "cisa"],
  },
  {
    id: "bleeping_computer",
    name: "BleepingComputer",
    toolset: "security",
    adapter: "rss",
    category: "security",
    url: "https://www.bleepingcomputer.com/feed/",
    tags: ["security", "cve", "infosec", "news"],
  },
  {
    id: "the_hacker_news",
    name: "The Hacker News",
    toolset: "security",
    adapter: "rss",
    category: "security",
    url: "https://feeds.feedburner.com/TheHackersNews",
    tags: ["security", "cve", "infosec", "news"],
  },
  {
    id: "bbc_world",
    name: "BBC News World",
    toolset: "world_news",
    adapter: "rss",
    category: "world",
    url: "https://feeds.bbci.co.uk/news/world/rss.xml",
    tags: ["world", "news", "politics", "global"],
  },
  {
    id: "cna_asia",
    name: "CNA Asia 亚洲新闻台",
    toolset: "world_news",
    adapter: "rss",
    category: "world",
    url: "https://www.channelnewsasia.com/api/v1/rss-outbound-feed?_format=xml&category=6511",
    tags: ["world", "asia", "sea", "news"],
  },
  {
    id: "aljazeera",
    name: "Al Jazeera",
    toolset: "world_news",
    adapter: "rss",
    category: "world",
    url: "https://www.aljazeera.com/xml/rss/all.xml",
    tags: ["world", "news", "global", "geopolitics"],
  },
  {
    id: "guardian_world",
    name: "The Guardian World",
    toolset: "world_news",
    adapter: "rss",
    category: "world",
    url: "https://www.theguardian.com/world/rss",
    tags: ["world", "news", "global"],
  },
  {
    id: "nhk_world",
    name: "NHK 国际新闻",
    toolset: "world_news",
    adapter: "rss",
    category: "world",
    url: "https://www3.nhk.or.jp/rss/news/cat6.xml",
    tags: ["world", "japan", "asia", "news"],
  },
  {
    id: "dw_zh",
    name: "德国之声中文网",
    toolset: "world_news",
    adapter: "rss",
    category: "world",
    url: "https://rss.dw.com/xml/rss-chi-all",
    tags: ["world", "chinese", "news", "global"],
  },
];

export interface InfoFeedsOptions {
  enabledToolsets: readonly InfoFeedToolsetId[];
  customRssUrls?: readonly string[];
  cacheTtlSeconds?: number;
}

export interface InfoFeedsDeps {
  request?: typeof fetch;
  resolveDns?: (hostname: string) => Promise<string[]>;
}

const MAX_FEED_BYTES = 3_000_000;
const FETCH_TIMEOUT_MS = 9_000;

function decodeXmlEntities(text: string): string {
  return text
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => {
      const code = Number(n);
      return Number.isFinite(code) && code > 0 && code < 0x10ffff ? String.fromCodePoint(code) : "";
    })
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function toIsoDate(raw?: string | number | null): string | null {
  if (raw === undefined || raw === null || raw === "") return null;
  const ms = typeof raw === "number" ? (raw < 1e12 ? raw * 1000 : raw) : Date.parse(raw);
  if (!Number.isFinite(ms)) return null;
  return new Date(ms).toISOString();
}

function extractTag(block: string, tagName: string): string {
  const re = new RegExp(`<${tagName}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${tagName}>`, "i");
  const m = block.match(re);
  return m?.[1] ? decodeXmlEntities(m[1]) : "";
}

function extractAtomLink(block: string): string {
  const alt = block.match(/<link[^>]*rel=["']alternate["'][^>]*href=["']([^"']+)["'][^>]*\/?>/i);
  if (alt?.[1]) return alt[1].trim();
  const any = block.match(/<link[^>]*href=["']([^"']+)["'][^>]*\/?>/i);
  if (any?.[1]) return any[1].trim();
  return extractTag(block, "link");
}

/**
 * Lightweight zero-dependency RSS 2.0 & Atom XML parser.
 */
export function parseRssOrAtom(
  xml: string,
  preset: Pick<InfoFeedPreset, "id" | "name" | "category" | "tags">,
): InfoItem[] {
  const items: InfoItem[] = [];
  const isAtom = /<feed[\s>]/i.test(xml) && /<entry[\s>]/i.test(xml);
  const blockRe = isAtom
    ? /<entry(?:\s[^>]*)?>([\s\S]*?)<\/entry>/gi
    : /<item(?:\s[^>]*)?>([\s\S]*?)<\/item>/gi;
  let match: RegExpExecArray | null;
  let idx = 0;

  while ((match = blockRe.exec(xml)) !== null && items.length < 25) {
    const block = match[1] ?? "";
    const title = extractTag(block, "title");
    const url = isAtom
      ? extractAtomLink(block)
      : extractTag(block, "link") || extractAtomLink(block);
    if (!title || !url || !/^https?:\/\//i.test(url)) continue;

    const rawSummary =
      extractTag(block, "description") ||
      extractTag(block, "summary") ||
      extractTag(block, "content:encoded") ||
      extractTag(block, "content");
    const published =
      extractTag(block, "pubDate") ||
      extractTag(block, "published") ||
      extractTag(block, "updated") ||
      extractTag(block, "dc:date");
    const author =
      extractTag(block, "dc:creator") || extractTag(block, "author") || extractTag(block, "name");
    const guid = extractTag(block, "guid") || extractTag(block, "id") || `${preset.id}:${idx++}`;

    items.push({
      id: `${preset.id}:${guid.slice(0, 120)}`,
      source: preset.id,
      sourceName: preset.name,
      adapter: "rss",
      category: preset.category,
      title: title.slice(0, 200),
      url,
      summary: rawSummary.slice(0, 360),
      ...(author ? { author: author.slice(0, 80) } : {}),
      publishedAt: toIsoDate(published),
      tags: [...preset.tags],
      untrusted: true,
    });
  }
  return items;
}

/**
 * Extracts articles from Anthropic's public /engineering or /news HTML pages.
 */
export function parseAnthropicHtml(html: string, baseUrl: string): InfoItem[] {
  const items: InfoItem[] = [];
  const seen = new Set<string>();
  const linkRe =
    /<a\s+[^>]*href=["'](\/(?:engineering|news)\/[a-z0-9-]+)["'][^>]*>([\s\S]*?)<\/a>/gi;
  let match: RegExpExecArray | null;
  while ((match = linkRe.exec(html)) !== null && items.length < 18) {
    const path = match[1]!;
    const fullUrl = new URL(path, baseUrl).href;
    if (seen.has(fullUrl)) continue;
    const text = decodeXmlEntities(match[2] ?? "");
    if (!text || text.length < 8) continue;
    seen.add(fullUrl);
    const dateMatch = text.match(
      /\b(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\s+\d{1,2},\s+20\d{2}\b/,
    );
    const publishedAt = dateMatch ? toIsoDate(`${dateMatch[0]} UTC`) : null;
    const cleanTitle = text
      .replace(dateMatch?.[0] ?? "", "")
      .trim()
      .slice(0, 180);
    if (!cleanTitle) continue;
    items.push({
      id: `anthropic:${path}`,
      source: "anthropic",
      sourceName: "Anthropic Engineering & News",
      adapter: "anthropic_blog",
      category: "official_blogs",
      title: cleanTitle,
      url: fullUrl,
      summary: text.slice(0, 280),
      publishedAt,
      tags: ["ai", "anthropic", "claude", "official"],
      untrusted: true,
    });
  }
  return items;
}

async function defaultResolveDns(hostname: string): Promise<string[]> {
  const records = await lookup(hostname, { all: true, verbatim: true });
  return records.map((r) => r.address);
}

export class InfoFeedsClient {
  private readonly request: typeof fetch;
  private readonly resolveDns: (hostname: string) => Promise<string[]>;
  private readonly cache = new Map<string, { fetchedAt: number; items: InfoItem[] }>();

  constructor(deps: InfoFeedsDeps = {}) {
    this.request = deps.request ?? fetch;
    this.resolveDns = deps.resolveDns ?? defaultResolveDns;
  }

  private async safeFetchText(urlStr: string, signal?: AbortSignal): Promise<string> {
    if (!URL.canParse(urlStr)) throw new Error(`无效 URL: ${urlStr}`);
    const parsed = new URL(urlStr);
    if (parsed.protocol !== "https:") throw new Error("仅允许 https:// 公开资讯源");
    const hostname = parsed.hostname.toLowerCase();
    if (hostname === "localhost" || hostname.endsWith(".local") || hostname.endsWith(".internal")) {
      throw new Error(`禁止访问内网域名: ${hostname}`);
    }
    const ips = await this.resolveDns(hostname);
    if (!ips.length || ips.some((ip) => isBlockedIp(ip))) {
      throw new Error(`目标解析为受限内网地址: ${hostname}`);
    }

    const deadline = AbortSignal.timeout(FETCH_TIMEOUT_MS);
    const combined = signal ? AbortSignal.any([signal, deadline]) : deadline;
    const res = await this.request(urlStr, {
      method: "GET",
      redirect: "follow",
      headers: {
        "User-Agent": "agent-platform-info-feeds/1.0 (+https://github.com/PVPGOOD/agent-platform)",
        Accept:
          "application/json, application/rss+xml, application/atom+xml, application/xml, text/xml, text/html",
      },
      signal: combined,
    });
    if (!res.ok) {
      await res.body?.cancel();
      throw new Error(`HTTP ${res.status}`);
    }
    if (!res.body) return "";
    const chunks: Uint8Array[] = [];
    let bytes = 0;
    for await (const chunk of res.body) {
      bytes += chunk.length;
      if (bytes > MAX_FEED_BYTES) break;
      chunks.push(chunk);
    }
    return Buffer.concat(chunks).toString("utf8");
  }

  private async fetchPreset(preset: InfoFeedPreset, signal?: AbortSignal): Promise<InfoItem[]> {
    if (preset.adapter === "hn") {
      const raw = await this.safeFetchText(preset.url, signal);
      const data = JSON.parse(raw) as {
        hits?: Array<{
          objectID?: string;
          title?: string;
          url?: string;
          author?: string;
          points?: number;
          num_comments?: number;
          created_at?: string;
          story_text?: string;
        }>;
      };
      return (data.hits ?? []).slice(0, 25).flatMap((hit): InfoItem[] => {
        if (!hit.title || !hit.objectID) return [];
        const discussionUrl = `https://news.ycombinator.com/item?id=${hit.objectID}`;
        const url = hit.url && /^https?:\/\//i.test(hit.url) ? hit.url : discussionUrl;
        return [
          {
            id: `hn:${hit.objectID}`,
            source: "hn",
            sourceName: "Hacker News",
            adapter: "hn",
            category:
              /\b(ai|llm|gpt|claude|gemini|model|agent|openai|anthropic|deepmind|ml|transformer)\b/i.test(
                hit.title,
              )
                ? "ai"
                : "engineering",
            title: hit.title.slice(0, 200),
            url,
            discussionUrl,
            summary: hit.story_text
              ? decodeXmlEntities(hit.story_text).slice(0, 320)
              : `${hit.points ?? 0} points · ${hit.num_comments ?? 0} comments on Hacker News`,
            ...(hit.author ? { author: hit.author } : {}),
            publishedAt: toIsoDate(hit.created_at),
            ...(typeof hit.points === "number" ? { score: hit.points } : {}),
            ...(typeof hit.num_comments === "number" ? { comments: hit.num_comments } : {}),
            tags: [...preset.tags],
            untrusted: true,
          },
        ];
      });
    }

    if (preset.adapter === "lobsters") {
      const raw = await this.safeFetchText(preset.url, signal);
      const data = JSON.parse(raw) as Array<{
        short_id?: string;
        title?: string;
        url?: string;
        comments_url?: string;
        description_plain?: string;
        submitter_user?: string;
        created_at?: string;
        score?: number;
        comment_count?: number;
        tags?: string[];
      }>;
      return (Array.isArray(data) ? data : []).slice(0, 25).flatMap((row): InfoItem[] => {
        if (!row.title || !row.short_id) return [];
        const discussionUrl = row.comments_url || `https://lobste.rs/s/${row.short_id}`;
        const url = row.url && /^https?:\/\//i.test(row.url) ? row.url : discussionUrl;
        const tags = Array.isArray(row.tags) ? row.tags : [];
        return [
          {
            id: `lobsters:${row.short_id}`,
            source: "lobsters",
            sourceName: "Lobsters",
            adapter: "lobsters",
            category: tags.some((t) => /^(ai|ml|llm)$/i.test(t)) ? "ai" : "engineering",
            title: row.title.slice(0, 200),
            url,
            discussionUrl,
            summary: (
              row.description_plain ||
              `${row.score ?? 0} score · ${row.comment_count ?? 0} comments · tags: ${tags.join(", ")}`
            ).slice(0, 320),
            ...(row.submitter_user ? { author: row.submitter_user } : {}),
            publishedAt: toIsoDate(row.created_at),
            ...(typeof row.score === "number" ? { score: row.score } : {}),
            ...(typeof row.comment_count === "number" ? { comments: row.comment_count } : {}),
            tags: [...new Set([...preset.tags, ...tags])],
            untrusted: true,
          },
        ];
      });
    }

    if (preset.adapter === "hf_papers") {
      const raw = await this.safeFetchText(preset.url, signal);
      const data = JSON.parse(raw) as Array<{
        title?: string;
        publishedAt?: string;
        summary?: string;
        paper?: {
          id?: string;
          title?: string;
          summary?: string;
          upvotes?: number;
          publishedAt?: string;
          authors?: Array<{ name?: string }>;
        };
      }>;
      return (Array.isArray(data) ? data : []).slice(0, 25).flatMap((entry): InfoItem[] => {
        const paper = entry.paper ?? {};
        const paperId = paper.id;
        const title = entry.title ?? paper.title;
        if (!title || !paperId) return [];
        const authors = (paper.authors ?? [])
          .map((a) => a.name)
          .filter(Boolean)
          .slice(0, 3)
          .join(", ");
        return [
          {
            id: `hf_papers:${paperId}`,
            source: "hf_papers",
            sourceName: "Hugging Face Daily Papers",
            adapter: "hf_papers",
            category: "papers",
            title: title.slice(0, 200),
            url: `https://huggingface.co/papers/${paperId}`,
            discussionUrl: `https://arxiv.org/abs/${paperId}`,
            summary: (entry.summary ?? paper.summary ?? "")
              .replace(/\s+/g, " ")
              .trim()
              .slice(0, 360),
            ...(authors ? { author: authors } : {}),
            publishedAt: toIsoDate(entry.publishedAt ?? paper.publishedAt),
            ...(typeof paper.upvotes === "number" ? { score: paper.upvotes } : {}),
            tags: [...preset.tags],
            untrusted: true,
          },
        ];
      });
    }

    if (preset.adapter === "anthropic_blog") {
      const pages = await Promise.allSettled([
        this.safeFetchText("https://www.anthropic.com/engineering", signal),
        this.safeFetchText("https://www.anthropic.com/news", signal),
      ]);
      const combined: InfoItem[] = [];
      const seen = new Set<string>();
      for (const page of pages) {
        if (page.status !== "fulfilled") continue;
        for (const item of parseAnthropicHtml(page.value, "https://www.anthropic.com")) {
          if (seen.has(item.url)) continue;
          seen.add(item.url);
          combined.push(item);
        }
      }
      return combined.slice(0, 20);
    }

    if (preset.adapter === "cisa_kev") {
      const raw = await this.safeFetchText(preset.url, signal);
      const data = JSON.parse(raw) as {
        vulnerabilities?: Array<{
          cveID?: string;
          vendorProject?: string;
          product?: string;
          vulnerabilityName?: string;
          dateAdded?: string;
          shortDescription?: string;
          requiredAction?: string;
          knownRansomwareCampaignUse?: string;
        }>;
      };
      return [...(data.vulnerabilities ?? [])]
        .sort((a, b) => (b.dateAdded ?? "").localeCompare(a.dateAdded ?? ""))
        .slice(0, 25)
        .flatMap((v): InfoItem[] => {
          if (!v.cveID) return [];
          const title =
            `${v.cveID}: ${v.vendorProject ?? ""} ${v.product ?? ""} — ${v.vulnerabilityName ?? ""}`
              .replace(/\s+/g, " ")
              .trim();
          return [
            {
              id: `cisa_kev:${v.cveID}`,
              source: "cisa_kev",
              sourceName: preset.name,
              adapter: "cisa_kev",
              category: "security",
              title: title.slice(0, 200),
              url: `https://nvd.nist.gov/vuln/detail/${encodeURIComponent(v.cveID)}`,
              discussionUrl: "https://www.cisa.gov/known-exploited-vulnerabilities-catalog",
              summary: [
                v.shortDescription,
                v.knownRansomwareCampaignUse === "Known" ? "[Known Ransomware]" : "",
              ]
                .filter(Boolean)
                .join(" ")
                .slice(0, 360),
              publishedAt: toIsoDate(v.dateAdded),
              tags: [...preset.tags, v.cveID.toLowerCase()],
              untrusted: true,
            },
          ];
        });
    }

    if (preset.adapter === "ghsa") {
      const raw = await this.safeFetchText(preset.url, signal);
      const data = JSON.parse(raw) as Array<{
        ghsa_id?: string;
        cve_id?: string | null;
        html_url?: string;
        summary?: string;
        description?: string;
        severity?: string;
        published_at?: string;
        vulnerabilities?: Array<{ package?: { ecosystem?: string; name?: string } }>;
      }>;
      return (Array.isArray(data) ? data : []).slice(0, 20).flatMap((adv): InfoItem[] => {
        if (!adv.ghsa_id || !adv.html_url) return [];
        const idTag = adv.cve_id ? `${adv.cve_id} / ${adv.ghsa_id}` : adv.ghsa_id;
        const pkg = adv.vulnerabilities?.[0]?.package;
        const pkgPrefix = pkg?.name ? `[${pkg.ecosystem ?? "pkg"}:${pkg.name}] ` : "";
        const sev = adv.severity ? `[${adv.severity.toUpperCase()}] ` : "";
        return [
          {
            id: `ghsa:${adv.ghsa_id}`,
            source: "ghsa",
            sourceName: preset.name,
            adapter: "ghsa",
            category: "security",
            title: `${sev}${idTag}: ${pkgPrefix}${adv.summary ?? ""}`.trim().slice(0, 200),
            url: adv.html_url,
            summary: (adv.description ?? adv.summary ?? "")
              .replace(/\s+/g, " ")
              .trim()
              .slice(0, 360),
            publishedAt: toIsoDate(adv.published_at),
            tags: [
              ...preset.tags,
              ...(adv.cve_id ? [adv.cve_id.toLowerCase()] : []),
              ...(adv.severity ? [adv.severity.toLowerCase()] : []),
              ...(pkg?.ecosystem ? [pkg.ecosystem.toLowerCase()] : []),
            ],
            untrusted: true,
          },
        ];
      });
    }

    const xml = await this.safeFetchText(preset.url, signal);
    return parseRssOrAtom(xml, preset);
  }

  private resolveActivePresets(options: InfoFeedsOptions): InfoFeedPreset[] {
    const enabledSet = new Set(options.enabledToolsets);
    const active = BUILTIN_INFO_FEEDS.filter((p) => enabledSet.has(p.toolset));
    const customUrls = (options.customRssUrls ?? [])
      .map((u) => u.trim())
      .filter((u) => /^https:\/\//i.test(u))
      .slice(0, 12);
    customUrls.forEach((url, idx) => {
      let host = `custom_${idx + 1}`;
      try {
        host = new URL(url).hostname.replace(/^www\./, "");
      } catch {
        // fallback
      }
      active.push({
        id: `custom_${idx + 1}`,
        name: `RSS: ${host}`,
        toolset: "engineering_blogs",
        adapter: "rss",
        category: "engineering",
        url,
        tags: ["custom", "rss"],
      });
    });
    return active;
  }

  private async loadPresets(
    presets: readonly InfoFeedPreset[],
    ttlMs: number,
    refresh: boolean,
    signal?: AbortSignal,
  ): Promise<{ items: InfoItem[]; sourceStatus: Record<string, string> }> {
    const nowMs = Date.now();
    const sourceStatus: Record<string, string> = {};
    const results = await Promise.all(
      presets.map(async (preset) => {
        const cached = this.cache.get(preset.id);
        if (!refresh && cached && nowMs - cached.fetchedAt < ttlMs) {
          sourceStatus[preset.id] = `cached (${cached.items.length})`;
          return cached.items;
        }
        try {
          const items = await this.fetchPreset(preset, signal);
          this.cache.set(preset.id, { fetchedAt: nowMs, items });
          sourceStatus[preset.id] = `ok (${items.length})`;
          return items;
        } catch (err) {
          sourceStatus[preset.id] = `error: ${err instanceof Error ? err.message : "fetch failed"}`;
          return cached?.items ?? [];
        }
      }),
    );
    return { items: results.flat(), sourceStatus };
  }

  listSources(options: InfoFeedsOptions) {
    const enabledSet = new Set(options.enabledToolsets);
    const all = [
      ...BUILTIN_INFO_FEEDS.map((p) => ({
        id: p.id,
        name: p.name,
        toolset: p.toolset,
        category: p.category,
        url: p.url,
        enabled: enabledSet.has(p.toolset),
        cachedCount: this.cache.get(p.id)?.items.length ?? null,
        lastFetchedAt: this.cache.get(p.id)
          ? new Date(this.cache.get(p.id)!.fetchedAt).toISOString()
          : null,
      })),
      ...(options.customRssUrls ?? [])
        .map((u) => u.trim())
        .filter((u) => /^https:\/\//i.test(u))
        .slice(0, 12)
        .map((url, idx) => {
          const id = `custom_${idx + 1}`;
          let host = id;
          try {
            host = new URL(url).hostname.replace(/^www\./, "");
          } catch {
            // fallback
          }
          return {
            id,
            name: `RSS: ${host}`,
            toolset: "engineering_blogs" as const,
            category: "engineering" as const,
            url,
            enabled: true,
            cachedCount: this.cache.get(id)?.items.length ?? null,
            lastFetchedAt: this.cache.get(id)
              ? new Date(this.cache.get(id)!.fetchedAt).toISOString()
              : null,
          };
        }),
    ];
    return all;
  }

  async checkHealth(options: InfoFeedsOptions, signal?: AbortSignal) {
    const presets = this.resolveActivePresets(options);
    if (!presets.length) {
      return { ok: false, summary: "未启用任何资讯源分组", sourceStatus: {} };
    }
    // Probe up to 3 representative active sources quickly
    const sample = presets.slice(0, 3);
    const { sourceStatus } = await this.loadPresets(sample, 0, true, signal);
    const okCount = Object.values(sourceStatus).filter((s) => s.startsWith("ok")).length;
    return {
      ok: okCount > 0,
      summary:
        okCount > 0
          ? `已就绪 · 启用 ${presets.length} 个资讯源（抽检 ${okCount}/${sample.length} 可达）`
          : `抽检源均不可达，请检查网络或代理设置`,
      sourceStatus,
    };
  }

  async digest(
    rawInput: z.infer<typeof infoDigestInput>,
    options: InfoFeedsOptions,
    signal?: AbortSignal,
  ) {
    const input = infoDigestInput.parse(rawInput);
    const allPresets = this.resolveActivePresets(options);
    const selectedPresets = allPresets.filter((p) => {
      if (input.sources?.length && !input.sources.includes(p.id)) return false;
      if (input.category === "all") return p.category !== "world";
      if (input.category === "ai") {
        return (
          p.category === "ai" ||
          p.category === "papers" ||
          p.category === "official_blogs" ||
          p.id === "hn"
        );
      }
      if (input.category === "engineering") {
        return p.category === "engineering" || p.id === "hn" || p.id === "lobsters";
      }
      return p.category === input.category;
    });

    const ttlMs = Math.max(60, options.cacheTtlSeconds ?? 600) * 1000;
    const { items, sourceStatus } = await this.loadPresets(
      selectedPresets,
      ttlMs,
      input.refresh,
      signal,
    );

    const nowMs = Date.now();
    const hoursMap = { "24h": 24, "7d": 24 * 7, "30d": 24 * 30 };
    const cutoffMs = nowMs - hoursMap[input.timeRange] * 3_600_000;
    const maxFutureMs = nowMs + 6 * 3_600_000;
    const preferTerms = (input.preferTopics ?? []).map((t) => t.toLowerCase());

    const deduped = new Map<string, InfoItem>();
    for (const item of items) {
      if (input.category === "ai" && item.source === "hn" && item.category !== "ai") continue;
      if (item.publishedAt) {
        const ms = Date.parse(item.publishedAt);
        if (!Number.isFinite(ms) || ms < cutoffMs || ms > maxFutureMs) continue;
      } else if (input.timeRange === "24h" || input.timeRange === "7d") {
        continue;
      }
      if (!deduped.has(item.url)) deduped.set(item.url, item);
    }

    const scoreItem = (item: InfoItem): number => {
      const hay = `${item.title} ${item.summary} ${item.tags.join(" ")}`.toLowerCase();
      const topicBoost = preferTerms.reduce(
        (acc, term) => (hay.includes(term) ? acc + 40 : acc),
        0,
      );
      const popularity = Math.min(55, Math.log10((item.score ?? 0) + 1) * 19);
      const ageDays = item.publishedAt
        ? Math.max(0, (nowMs - Date.parse(item.publishedAt)) / 86_400_000)
        : 7;
      const recency = Math.max(0, 35 - ageDays * 4.5);
      // Official blogs / security advisories / engineering blogs do not carry HN vote scores;
      // give them balanced baseline weight so official announcements are not crowded out.
      const categoryBaseline =
        item.category === "official_blogs"
          ? 46
          : item.category === "security"
            ? 38
            : item.category === "daily_digests"
              ? 34
              : item.category === "engineering" && item.score === undefined
                ? 32
                : 0;
      return topicBoost + popularity + recency + categoryBaseline;
    };

    const sorted = [...deduped.values()].sort((a, b) => scoreItem(b) - scoreItem(a));
    const selected: InfoItem[] = [];
    if (input.category === "all" && !input.sources?.length) {
      const maxPerSource = Math.max(2, Math.ceil(input.limit / 5));
      const perSource = new Map<string, number>();
      const used = new Set<string>();
      const tryAdd = (item: InfoItem): boolean => {
        if (used.has(item.url) || selected.length >= input.limit) return false;
        const count = perSource.get(item.source) ?? 0;
        if (count >= maxPerSource) return false;
        used.add(item.url);
        perSource.set(item.source, count + 1);
        selected.push(item);
        return true;
      };
      // Guarantee fresh official blog announcements appear in mixed digests.
      let officialPicked = 0;
      const officialQuota = Math.min(3, Math.max(1, Math.floor(input.limit / 3)));
      for (const item of sorted) {
        if (item.category === "official_blogs" && officialPicked < officialQuota) {
          if (tryAdd(item)) officialPicked++;
        }
      }
      for (const item of sorted) tryAdd(item);
      for (const item of sorted) {
        if (selected.length >= input.limit) break;
        if (!used.has(item.url)) {
          used.add(item.url);
          selected.push(item);
        }
      }
    } else {
      selected.push(...sorted.slice(0, input.limit));
    }

    const ranked = selected.map((item) => ({
      ...item,
      summary: item.summary.length > 200 ? `${item.summary.slice(0, 197)}...` : item.summary,
    }));

    return {
      untrusted: true,
      retrievedAt: new Date().toISOString(),
      category: input.category,
      timeRange: input.timeRange,
      totalCollected: deduped.size,
      sourceStatus,
      items: ranked,
    };
  }

  async search(
    rawInput: z.infer<typeof infoSearchInput>,
    options: InfoFeedsOptions,
    signal?: AbortSignal,
  ) {
    const input = infoSearchInput.parse(rawInput);
    const daysMap = { "7d": 7, "30d": 30, "90d": 90, "1y": 365 };
    const cutoffSec = Math.floor((Date.now() - daysMap[input.timeRange] * 86_400_000) / 1000);
    const cutoffMs = cutoffSec * 1000;
    const activePresets = this.resolveActivePresets(options);
    const sourceStatus: Record<string, string> = {};
    const collected: InfoItem[] = [];

    // 1. Live Hacker News Algolia keyword + date search (if community toolset is enabled)
    if (
      options.enabledToolsets.includes("community") &&
      (input.category === "all" || input.category === "ai" || input.category === "engineering")
    ) {
      const hnUrl = `https://hn.algolia.com/api/v1/search?query=${encodeURIComponent(input.query)}&tags=story&numericFilters=${encodeURIComponent(`created_at_i>${cutoffSec},points>=${input.minPoints}`)}&hitsPerPage=20`;
      try {
        const raw = await this.safeFetchText(hnUrl, signal);
        const data = JSON.parse(raw) as {
          hits?: Array<{
            objectID?: string;
            title?: string;
            url?: string;
            author?: string;
            points?: number;
            num_comments?: number;
            created_at?: string;
            story_text?: string;
          }>;
        };
        const hnHits = (data.hits ?? []).flatMap((hit): InfoItem[] => {
          if (!hit.title || !hit.objectID) return [];
          const discussionUrl = `https://news.ycombinator.com/item?id=${hit.objectID}`;
          const url = hit.url && /^https?:\/\//i.test(hit.url) ? hit.url : discussionUrl;
          return [
            {
              id: `hn:${hit.objectID}`,
              source: "hn",
              sourceName: "Hacker News",
              adapter: "hn",
              category: "engineering",
              title: hit.title.slice(0, 200),
              url,
              discussionUrl,
              summary: hit.story_text
                ? decodeXmlEntities(hit.story_text).slice(0, 320)
                : `${hit.points ?? 0} points · ${hit.num_comments ?? 0} comments on Hacker News`,
              ...(hit.author ? { author: hit.author } : {}),
              publishedAt: toIsoDate(hit.created_at),
              ...(typeof hit.points === "number" ? { score: hit.points } : {}),
              ...(typeof hit.num_comments === "number" ? { comments: hit.num_comments } : {}),
              tags: ["hn", "search"],
              untrusted: true,
            },
          ];
        });
        collected.push(...hnHits);
        sourceStatus.hn_search = `ok (${hnHits.length})`;
      } catch (err) {
        sourceStatus.hn_search = `error: ${err instanceof Error ? err.message : "failed"}`;
      }
    }

    // 2. Search across all other active cached/fresh feeds
    const nonHnPresets = activePresets.filter((p) => p.id !== "hn");
    const ttlMs = Math.max(60, options.cacheTtlSeconds ?? 600) * 1000;
    const loaded = await this.loadPresets(nonHnPresets, ttlMs, false, signal);
    Object.assign(sourceStatus, loaded.sourceStatus);

    const terms = input.query
      .toLowerCase()
      .split(/\s+/)
      .filter((t) => t.length >= 2);
    for (const item of loaded.items) {
      if (input.category !== "all" && item.category !== input.category) continue;
      if (item.publishedAt) {
        const ms = Date.parse(item.publishedAt);
        if (Number.isFinite(ms) && ms < cutoffMs) continue;
      }
      const hay =
        `${item.title} ${item.summary} ${item.tags.join(" ")} ${item.sourceName}`.toLowerCase();
      if (terms.every((t) => hay.includes(t))) {
        collected.push(item);
      }
    }

    const deduped = new Map<string, InfoItem>();
    for (const item of collected) {
      if (!deduped.has(item.url)) deduped.set(item.url, item);
    }
    const items = [...deduped.values()]
      .sort((a, b) => {
        const scoreDiff = (b.score ?? 0) - (a.score ?? 0);
        if (Math.abs(scoreDiff) > 20) return scoreDiff;
        return (
          Date.parse(b.publishedAt ?? "1970-01-01") - Date.parse(a.publishedAt ?? "1970-01-01")
        );
      })
      .slice(0, input.limit);

    return {
      untrusted: true,
      retrievedAt: new Date().toISOString(),
      query: input.query,
      timeRange: input.timeRange,
      totalMatches: deduped.size,
      sourceStatus,
      items,
    };
  }

  async wikiLookup(rawInput: z.infer<typeof wikiLookupInput>, signal?: AbortSignal) {
    const input = wikiLookupInput.parse(rawInput);
    const langs: Array<"zh" | "en"> =
      input.lang === "auto"
        ? /[\u4e00-\u9fff]/.test(input.query)
          ? ["zh", "en"]
          : ["en", "zh"]
        : [input.lang];

    for (const lang of langs) {
      const searchUrl = `https://${lang}.wikipedia.org/w/api.php?action=query&list=search&srsearch=${encodeURIComponent(input.query)}&srlimit=5&utf8=1&format=json`;
      let searchHits: Array<{ title?: string; snippet?: string }> = [];
      try {
        const raw = await this.safeFetchText(searchUrl, signal);
        const parsed = JSON.parse(raw) as {
          query?: { search?: Array<{ title?: string; snippet?: string }> };
        };
        searchHits = parsed.query?.search ?? [];
      } catch {
        continue;
      }
      const topTitle = searchHits[0]?.title;
      if (!topTitle) continue;

      const summaryUrl = `https://${lang}.wikipedia.org/api/rest_v1/page/summary/${encodeURIComponent(topTitle.replace(/ /g, "_"))}`;
      let summaryData: {
        title?: string;
        description?: string;
        extract?: string;
        timestamp?: string;
        content_urls?: { desktop?: { page?: string } };
      } = {};
      try {
        const rawSummary = await this.safeFetchText(summaryUrl, signal);
        summaryData = JSON.parse(rawSummary) as typeof summaryData;
      } catch {
        // fallback to search snippet if REST summary fails
      }

      let details: string | undefined;
      if (input.includeDetails) {
        const extractUrl = `https://${lang}.wikipedia.org/w/api.php?action=query&prop=extracts&explaintext=1&exchars=3500&titles=${encodeURIComponent(topTitle)}&utf8=1&format=json`;
        try {
          const rawExtract = await this.safeFetchText(extractUrl, signal);
          const parsedExtract = JSON.parse(rawExtract) as {
            query?: { pages?: Record<string, { extract?: string }> };
          };
          const firstPage = Object.values(parsedExtract.query?.pages ?? {})[0];
          if (firstPage?.extract) details = firstPage.extract.slice(0, 3500);
        } catch {
          // optional
        }
      }

      return {
        untrusted: true as const,
        found: true as const,
        lang,
        title: summaryData.title ?? topTitle,
        ...(summaryData.description ? { description: summaryData.description } : {}),
        url:
          summaryData.content_urls?.desktop?.page ??
          `https://${lang}.wikipedia.org/wiki/${encodeURIComponent(topTitle.replace(/ /g, "_"))}`,
        summary: (summaryData.extract || decodeXmlEntities(searchHits[0]?.snippet ?? "")).slice(
          0,
          1200,
        ),
        ...(details ? { details } : {}),
        ...(summaryData.timestamp ? { updatedAt: summaryData.timestamp } : {}),
        relatedTitles: searchHits
          .slice(1, 5)
          .map((h) => h.title)
          .filter(Boolean),
      };
    }

    return {
      untrusted: true as const,
      found: false as const,
      query: input.query,
      message: "维基百科未找到匹配词条，可改用 info_search 或 web_search 查询。",
    };
  }
}

export async function callInfoFeedsMcp(
  client: InfoFeedsClient,
  options: InfoFeedsOptions,
  name: InfoFeedToolName,
  rawArgs: unknown,
  signal?: AbortSignal,
): Promise<unknown> {
  const server = new McpServer({ name: "builtin-info-feeds", version: "1.0.0" });
  server.registerTool(
    infoDigestName,
    { description: infoDigestDescription, inputSchema: infoDigestInput },
    async (args) => {
      const full = await client.digest(args, options, signal);
      const statuses = Object.values(full.sourceStatus);
      const compact = {
        untrusted: true,
        retrievedAt: full.retrievedAt,
        category: full.category,
        timeRange: full.timeRange,
        totalCollected: full.totalCollected,
        sourcesChecked: statuses.length,
        sourcesOk: statuses.filter((s) => !s.startsWith("error:")).length,
        items: full.items.map((item) => ({
          id: item.id,
          source: item.sourceName,
          title: item.title,
          url: item.url,
          ...(item.discussionUrl ? { discussionUrl: item.discussionUrl } : {}),
          ...(item.summary ? { summary: item.summary.slice(0, 140) } : {}),
          publishedAt: item.publishedAt,
          ...(item.score !== undefined ? { score: item.score } : {}),
          ...(item.comments !== undefined ? { comments: item.comments } : {}),
        })),
      };
      return { content: [{ type: "text", text: JSON.stringify(compact) }] };
    },
  );
  server.registerTool(
    infoSearchName,
    { description: infoSearchDescription, inputSchema: infoSearchInput },
    async (args) => ({
      content: [{ type: "text", text: JSON.stringify(await client.search(args, options, signal)) }],
    }),
  );
  server.registerTool(
    wikiLookupName,
    { description: wikiLookupDescription, inputSchema: wikiLookupInput },
    async (args) => ({
      content: [{ type: "text", text: JSON.stringify(await client.wikiLookup(args, signal)) }],
    }),
  );

  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const mcpClient = new Client({ name: "agent-platform-info-feeds-client", version: "1.0.0" });
  await server.connect(serverTransport);
  await mcpClient.connect(clientTransport);
  try {
    const result = await mcpClient.callTool(
      { name, arguments: (rawArgs ?? {}) as Record<string, unknown> },
      CallToolResultSchema,
      signal ? { signal } : undefined,
    );
    const text = (result.content as { type: string; text?: string }[])
      .filter((item) => item.type === "text" && typeof item.text === "string")
      .map((item) => item.text!)
      .join("\n");
    if (result.isError) throw new Error(text || "资讯引擎 MCP 调用失败");
    return JSON.parse(text);
  } finally {
    await Promise.allSettled([mcpClient.close(), server.close()]);
  }
}
