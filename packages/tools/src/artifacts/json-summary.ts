const NOISY_META_KEYS = new Set([
  "node_id",
  "gravatar_id",
  "avatar_url",
  "events_url",
  "received_events_url",
  "followers_url",
  "following_url",
  "gists_url",
  "starred_url",
  "subscriptions_url",
  "organizations_url",
  "repos_url",
  "etag",
  "sha256",
  "sha512",
  "checksum",
  "signature",
  "raw_html",
  "rawHtml",
]);

const GIT_FULL_SHA_RE = /^[0-9a-f]{40}$/i;
const LONG_HEX_RE = /^[0-9a-f]{24,}$/i;
const LONG_BASE64_RE = /^(?:data:[^;]+;base64,)?[A-Za-z0-9+/=_-]{48,}$/;

export function truncateText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  return `${text.slice(0, maxChars)}…`;
}

/**
 * Compacts noisy hashes, full 40-char SHAs, and opaque base64/token blobs
 * so schema previews and inline samples never pollute model context with junk hashes.
 */
export function compactNoiseString(value: string): string | null {
  const trimmed = value.trim();
  if (GIT_FULL_SHA_RE.test(trimmed)) {
    return `${trimmed.slice(0, 7)}… (${trimmed.length}c sha)`;
  }
  if (LONG_HEX_RE.test(trimmed)) {
    return `<hash:${trimmed.length}c>`;
  }
  if (trimmed.length >= 64 && !/\s/.test(trimmed) && LONG_BASE64_RE.test(trimmed)) {
    return `<opaque:${trimmed.length}c>`;
  }
  return null;
}

export function previewString(value: string): string {
  const compacted = compactNoiseString(value);
  if (compacted) return compacted;
  const singleLine = value.replace(/\r?\n/g, "\\n");
  if (value.length <= 120) return `string (${value.length} chars): ${JSON.stringify(singleLine)}`;
  const lines = value.split(/\r?\n/).length;
  return `string (${value.length} chars, ${lines} lines) preview: ${JSON.stringify(truncateText(singleLine, 100))}`;
}

export function compactSampleValue(value: unknown, depth = 0): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value === "string") {
    const compacted = compactNoiseString(value);
    if (compacted) return compacted;
    return truncateText(value.replace(/\r?\n/g, " "), 80);
  }
  if (typeof value === "number" || typeof value === "boolean") return value;
  if (depth >= 2) {
    if (Array.isArray(value)) return `[Array(${value.length})]`;
    return `{Object(${Object.keys(value as Record<string, unknown>).length} keys)}`;
  }
  if (Array.isArray(value)) {
    return value.slice(0, 2).map((item) => compactSampleValue(item, depth + 1));
  }
  const obj = value as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  let included = 0;
  for (const key of Object.keys(obj)) {
    if (NOISY_META_KEYS.has(key)) continue;
    out[key] = compactSampleValue(obj[key], depth + 1);
    if (++included >= 6) break;
  }
  return out;
}

/**
 * Generates a compact, noise-stripped JSON schema/skeleton summary so the model
 * understands the structure and size of an offloaded tool result without flooding
 * context with hashes, base64 blobs, or redundant metadata URLs.
 */
export function summarizeJsonSchema(value: unknown, depth = 0): unknown {
  if (value === null) return "null";
  if (value === undefined) return "undefined";
  if (typeof value === "string") return previewString(value);
  if (typeof value === "number") return `number (${value})`;
  if (typeof value === "boolean") return `boolean (${value})`;
  if (depth >= 4) {
    if (Array.isArray(value)) return `array (${value.length} items)`;
    return `object (${Object.keys(value as Record<string, unknown>).length} keys)`;
  }
  if (Array.isArray(value)) {
    const sampleItems = value.slice(0, 2);
    return {
      _type: "array",
      length: value.length,
      ...(sampleItems.length > 0
        ? {
            itemSchema: summarizeJsonSchema(sampleItems[0], depth + 1),
            sample: sampleItems.map((item) => compactSampleValue(item, 0)),
          }
        : {}),
    };
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj);
  const summary: Record<string, unknown> = {};
  let omittedNoise = 0;
  let included = 0;
  const overflowKeys: string[] = [];
  for (const key of keys) {
    if (NOISY_META_KEYS.has(key)) {
      omittedNoise++;
      continue;
    }
    if (included < 20) {
      summary[key] = summarizeJsonSchema(obj[key], depth + 1);
      included++;
    } else {
      overflowKeys.push(key);
    }
  }
  if (omittedNoise > 0) summary._omittedMetaKeys = omittedNoise;
  if (overflowKeys.length > 0) {
    summary._moreKeys = overflowKeys.slice(0, 20);
    if (overflowKeys.length > 20) summary._totalKeys = keys.length;
  }
  return summary;
}

/**
 * Checks whether a structured payload contains large collections or long multiline
 * text that should be offloaded to disk for grep/ranged reading.
 */
export function hasLargeCollectionOrText(
  value: unknown,
  maxArrayItems = 8,
  maxLines = 30,
  depth = 0,
): boolean {
  if (depth > 3 || value === null || value === undefined) return false;
  if (typeof value === "string") {
    if (value.length > 1_200) return true;
    let lines = 1;
    for (let i = 0; i < value.length; i++) {
      if (value.charCodeAt(i) === 10 && ++lines > maxLines) return true;
    }
    return false;
  }
  if (Array.isArray(value)) {
    if (value.length > maxArrayItems) return true;
    return value.some((item) => hasLargeCollectionOrText(item, maxArrayItems, maxLines, depth + 1));
  }
  if (typeof value === "object") {
    return Object.values(value as Record<string, unknown>).some((v) =>
      hasLargeCollectionOrText(v, maxArrayItems, maxLines, depth + 1),
    );
  }
  return false;
}
