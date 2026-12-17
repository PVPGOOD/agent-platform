import { z } from "zod";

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
