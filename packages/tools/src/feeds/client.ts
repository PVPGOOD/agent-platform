import { lookup } from "node:dns/promises";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { CallToolResultSchema } from "@modelcontextprotocol/sdk/types.js";
import type { z } from "zod";
import { assertSafePublicUrl } from "../web/fetch.js";
import {
  BUILTIN_INFO_FEEDS,
  infoDigestDescription,
  infoDigestInput,
  infoDigestName,
  infoSearchDescription,
  infoSearchInput,
  infoSearchName,
  wikiLookupDescription,
  wikiLookupInput,
  wikiLookupName,
  type InfoFeedPreset,
  type InfoFeedToolName,
  type InfoFeedsDeps,
  type InfoFeedsOptions,
  type InfoItem,
} from "./catalog.js";
import {
  decodeXmlEntities,
  FETCH_TIMEOUT_MS,
  MAX_FEED_BYTES,
  parseAnthropicHtml,
  parseRssOrAtom,
  toIsoDate,
} from "./parsers.js";

async function defaultResolveDns(hostname: string): Promise<string[]> {
  const records = await lookup(hostname, { all: true, verbatim: true });
  return records.map((r) => r.address);
}

function articleKey(raw: string) {
  try {
    const url = new URL(raw);
    for (const key of [...url.searchParams.keys()]) {
      if (/^(utm_.+|gclid|fbclid)$/i.test(key)) url.searchParams.delete(key);
    }
    return url.href;
  } catch {
    return raw;
  }
}

function uniqueArticles(items: InfoItem[]) {
  const articles = new Map<string, InfoItem>();
  for (const item of items) {
    const key = articleKey(item.url);
    const prior = articles.get(key);
    if (
      !prior ||
      (!prior.publishedAt && item.publishedAt) ||
      (item.category === "official_blogs" &&
        prior.category !== "official_blogs" &&
        item.publishedAt)
    )
      articles.set(key, item);
  }
  return [...articles.values()];
}

export class InfoFeedsClient {
  private readonly request: typeof fetch;
  private readonly resolveDns: (hostname: string) => Promise<string[]>;
  private readonly cache = new Map<string, { url: string; fetchedAt: number; items: InfoItem[] }>();

  constructor(deps: InfoFeedsDeps = {}) {
    this.request = deps.request ?? fetch;
    this.resolveDns = deps.resolveDns ?? defaultResolveDns;
  }

  private async safeFetchText(urlStr: string, signal?: AbortSignal): Promise<string> {
    const deadline = AbortSignal.timeout(FETCH_TIMEOUT_MS);
    const combined = signal ? AbortSignal.any([signal, deadline]) : deadline;
    let url = new URL(urlStr);
    let res: Response | undefined;
    for (let hop = 0; hop <= 4; hop++) {
      if (url.protocol !== "https:") throw new Error("仅允许 https:// 公开资讯源");
      await assertSafePublicUrl(url.href, this.resolveDns);
      res = await this.request(url.href, {
        method: "GET",
        redirect: "manual",
        headers: {
          "User-Agent":
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
          Accept:
            "application/json, application/rss+xml, application/atom+xml, application/xml, text/xml, text/html",
        },
        signal: combined,
      });
      const location = res.headers.get("location");
      if (!location || res.status < 300 || res.status >= 400) break;
      await res.body?.cancel();
      url = new URL(location, url);
      res = undefined;
    }
    if (!res) throw new Error("资讯源重定向次数过多");
    if (!res.ok) {
      await res.body?.cancel();
      throw new Error(`HTTP ${res.status}`);
    }
    if (!res.body) return "";
    const chunks: Uint8Array[] = [];
    let bytes = 0;
    for await (const chunk of res.body) {
      bytes += chunk.length;
      if (bytes > MAX_FEED_BYTES) throw new Error("资讯源内容过大");
      chunks.push(chunk);
    }
    return Buffer.concat(chunks).toString("utf8");
  }

  async fetchRss(
    source: Pick<InfoFeedPreset, "id" | "name" | "url" | "tags">,
    signal?: AbortSignal,
  ): Promise<InfoItem[]> {
    const xml = await this.safeFetchText(source.url, signal);
    if (!/<(?:rss|feed|rdf:RDF)(?:\s|>)/i.test(xml)) throw new Error("源未返回 RSS 或 Atom");
    return parseRssOrAtom(xml, { ...source, category: "engineering" });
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

  private cachedSource(id: string, url: string) {
    const entry = this.cache.get(id);
    return entry?.url === url ? entry : undefined;
  }
  private sourceMetrics(id: string, url: string) {
    const cached = this.cachedSource(id, url);
    return {
      cachedCount: cached?.items.length ?? null,
      lastFetchedAt: cached ? new Date(cached.fetchedAt).toISOString() : null,
    };
  }

  private async loadPresets(
    presets: readonly InfoFeedPreset[],
    ttlMs: number,
    refresh: boolean,
    signal?: AbortSignal,
  ): Promise<{ items: InfoItem[]; sourceStatus: Record<string, string> }> {
    signal?.throwIfAborted();
    const nowMs = Date.now();
    const sourceStatus: Record<string, string> = {};
    const results = await Promise.all(
      presets.map(async (preset) => {
        const cached = this.cachedSource(preset.id, preset.url);
        if (!refresh && cached && nowMs - cached.fetchedAt < ttlMs) {
          sourceStatus[preset.id] = `cached (${cached.items.length})`;
          return cached.items;
        }
        try {
          const items = await this.fetchPreset(preset, signal);
          signal?.throwIfAborted();
          this.cache.set(preset.id, { url: preset.url, fetchedAt: nowMs, items });
          sourceStatus[preset.id] = `ok (${items.length})`;
          return items;
        } catch (err) {
          signal?.throwIfAborted();
          sourceStatus[preset.id] = `error: ${err instanceof Error ? err.message : "fetch failed"}`;
          if (cached) sourceStatus[preset.id] += " (stale cache)";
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
        ...this.sourceMetrics(p.id, p.url),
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
            ...this.sourceMetrics(id, url),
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

    const inWindow: InfoItem[] = [];
    for (const item of items) {
      if (input.category === "ai" && item.source === "hn" && item.category !== "ai") continue;
      if (item.publishedAt) {
        const ms = Date.parse(item.publishedAt);
        if (!Number.isFinite(ms) || ms < cutoffMs || ms > maxFutureMs) continue;
      } else if (input.timeRange === "24h" || input.timeRange === "7d") {
        continue;
      }
      inWindow.push(item);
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

    const sorted = uniqueArticles(inWindow).sort((a, b) => scoreItem(b) - scoreItem(a));
    const selected: InfoItem[] = [];
    if ((input.category === "all" || input.category === "world") && !input.sources?.length) {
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
      totalCollected: sorted.length,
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

    signal?.throwIfAborted();
    const selected = activePresets.filter(
      (p) =>
        p.id !== "hn" &&
        (input.category === "all" ||
          p.category === input.category ||
          (input.category === "ai" &&
            (p.id === "lobsters" || p.category === "papers" || p.category === "official_blogs"))),
    );
    const ttlMs = Math.max(60, options.cacheTtlSeconds ?? 600) * 1000;
    const searchCommunity = async () => {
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
          signal?.throwIfAborted();
          sourceStatus.hn_search = `error: ${err instanceof Error ? err.message : "failed"}`;
        }
      }
    };
    const [loaded] = await Promise.all([
      this.loadPresets(selected, ttlMs, false, signal),
      searchCommunity(),
    ]);
    signal?.throwIfAborted();
    Object.assign(sourceStatus, loaded.sourceStatus);

    const terms = input.query.toLowerCase().split(/\s+/).filter(Boolean);
    for (const item of loaded.items) {
      if (input.category === "ai" && item.source === "lobsters" && item.category !== "ai") continue;
      if (input.category === "engineering" && item.category !== "engineering") continue;
      const hay =
        `${item.title} ${item.summary} ${item.tags.join(" ")} ${item.sourceName}`.toLowerCase();
      if (terms.every((t) => hay.includes(t))) {
        collected.push(item);
      }
    }

    const deduped = uniqueArticles(
      collected.filter((item) => {
        if (!item.publishedAt) return false;
        const date = Date.parse(item.publishedAt);
        return date >= cutoffMs && date <= Date.now() + 6 * 3600000;
      }),
    );
    const items = deduped
      .sort(
        (a, b) =>
          Date.parse(b.publishedAt!) - Date.parse(a.publishedAt!) ||
          (b.score ?? 0) - (a.score ?? 0),
      )
      .slice(0, input.limit);

    return {
      untrusted: true,
      retrievedAt: new Date().toISOString(),
      query: input.query,
      timeRange: input.timeRange,
      totalMatches: deduped.length,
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
  const mcpClient = new Client({ name: "mcp-client", version: "1.0.0" });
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
