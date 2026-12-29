import { DOMParser, parseHTML } from "linkedom";
import { fromMarkdown } from "mdast-util-from-markdown";
import { toString } from "mdast-util-to-string";
import { visit } from "unist-util-visit";
import { findWebFocus } from "./web-evidence.js";

type Page = ReturnType<typeof parseHTML>["document"];

/** Inspect only the supplied response. A navigation hit is not a fetched source. */
export function docsLinks(source: Page | string, baseUrl: string, query: string) {
  const base = new URL(baseUrl);
  base.hash = "";
  const hits = new Map<string, { text: string; url: string; score: number }>();
  function add(href: string | null, label: string) {
    if (!href || href.length > 2048 || href.startsWith("#")) return;
    const url = URL.parse(href, base.href);
    if (
      !url ||
      url.origin !== base.origin ||
      url.username ||
      url.password ||
      !/^https?:$/.test(url.protocol)
    )
      return;
    url.hash = "";
    if (url.href === base.href || url.href.length > 2048) return;
    const text = label.replace(/\s+/g, " ").trim().slice(0, 120) || url.pathname.slice(-120);
    const score =
      (findWebFocus(text, query)?.score ?? 0) * 2 + (findWebFocus(url.pathname, query)?.score ?? 0);
    if (score > (hits.get(url.href)?.score ?? 0))
      hits.set(url.href, { text, url: url.href, score });
  }
  if (typeof source !== "string") {
    for (const anchor of source.querySelectorAll("a[href]")) {
      add(
        anchor.getAttribute("href"),
        anchor.textContent || anchor.getAttribute("aria-label") || "",
      );
    }
  } else if (/^\s*<(?:\?xml|urlset\b|sitemapindex\b)/i.test(source)) {
    const xml = new DOMParser().parseFromString(source, "text/xml");
    for (const loc of xml.querySelectorAll("loc")) add(loc.textContent?.trim() ?? null, "");
  } else if (/<a\b[^>]*href=/i.test(source)) {
    const { document } = parseHTML(source);
    for (const anchor of document.querySelectorAll("a[href]")) {
      add(
        anchor.getAttribute("href"),
        anchor.textContent || anchor.getAttribute("aria-label") || "",
      );
    }
  } else if (source.includes("](")) {
    visit(fromMarkdown(source), "link", (node) => add(node.url, toString(node)));
  }
  return [...hits.values()]
    .sort((a, b) => b.score - a.score)
    .slice(0, 8)
    .map(({ text, url }) => ({ text, url }));
}
