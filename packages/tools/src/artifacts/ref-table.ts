/**
 * Run-scoped repetitive pattern compressor & transparent bidirectional expander.
 *
 * Extracts high-frequency repeated URL prefixes, path/namespace prefixes, and
 * identical long strings into compact `$r1`, `$r2`, ... references at the
 * model-facing tool response boundary (keeping on-disk artifacts raw for grep),
 * and automatically expands `$rN` back in incoming tool arguments and outgoing
 * model text so neither tool calls nor user-facing replies ever leak raw refs.
 */

const REF_TOKEN_RE = /\$r(\d+)(?!\d)/g;
const URL_RE = /https?:\/\/[^\s"'<>`)\]}]+/g;
const SLASH_PATH_PREFIX_RE = /(?:[A-Za-z0-9_@.-]+[\\/]){2,}/g;
const NAMESPACE_PREFIX_RE = /(?:[A-Za-z0-9_@-]+\.){2,}/g;
const MIN_TOTAL_STRING_CHARS = 600;

const SKIP_COMPACT_KEYS = new Set([
  "artifactId",
  "rawArtifactId",
  "recordId",
  "tool",
  "refs",
  "mode",
  "status",
  "hint",
]);

const MIN_EXACT_STRING_LEN = 24;
const MIN_URL_PREFIX_LEN = 22;
const MIN_PATH_PREFIX_LEN = 18;
const MIN_OCCURRENCES = 3;
const MIN_NET_SAVINGS_CHARS = 40;
const MAX_REFS_PER_PAYLOAD = 10;

interface CandidatePattern {
  pattern: string;
  count: number;
  savings: number;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function collectStrings(value: unknown, out: string[], depth = 0): void {
  if (depth > 8 || value === null || value === undefined) return;
  if (typeof value === "string") {
    if (value.length >= MIN_PATH_PREFIX_LEN) out.push(value);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectStrings(item, out, depth + 1);
    return;
  }
  if (typeof value === "object") {
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      if (SKIP_COMPACT_KEYS.has(key)) continue;
      collectStrings(entry, out, depth + 1);
    }
  }
}

function extractUrlPrefixes(url: string): string[] {
  const prefixes: string[] = [];
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return prefixes;
  }
  const origin = parsed.origin;
  const segments = parsed.pathname.split("/").filter(Boolean);
  // Offer origin + 1..4 path segments as candidate prefixes (e.g. https://github.com/owner/repo/releases/download).
  let current = origin;
  if (current.length >= MIN_URL_PREFIX_LEN) prefixes.push(current);
  const maxDepth = Math.min(segments.length - 1, 4);
  for (let i = 0; i < maxDepth; i++) {
    current = `${current}/${segments[i]!}`;
    if (current.length >= MIN_URL_PREFIX_LEN) prefixes.push(current);
  }
  return prefixes;
}

function discoverCandidates(strings: readonly string[]): CandidatePattern[] {
  const exactCounts = new Map<string, number>();
  const prefixCounts = new Map<string, number>();

  for (const text of strings) {
    // 1. Repeated exact strings (or identical lines inside multiline text).
    if (!text.includes("\n")) {
      if (text.length >= MIN_EXACT_STRING_LEN && text.length <= 240) {
        exactCounts.set(text, (exactCounts.get(text) ?? 0) + 1);
      }
    } else {
      for (const rawLine of text.split("\n")) {
        const line = rawLine.trim();
        if (line.length >= MIN_EXACT_STRING_LEN && line.length <= 240) {
          exactCounts.set(line, (exactCounts.get(line) ?? 0) + 1);
        }
      }
    }

    // 2. Repeated URL prefixes inside any string (bare URLs or Markdown links).
    URL_RE.lastIndex = 0;
    let urlMatch: RegExpExecArray | null;
    while ((urlMatch = URL_RE.exec(text)) !== null) {
      for (const prefix of extractUrlPrefixes(urlMatch[0])) {
        prefixCounts.set(prefix, (prefixCounts.get(prefix) ?? 0) + 1);
      }
    }

    // 3. Repeated non-URL directory path prefixes (e.g. packages/core/src/agents/) and dotted namespaces (e.g. Shirobot.Plugin.MyParser.).
    const withoutUrls = text.includes("://") ? text.replace(URL_RE, " ") : text;
    SLASH_PATH_PREFIX_RE.lastIndex = 0;
    let pathMatch: RegExpExecArray | null;
    while ((pathMatch = SLASH_PATH_PREFIX_RE.exec(withoutUrls)) !== null) {
      const token = pathMatch[0];
      if (token.length >= MIN_PATH_PREFIX_LEN && token.length <= 160) {
        prefixCounts.set(token, (prefixCounts.get(token) ?? 0) + 1);
      }
    }
    NAMESPACE_PREFIX_RE.lastIndex = 0;
    let nsMatch: RegExpExecArray | null;
    while ((nsMatch = NAMESPACE_PREFIX_RE.exec(withoutUrls)) !== null) {
      const token = nsMatch[0];
      if (token.length >= MIN_PATH_PREFIX_LEN && token.length <= 160) {
        prefixCounts.set(token, (prefixCounts.get(token) ?? 0) + 1);
      }
    }
  }

  const combined = new Map<string, number>();
  for (const [pattern, count] of [...exactCounts.entries(), ...prefixCounts.entries()]) {
    if (count < MIN_OCCURRENCES) continue;
    // Never replace anything that already looks like a ref token.
    if (REF_TOKEN_RE.test(pattern)) {
      REF_TOKEN_RE.lastIndex = 0;
      continue;
    }
    REF_TOKEN_RE.lastIndex = 0;
    combined.set(pattern, Math.max(combined.get(pattern) ?? 0, count));
  }

  const scored: CandidatePattern[] = [];
  for (const [pattern, count] of combined.entries()) {
    const tokenOverhead = 4; // "$r10"
    const legendOverhead = pattern.length + 14; // `"$r10":"...",`
    const savings = (pattern.length - tokenOverhead) * count - legendOverhead;
    if (savings >= MIN_NET_SAVINGS_CHARS) {
      scored.push({ pattern, count, savings });
    }
  }

  // Prefer highest total savings, breaking ties by longer prefix first.
  scored.sort((a, b) => b.savings - a.savings || b.pattern.length - a.pattern.length);
  return scored;
}

export class PayloadRefTable {
  private readonly valueToId = new Map<string, string>();
  private readonly idToValue = new Map<string, string>();
  private nextId = 1;

  get size(): number {
    return this.idToValue.size;
  }

  snapshot(): Record<string, string> {
    return Object.fromEntries(this.idToValue.entries());
  }

  /** Bind the whole fetched URL, including its path and query, for a live citation. */
  citeUrl(url: string): string {
    return this.getOrRegister(url);
  }

  private getOrRegister(pattern: string): string {
    const existing = this.valueToId.get(pattern);
    if (existing) return existing;
    const token = `$r${this.nextId++}`;
    this.valueToId.set(pattern, token);
    this.idToValue.set(token, pattern);
    return token;
  }

  /**
   * Compacts high-frequency repeated prefixes/strings in a model-facing payload
   * into `$rN` tokens and attaches a top-level `refs` legend when net savings are positive.
   */
  compact<T>(payload: T): T {
    if (!payload || typeof payload !== "object") return payload;
    const strings: string[] = [];
    collectStrings(payload, strings);
    if (!strings.length) return payload;
    let totalChars = 0;
    for (const s of strings) totalChars += s.length;
    if (totalChars < MIN_TOTAL_STRING_CHARS) return payload;

    const candidates = discoverCandidates(strings);
    if (!candidates.length) return payload;

    // Greedily pick non-redundant candidates by simulating replacements on collected strings.
    const working = [...strings];
    const selected: Array<{ pattern: string; token: string; re: RegExp }> = [];
    for (const candidate of candidates) {
      if (selected.length >= MAX_REFS_PER_PAYLOAD) break;
      // Count remaining occurrences after earlier (longer/higher-savings) replacements.
      const re = new RegExp(escapeRegExp(candidate.pattern), "g");
      let hits = 0;
      for (const s of working) {
        const matches = s.match(re);
        if (matches) hits += matches.length;
      }
      if (hits < MIN_OCCURRENCES) continue;
      const savings = (candidate.pattern.length - 4) * hits - (candidate.pattern.length + 14);
      if (savings < MIN_NET_SAVINGS_CHARS) continue;
      const token = this.getOrRegister(candidate.pattern);
      selected.push({ pattern: candidate.pattern, token, re });
      for (let i = 0; i < working.length; i++) {
        working[i] = working[i]!.replace(re, token);
      }
    }

    if (!selected.length) return payload;

    // Apply longest patterns first so more specific prefixes win over shorter ancestors.
    const ordered = [...selected].sort((a, b) => b.pattern.length - a.pattern.length);
    const usedRefs: Record<string, string> = {};

    const replaceInString = (input: string): string => {
      let current = input;
      for (const { pattern, token, re } of ordered) {
        if (!current.includes(pattern)) continue;
        current = current.replace(re, token);
        usedRefs[token] = pattern;
      }
      return current;
    };

    const transform = (value: unknown, depth = 0): unknown => {
      if (depth > 10 || value === null || value === undefined) return value;
      if (typeof value === "string") return replaceInString(value);
      if (Array.isArray(value)) return value.map((item) => transform(item, depth + 1));
      if (typeof value === "object") {
        const out: Record<string, unknown> = {};
        for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
          out[key] = SKIP_COMPACT_KEYS.has(key) ? entry : transform(entry, depth + 1);
        }
        return out;
      }
      return value;
    };

    const compacted = transform(payload);
    if (!Object.keys(usedRefs).length) return payload;

    if (compacted && typeof compacted === "object" && !Array.isArray(compacted)) {
      const obj = compacted as Record<string, unknown>;
      const existingRefs =
        obj.refs && typeof obj.refs === "object" && !Array.isArray(obj.refs)
          ? (obj.refs as Record<string, string>)
          : undefined;
      return {
        refs: { ...(existingRefs ?? {}), ...usedRefs },
        ...obj,
      } as T;
    }
    return { refs: usedRefs, data: compacted } as T;
  }

  /**
   * Returns only the `$rN -> original` entries actually referenced in `text`.
   */
  extractUsedRefs(text: string): Record<string, string> | undefined {
    if (!this.idToValue.size || !text.includes("$r")) return undefined;
    const used: Record<string, string> = {};
    REF_TOKEN_RE.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = REF_TOKEN_RE.exec(text)) !== null) {
      const token = match[0];
      const original = this.idToValue.get(token);
      if (original) used[token] = original;
    }
    return Object.keys(used).length ? used : undefined;
  }

  /**
   * Expands any registered `$rN` tokens in text back to their original values.
   * Unknown `$r...` tokens are left untouched.
   */
  expandText(text: string): string {
    if (!this.idToValue.size || !text.includes("$r")) return text;
    return text.replace(REF_TOKEN_RE, (full) => this.idToValue.get(full) ?? full);
  }

  /**
   * Recursively expands any registered `$rN` tokens inside incoming tool arguments.
   */
  expandValue<T>(value: T, depth = 0): T {
    if (!this.idToValue.size || depth > 10 || value === null || value === undefined) return value;
    if (typeof value === "string") return this.expandText(value) as T;
    if (Array.isArray(value)) {
      return value.map((item) => this.expandValue(item, depth + 1)) as T;
    }
    if (typeof value === "object") {
      const out: Record<string, unknown> = {};
      for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
        out[key] = this.expandValue(entry, depth + 1);
      }
      return out as T;
    }
    return value;
  }
}
