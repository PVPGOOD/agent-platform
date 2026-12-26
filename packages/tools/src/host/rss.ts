import { stripXmlHtmlText } from "../artifacts/content-sanitizer.js";

export interface ParsedFeedItem {
  id: string;
  title: string;
  url: string;
  summary: string;
  author?: string;
  publishedAt: string | null;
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
  return m?.[1] ? stripXmlHtmlText(m[1]) : "";
}

function extractAtomLink(block: string): string {
  const alt = block.match(/<link[^>]*rel=["']alternate["'][^>]*href=["']([^"']+)["'][^>]*\/?>/i);
  if (alt?.[1]) return alt[1].trim();
  const any = block.match(/<link[^>]*href=["']([^"']+)["'][^>]*\/?>/i);
  if (any?.[1]) return any[1].trim();
  return extractTag(block, "link");
}

/**
 * Generic zero-dependency RSS 2.0 & Atom XML parser (host utility, zero hardcoded sources).
 */
export function parseRssOrAtomItems(xml: string, maxItems = 25): ParsedFeedItem[] {
  const items: ParsedFeedItem[] = [];
  const isAtom = /<feed[\s>]/i.test(xml) && /<entry[\s>]/i.test(xml);
  const blockRe = isAtom
    ? /<entry(?:\s[^>]*)?>([\s\S]*?)<\/entry>/gi
    : /<item(?:\s[^>]*)?>([\s\S]*?)<\/item>/gi;
  let match: RegExpExecArray | null;
  let idx = 0;

  while ((match = blockRe.exec(xml)) !== null && items.length < maxItems) {
    const block = match[1] ?? "";
    const title = extractTag(block, "title");
    const url = isAtom
      ? extractAtomLink(block)
      : extractTag(block, "link") || extractAtomLink(block);
    if (!title || !url || !/^https?:\/\//i.test(url)) continue;

    const summary = (
      extractTag(block, "description") ||
      extractTag(block, "summary") ||
      extractTag(block, "content:encoded") ||
      extractTag(block, "content")
    ).slice(0, 360);
    const published =
      extractTag(block, "pubDate") ||
      extractTag(block, "published") ||
      extractTag(block, "updated") ||
      extractTag(block, "dc:date");
    const author =
      extractTag(block, "dc:creator") || extractTag(block, "author") || extractTag(block, "name");
    const guid = extractTag(block, "guid") || extractTag(block, "id") || `item-${idx++}`;

    items.push({
      id: guid.slice(0, 120),
      title: title.slice(0, 200),
      url,
      summary,
      ...(author ? { author: author.slice(0, 80) } : {}),
      publishedAt: toIsoDate(published),
    });
  }
  return items;
}
