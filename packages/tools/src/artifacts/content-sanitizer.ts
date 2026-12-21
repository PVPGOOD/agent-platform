import { parseHTML } from "linkedom";
import { Defuddle } from "defuddle/node";
import { docsLinks } from "./docs-links.js";

// Attributes can embed quoted JSON containing ">", which does not end the tag.
const HTML_TAG_REGEX = /<\/?[a-z][\w:-]*(?:[^"'<>]|"[^"]*"|'[^']*')*>/gi;

const HARD_NON_CONTENT_TAG_REGEX =
  /<(script|style|svg|noscript|iframe|template|canvas|audio|video|object|embed|dialog|select)\b[^>]*>[\s\S]*?<\/\1>/gi;

const CHROME_TAG_REGEX = /<(nav|aside|footer|form|button)\b[^>]*>[\s\S]*?<\/\1>/gi;

const MARKDOWN_HTML_WRAPPER_TAG_REGEX =
  /<\/?(?:div|span|p|section|article|header|footer|nav|aside|main|details|summary|figure|figcaption|picture|source|img|video|audio|iframe|svg|path|table|thead|tbody|tfoot|tr|th|td|colgroup|col|caption|ul|ol|li|dl|dt|dd|blockquote|center|font|small|big|sub|sup|mark|ins|del|abbr|time|label|input|button|form|a|b|strong|i|em|u|s|kbd|var|samp)\b(?:[^"'<>]|"[^"]*"|'[^']*')*\/?>/gi;

const NAMED_HTML_ENTITIES: Readonly<Record<string, string>> = {
  nbsp: " ",
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  mdash: "—",
  ndash: "–",
  hellip: "…",
  copy: "©",
  reg: "®",
  trade: "™",
  laquo: "«",
  raquo: "»",
  lsquo: "‘",
  rsquo: "’",
  ldquo: "“",
  rdquo: "”",
  bull: "•",
  middot: "·",
};

export function decodeHtmlEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (match, entity: string) => {
    if (entity[0] === "#") {
      const isHex = entity[1] === "x" || entity[1] === "X";
      const code = isHex
        ? Number.parseInt(entity.slice(2), 16)
        : Number.parseInt(entity.slice(1), 10);
      return Number.isFinite(code) && code > 0 && code < 0x10ffff ? String.fromCodePoint(code) : "";
    }
    const mapped = NAMED_HTML_ENTITIES[entity.toLowerCase()];
    return mapped ?? match;
  });
}

/**
 * Cleans RSS / Atom / API XML snippets (including double-encoded entities like `&amp;#039;`).
 */
export function stripXmlHtmlText(raw: string): string {
  const unwrapped = raw
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(HARD_NON_CONTENT_TAG_REGEX, " ");
  // Decode once (handles `&amp;#039;` / `&lt;b&gt;`), strip tags, then decode remaining entities.
  const firstPass = decodeHtmlEntities(unwrapped)
    .replace(HARD_NON_CONTENT_TAG_REGEX, " ")
    .replace(HTML_TAG_REGEX, " ");
  return decodeHtmlEntities(firstPass).replace(/\s+/g, " ").trim();
}

function cleanTableCell(cellHtml: string): string {
  return decodeHtmlEntities(
    cellHtml
      .replace(/<!--[\s\S]*?-->/g, "")
      .replace(HARD_NON_CONTENT_TAG_REGEX, "")
      .replace(/<br\b[^>]*\/?>/gi, " / ")
      .replace(/<\/(?:p|div|li)>/gi, " / ")
      .replace(HTML_TAG_REGEX, " "),
  )
    .replace(/\s+/g, " ")
    .replace(/(?:\s*\/\s*){2,}/g, " / ")
    .replace(/^(?:\s*\/\s*)+|(?:\s*\/\s*)+$/g, "")
    .replace(/\|/g, "\\|")
    .trim();
}

export function htmlTableToMarkdown(tableHtml: string): string {
  const rows: string[][] = [];
  const rowRegex = /<tr\b[^>]*>([\s\S]*?)<\/tr>/gi;
  let rowMatch: RegExpExecArray | null;
  while ((rowMatch = rowRegex.exec(tableHtml)) !== null) {
    const rowContent = rowMatch[1] ?? "";
    const cells: string[] = [];
    const cellRegex = /<t[hd]\b[^>]*>([\s\S]*?)<\/t[hd]>/gi;
    let cellMatch: RegExpExecArray | null;
    while ((cellMatch = cellRegex.exec(rowContent)) !== null) {
      cells.push(cleanTableCell(cellMatch[1] ?? ""));
    }
    if (cells.some((cell) => cell.length > 0)) {
      rows.push(cells);
    }
  }
  if (!rows.length) {
    const fallback = decodeHtmlEntities(tableHtml.replace(HTML_TAG_REGEX, " "))
      .replace(/\s+/g, " ")
      .trim();
    return fallback ? `\n\n${fallback}\n\n` : "";
  }
  const colCount = Math.max(...rows.map((row) => row.length));
  const formatRow = (row: string[]) => {
    const padded = Array.from({ length: colCount }, (_, idx) => row[idx] ?? "");
    return `| ${padded.join(" | ")} |`;
  };
  const header = formatRow(rows[0]!);
  const separator = `| ${Array.from({ length: colCount }, () => "---").join(" | ")} |`;
  const body = rows.slice(1).map(formatRow);
  const lines = body.length ? [header, separator, ...body] : [header];
  return `\n\n${lines.join("\n")}\n\n`;
}

export function convertHtmlTablesToMarkdown(input: string): string {
  const innerTableRegex = /<table\b[^>]*>(?:(?!<table\b)[\s\S])*?<\/table>/gi;
  let current = input;
  for (let pass = 0; pass < 6; pass++) {
    const next = current.replace(innerTableRegex, (table) => htmlTableToMarkdown(table));
    if (next === current) break;
    current = next;
  }
  return current;
}

function renderHtmlBodyToText(body: string): string {
  const withTables = convertHtmlTablesToMarkdown(
    body.replace(/<!--[\s\S]*?-->/g, "").replace(HARD_NON_CONTENT_TAG_REGEX, ""),
  );
  const cleaned = withTables
    .replace(/<h([1-6])\b[^>]*>([\s\S]*?)<\/h\1>/gi, (_, level, inner) => {
      const heading = decodeHtmlEntities(
        String(inner).replace(HTML_TAG_REGEX, " ").replace(/\s+/g, " ").trim(),
      );
      return heading ? `\n\n${"#".repeat(Number(level))} ${heading}\n\n` : "";
    })
    .replace(/<li\b[^>]*>/gi, "\n- ")
    .replace(/<(br|hr)\b[^>]*\/?>/gi, "\n")
    .replace(/<\/(p|div|section|article|blockquote|pre|tr|table|ul|ol|header|footer)>/gi, "\n")
    .replace(HTML_TAG_REGEX, " ");

  return decodeHtmlEntities(cleaned)
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n[ \t]+/g, "\n")
    .replace(/[ \t]{2,}/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

export function extractHtmlContent(
  html: string,
  baseUrl: string,
  includeLinks: boolean,
): {
  title: string | null;
  description: string | null;
  text: string;
  links: { text: string; url: string }[];
} {
  const titleMatch = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  const title = titleMatch?.[1]
    ? decodeHtmlEntities(titleMatch[1].replace(/\s+/g, " ").trim())
    : null;

  // Keep attribute matching within one tag. Scanning through hydration JSON
  // for a missing name attribute can otherwise block all parallel fetches.
  let description: string | null = null;
  for (const [tag] of html.matchAll(/<meta\b(?:[^"'<>]|"[^"]*"|'[^']*')*>/gi)) {
    let name = "",
      content = "";
    for (const attr of tag.matchAll(/\s([^\s=/>]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/g)) {
      const value = attr[2] ?? attr[3] ?? attr[4] ?? "";
      if (attr[1]!.toLowerCase() === "name") name = value;
      if (attr[1]!.toLowerCase() === "content") content = value;
    }
    if (name.toLowerCase() === "description" && content) {
      description = decodeHtmlEntities(content.replace(/\s+/g, " ").trim());
      break;
    }
  }

  const links: { text: string; url: string }[] = [];
  if (includeLinks) {
    const seen = new Set<string>();
    const linkRegex = /<a\b[^>]*href=["']([^"'#]+)["'][^>]*>([\s\S]*?)<\/a>/gi;
    let match: RegExpExecArray | null;
    while ((match = linkRegex.exec(html)) !== null && links.length < 25) {
      const rawHref = match[1]?.trim();
      if (!rawHref || /^(javascript|mailto|tel|data):/i.test(rawHref)) continue;
      let resolved: string;
      try {
        resolved = new URL(rawHref, baseUrl).href;
      } catch {
        continue;
      }
      if (!/^https?:\/\//i.test(resolved) || seen.has(resolved)) continue;
      const label = decodeHtmlEntities(
        match[2]!.replace(HTML_TAG_REGEX, " ").replace(/\s+/g, " ").trim(),
      );
      if (!label || label.length > 100) continue;
      seen.add(resolved);
      links.push({ text: label, url: resolved });
    }
  }

  let body = html;
  const mainMatch =
    body.match(/<main\b[^>]*>([\s\S]*?)<\/main>/i) ??
    body.match(/<article\b[^>]*>([\s\S]*?)<\/article>/i);
  if (mainMatch?.[1] && mainMatch[1].length > 200) {
    body = mainMatch[1];
  } else {
    const bodyMatch = body.match(/<body\b[^>]*>([\s\S]*?)<\/body>/i);
    if (bodyMatch?.[1]) body = bodyMatch[1];
  }

  // Strip navigation/sidebar/footer/form/button chrome, with safe fallback for tiny pages.
  const withoutChrome = body.replace(CHROME_TAG_REGEX, "");
  let text = renderHtmlBodyToText(withoutChrome);
  if (text.length < 80 && body.length !== withoutChrome.length) {
    const fallback = renderHtmlBodyToText(body);
    if (fallback.length > text.length) text = fallback;
  }

  return { title, description, text, links };
}

/**
 * Cleans `text/markdown` responses that embed verbose raw HTML tables, comments,
 * `<style>`/`<script>`/`<svg>` blocks, or wrapper tags while preserving fenced code blocks verbatim.
 */
export function sanitizeMarkdownContent(markdown: string): string {
  const fences: string[] = [];
  const shielded = markdown.replace(
    /(^|\n)(`{3,}|~{3,})[^\n]*\n[\s\S]*?\n\2[ \t]*(?=\n|$)/g,
    (block) => {
      const token = `\u0000CODE_FENCE_${fences.length}\u0000`;
      fences.push(block);
      return token;
    },
  );

  const stripped = convertHtmlTablesToMarkdown(
    shielded
      .replace(/<!--[\s\S]*?-->/g, "")
      .replace(HARD_NON_CONTENT_TAG_REGEX, "")
      .replace(/<button\b[^>]*>[\s\S]*?<\/button>/gi, ""),
  )
    .replace(/<br\b[^>]*\/?>/gi, "\n")
    .replace(/<hr\b[^>]*\/?>/gi, "\n---\n")
    .replace(/<h([1-6])\b[^>]*>([\s\S]*?)<\/h\1>/gi, (_, level, inner) => {
      const heading = decodeHtmlEntities(
        String(inner).replace(HTML_TAG_REGEX, " ").replace(/\s+/g, " ").trim(),
      );
      return heading ? `\n\n${"#".repeat(Number(level))} ${heading}\n\n` : "";
    })
    .replace(MARKDOWN_HTML_WRAPPER_TAG_REGEX, (tag) =>
      /^<\/(?:p|div|section|article|blockquote|ul|ol|li|details|summary|figure|figcaption)>/i.test(
        tag,
      )
        ? "\n"
        : "",
    );

  const normalized = decodeHtmlEntities(stripped)
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

  return normalized.replace(/\u0000CODE_FENCE_(\d+)\u0000/g, (_, idx) => fences[Number(idx)] ?? "");
}

export interface ExtractedHtmlContent {
  title: string | null;
  description: string | null;
  author?: string | null;
  published?: string | null;
  text: string;
  links: { text: string; url: string }[];
}

/**
 * Primary HTML main-content extractor powered by `linkedom` + `defuddle/node`,
 * converting articles, docs, code blocks, and HTML tables directly into clean Markdown
 * while falling back safely to deterministic `extractHtmlContent` on non-standard pages.
 */
export async function extractReadableHtmlContent(
  html: string,
  baseUrl: string,
  includeLinks: boolean,
  docsQuery?: string,
): Promise<ExtractedHtmlContent> {
  const fallback = extractHtmlContent(html, baseUrl, includeLinks && !docsQuery);
  try {
    const { document } = parseHTML(html);
    if (!document.documentElement) return fallback;
    if (docsQuery) fallback.links = docsLinks(document, baseUrl, docsQuery);
    const parsed = await Defuddle(document as unknown as Parameters<typeof Defuddle>[0], baseUrl, {
      markdown: true,
    });
    const rawMarkdown = typeof parsed.content === "string" ? parsed.content.trim() : "";
    const cleaned = rawMarkdown ? sanitizeMarkdownContent(rawMarkdown) : "";
    const title = parsed.title?.trim() || fallback.title;
    const description = parsed.description?.trim() || fallback.description;
    const author = parsed.author?.trim() || null;
    const published = parsed.published?.trim() || null;
    const useDefuddle =
      cleaned.length > 0 &&
      !(cleaned.length < 80 && fallback.text.length > Math.max(160, cleaned.length * 2));
    return {
      title,
      description,
      ...(author ? { author } : {}),
      ...(published ? { published } : {}),
      text: useDefuddle ? cleaned : fallback.text,
      links: fallback.links,
    };
  } catch {
    return fallback;
  }
}
