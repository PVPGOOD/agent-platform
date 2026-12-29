export interface WebEvidenceExcerpt {
  url: string;
  title: string;
  excerpt: string;
  publishedAt?: string;
  sourcePath?: string;
  line?: number;
  tableHeader?: string;
}

const words = /[\p{L}\p{N}]+/gu;

export function findWebFocus(text: string, focus: string) {
  const literal = focus.trim().toLowerCase();
  const tokens = literal.match(words) ?? [];
  const phrase = tokens.join(" ");
  const terms = [...new Set(tokens.filter((term) => term.length >= 2))].sort(
    (a, b) => b.length - a.length,
  );
  if (!literal) return undefined;
  let best:
    | {
        index: number;
        length: number;
        line: number;
        score: number;
        match: "exact" | "terms";
        tableHeader?: string;
      }
    | undefined;
  let offset = 0;
  let previousRow = "";
  let tableHeader = "";
  for (const [line, raw] of text.split(/\r?\n/).entries()) {
    const row = raw.trim();
    const isTableRow = row.startsWith("|") && row.endsWith("|");
    if (!isTableRow) tableHeader = "";
    else if (/^\|(?:\s*:?-{3,}:?\s*\|)+$/.test(row)) tableHeader = previousRow;

    const lower = raw.toLowerCase();
    const exact = lower.indexOf(literal);
    const joined = ` ${(lower.match(words) ?? []).join(" ")} `;
    const phraseMatch = Boolean(phrase && joined.includes(` ${phrase} `));
    const matched = terms.filter((term) => joined.includes(` ${term} `));
    if (exact >= 0 || phraseMatch || matched.length) {
      const score =
        (exact >= 0 ? 100 : phraseMatch ? 50 : 0) + matched.length + (isTableRow ? 0.5 : 0);
      if (!best || score > best.score) {
        const first = matched[0];
        const start = exact >= 0 ? exact : first ? lower.indexOf(first) : 0;
        best = {
          index: offset + start,
          length: exact >= 0 ? literal.length : (first?.length ?? 1),
          line: line + 1,
          score,
          match: exact >= 0 ? "exact" : "terms",
          ...(tableHeader ? { tableHeader } : {}),
        };
      }
    }
    previousRow = isTableRow ? row : "";
    offset += raw.length + (text[offset + raw.length] === "\r" ? 2 : 1);
  }
  return best;
}

export function isDocumentPayload(payload: unknown): payload is Record<string, unknown> & {
  url: string;
  content: string;
} {
  if (!payload || typeof payload !== "object") return false;
  const obj = payload as Record<string, unknown>;
  return typeof obj.url === "string" && typeof obj.content === "string";
}

export function detectSourceListField(
  payload: unknown,
): "items" | "sources" | "results" | undefined {
  if (!payload || typeof payload !== "object" || isDocumentPayload(payload)) return undefined;
  const obj = payload as Record<string, unknown>;
  if (Array.isArray(obj.items)) return "items";
  if (Array.isArray(obj.sources)) return "sources";
  if (Array.isArray(obj.results)) return "results";
  return undefined;
}

export function webEvidence(_tool: string, payload: unknown, terms: readonly string[] = []) {
  if (!payload || typeof payload !== "object") return [];
  const result = payload as Record<string, unknown>;
  const singleDoc = isDocumentPayload(result);
  const listField = singleDoc ? undefined : detectSourceListField(result);
  const sources = singleDoc
    ? [result]
    : listField && Array.isArray(result[listField])
      ? (result[listField] as unknown[])
      : [];
  const maxItems = listField === "items" ? 30 : 20;
  return sources.slice(0, maxItems).flatMap((item: unknown, index) => {
    if (!item || typeof item !== "object") return [];
    const { url, title, content, snippet, publishedAt, published, summary } = item as Record<
      string,
      unknown
    >;
    if (typeof url !== "string" || url.length > 1_000 || !/^https?:\/\//i.test(url)) return [];
    const parsed = URL.parse(url);
    if (!parsed || parsed.username || parsed.password) return [];
    const body =
      singleDoc && typeof content === "string"
        ? content
        : listField === "items" && typeof summary === "string"
          ? summary
          : typeof snippet === "string"
            ? snippet
            : typeof content === "string"
              ? content
              : typeof summary === "string"
                ? summary
                : "";
    const text = body.replace(/\s+/g, " ").trim();
    if (singleDoc && !text) return [];
    const heading = typeof title === "string" ? title.trim().slice(0, 160) : "";
    const searchable = `${heading} ${url} ${text}`.toLowerCase();
    const matched = terms.filter((term) => searchable.includes(term));
    const bodyLower = text.toLowerCase();
    const focus = matched.find((term) => bodyLower.includes(term));
    const start = focus ? Math.max(0, bodyLower.indexOf(focus) - 100) : 0;
    const end = start + 550;
    const date = typeof publishedAt === "string" ? publishedAt : published;
    const evidence: WebEvidenceExcerpt = {
      url,
      title: heading,
      excerpt: `${start ? "…" : ""}${text.slice(start, end)}${end < text.length ? "…" : ""}`,
      ...(typeof date === "string" ? { publishedAt: date.slice(0, 40) } : {}),
    };
    return [{ evidence, matches: matched.length, index }];
  });
}
