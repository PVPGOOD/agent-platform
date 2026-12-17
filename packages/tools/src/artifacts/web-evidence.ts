export interface WebEvidenceExcerpt {
  url: string;
  title: string;
  excerpt: string;
  publishedAt?: string;
}

export function webEvidence(tool: string, payload: unknown, terms: readonly string[] = []) {
  if (!payload || typeof payload !== "object") return [];
  const result = payload as Record<string, unknown>;
  const hits = result.sources ?? result.results;
  const sources =
    tool === "web_search" && Array.isArray(hits) ? hits : tool === "web_fetch" ? [result] : [];
  return sources.slice(0, 20).flatMap((item: unknown) => {
    if (!item || typeof item !== "object") return [];
    const { url, title, content, snippet, publishedAt, published } = item as Record<
      string,
      unknown
    >;
    if (typeof url !== "string" || url.length > 1_000 || !/^https?:\/\//i.test(url)) return [];
    const parsed = URL.parse(url);
    if (!parsed || parsed.username || parsed.password) return [];
    const body = typeof snippet === "string" ? snippet : typeof content === "string" ? content : "";
    const text = body.replace(/\s+/g, " ").trim();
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
    return [{ evidence, matches: matched.length }];
  });
}
