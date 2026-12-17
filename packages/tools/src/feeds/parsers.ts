import { stripXmlHtmlText } from "../artifacts/content-sanitizer.js";
import type { InfoFeedPreset, InfoItem } from "./catalog.js";

export const MAX_FEED_BYTES = 3_000_000;
export const FETCH_TIMEOUT_MS = 9_000;

export function decodeXmlEntities(text: string): string {
  return stripXmlHtmlText(text);
}

export function toIsoDate(raw?: string | number | null): string | null {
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
