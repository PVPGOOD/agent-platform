export type JsonlArtifactFormat = "jsonl-array" | "jsonl-object" | "jsonl-single";

export interface SerializedJsonl {
  lines: string[];
  format: JsonlArtifactFormat;
}

const EXPAND_SCALAR_CHARS = 240;
const EXPAND_ARRAY_CHARS = 160;
const EXPAND_ARRAY_ITEMS = 3;
const MAX_INLINE_META_CHARS = 600;
const MAX_EXPAND_DEPTH = 2;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function safeJsonLength(value: unknown): number {
  const s = JSON.stringify(value);
  return s ? s.length : 0;
}

function shouldExpandArray(arr: readonly unknown[]): boolean {
  if (arr.length === 0) return false;
  if (arr.length > EXPAND_ARRAY_ITEMS) return true;
  if (arr.some((item) => item !== null && typeof item === "object")) return true;
  return safeJsonLength(arr) > EXPAND_ARRAY_CHARS;
}

function shouldRecurseObject(obj: Record<string, unknown>): boolean {
  for (const val of Object.values(obj)) {
    if (val === undefined) continue;
    if (Array.isArray(val) && shouldExpandArray(val)) return true;
    if (isPlainObject(val) && safeJsonLength(val) > EXPAND_SCALAR_CHARS) return true;
    if (typeof val === "string" && val.length > EXPAND_SCALAR_CHARS) return true;
  }
  return false;
}

function emitInlineObject(
  inline: Record<string, unknown>,
  path: readonly (string | number)[],
  lines: string[],
): void {
  const keys = Object.keys(inline);
  if (keys.length === 0) return;

  if (path.length === 0) {
    const full = JSON.stringify(inline);
    if (full.length <= MAX_INLINE_META_CHARS || keys.length <= 4) {
      lines.push(full);
      return;
    }
    let chunk: Record<string, unknown> = {};
    let chunkChars = 2;
    for (const key of keys) {
      const val = inline[key];
      const entryLen = JSON.stringify(key).length + safeJsonLength(val) + 2;
      if (Object.keys(chunk).length > 0 && chunkChars + entryLen > MAX_INLINE_META_CHARS) {
        lines.push(JSON.stringify(chunk));
        chunk = {};
        chunkChars = 2;
      }
      chunk[key] = val;
      chunkChars += entryLen;
    }
    if (Object.keys(chunk).length > 0) {
      lines.push(JSON.stringify(chunk));
    }
    return;
  }

  lines.push(JSON.stringify([...path, inline]));
}

function expandObject(
  obj: Record<string, unknown>,
  path: readonly (string | number)[],
  lines: string[],
  depth: number,
  skipKeys?: ReadonlySet<string>,
): void {
  const inline: Record<string, unknown> = {};
  const deferred: Array<() => void> = [];

  for (const [key, val] of Object.entries(obj)) {
    if (val === undefined) continue;
    const fullPathKey = path.length === 0 ? key : `${path.join(".")}.${key}`;
    if (skipKeys?.has(fullPathKey)) continue;

    if (Array.isArray(val) && shouldExpandArray(val)) {
      if (
        val.length === 1 &&
        depth < MAX_EXPAND_DEPTH &&
        isPlainObject(val[0]) &&
        shouldRecurseObject(val[0])
      ) {
        const inner = val[0];
        deferred.push(() => expandObject(inner, [...path, key, 0], lines, depth + 1, skipKeys));
      } else {
        deferred.push(() => {
          for (let i = 0; i < val.length; i++) {
            const item = val[i] === undefined ? null : val[i];
            lines.push(JSON.stringify([...path, key, i, item]));
          }
        });
      }
    } else if (depth < MAX_EXPAND_DEPTH && isPlainObject(val) && shouldRecurseObject(val)) {
      deferred.push(() => expandObject(val, [...path, key], lines, depth + 1, skipKeys));
    } else if (safeJsonLength(val) > EXPAND_SCALAR_CHARS) {
      deferred.push(() => {
        lines.push(JSON.stringify([...path, key, val]));
      });
    } else {
      inline[key] = val;
    }
  }

  emitInlineObject(inline, path, lines);
  for (const fn of deferred) fn();
}

/**
 * Serializes any JSON-compatible value into compact, lossless JSON Lines (JSONL):
 * - Root arrays become 1 compact JSON line per element (`jsonl-array`).
 * - Root objects place compact scalar metadata on header object lines and emit
 *   collections / large fields as `[...pathSegments, value]` tuple lines (`jsonl-object`),
 *   keeping every record on 1 line with zero indentation whitespace.
 * - Primitives / empty arrays serialize as a single compact line (`jsonl-single`).
 */
export function serializeValueToJsonl(
  value: unknown,
  options?: { skipPaths?: ReadonlySet<string> | undefined },
): SerializedJsonl {
  if (Array.isArray(value)) {
    if (value.length === 0) {
      return { lines: ["[]"], format: "jsonl-single" };
    }
    return {
      lines: value.map((item) => JSON.stringify(item === undefined ? null : item)),
      format: "jsonl-array",
    };
  }
  if (isPlainObject(value)) {
    const lines: string[] = [];
    expandObject(value, [], lines, 0, options?.skipPaths);
    if (lines.length === 0) {
      lines.push("{}");
    }
    return { lines, format: "jsonl-object" };
  }
  return {
    lines: [JSON.stringify(value === undefined ? null : value)],
    format: "jsonl-single",
  };
}

/**
 * Formats any structured value as compact JSONL lines for `artifact_read` / `artifact_grep`.
 */
export function formatValueAsJsonlLines(value: unknown): string[] {
  return serializeValueToJsonl(value).lines;
}

/**
 * Formats a tool result payload for the LLM `role: "tool"` message:
 * - Top-level arrays emit pure JSONL (1 compact JSON record per line, no outer `[]`/commas).
 * - Objects and primitives emit compact single-line JSON (valid 1-line JSONL with minimal tokens).
 */
export function formatToolMessageContent(value: unknown): string {
  if (Array.isArray(value)) {
    if (value.length === 0) return "[]";
    return value.map((item) => JSON.stringify(item === undefined ? null : item)).join("\n");
  }
  return JSON.stringify(value);
}

function setAtPath(
  root: Record<string, unknown>,
  path: readonly (string | number)[],
  value: unknown,
): void {
  if (path.length === 0) return;
  let current: Record<string, unknown> | unknown[] = root;
  for (let i = 0; i < path.length - 1; i++) {
    const seg = path[i]!;
    const nextSeg = path[i + 1]!;
    const nextIsArray = typeof nextSeg === "number";
    if (Array.isArray(current)) {
      const idx = seg as number;
      const existing = current[idx];
      if (nextIsArray) {
        if (!Array.isArray(existing)) current[idx] = [];
      } else if (!isPlainObject(existing)) {
        current[idx] = {};
      }
      current = current[idx] as Record<string, unknown> | unknown[];
    } else {
      const key = String(seg);
      const existing = current[key];
      if (nextIsArray) {
        if (!Array.isArray(existing)) current[key] = [];
      } else if (!isPlainObject(existing)) {
        current[key] = {};
      }
      current = current[key] as Record<string, unknown> | unknown[];
    }
  }

  const last = path[path.length - 1]!;
  if (Array.isArray(current)) {
    const idx = last as number;
    if (isPlainObject(current[idx]) && isPlainObject(value)) {
      Object.assign(current[idx] as Record<string, unknown>, value);
    } else {
      current[idx] = value;
    }
  } else {
    const key = String(last);
    if (isPlainObject(current[key]) && isPlainObject(value)) {
      Object.assign(current[key] as Record<string, unknown>, value);
    } else {
      current[key] = value;
    }
  }
}

/**
 * Losslessly reconstructs a value from a JSONL string produced by `serializeValueToJsonl`.
 */
export function parseJsonlValue(raw: string, format?: JsonlArtifactFormat): unknown {
  const nonEmpty = raw.split(/\r?\n/).filter((line) => line.trim().length > 0);
  if (nonEmpty.length === 0) return null;

  if (format === "jsonl-single") {
    return JSON.parse(nonEmpty[0]!) as unknown;
  }
  if (format === "jsonl-array") {
    return nonEmpty.map((line) => JSON.parse(line) as unknown);
  }
  if (format === "jsonl-object") {
    const root: Record<string, unknown> = {};
    for (const line of nonEmpty) {
      const parsed = JSON.parse(line) as unknown;
      if (Array.isArray(parsed) && parsed.length >= 2) {
        const path = parsed.slice(0, -1) as Array<string | number>;
        const value = parsed[parsed.length - 1];
        setAtPath(root, path, value);
      } else if (isPlainObject(parsed)) {
        Object.assign(root, parsed);
      }
    }
    return root;
  }

  // Auto-detect when format is omitted: single-line JSON vs multi-line JSONL.
  if (nonEmpty.length === 1) {
    return JSON.parse(nonEmpty[0]!) as unknown;
  }
  const parsedLines = nonEmpty.map((line) => JSON.parse(line) as unknown);
  const looksLikeObjectRecords = parsedLines.some(
    (item) =>
      Array.isArray(item) &&
      item.length >= 2 &&
      typeof item[0] === "string" &&
      item.slice(0, -1).every((seg) => typeof seg === "string" || typeof seg === "number"),
  );
  if (looksLikeObjectRecords) {
    const root: Record<string, unknown> = {};
    for (const parsed of parsedLines) {
      if (Array.isArray(parsed) && parsed.length >= 2) {
        setAtPath(root, parsed.slice(0, -1) as Array<string | number>, parsed[parsed.length - 1]);
      } else if (isPlainObject(parsed)) {
        Object.assign(root, parsed);
      }
    }
    return root;
  }
  return parsedLines;
}

/**
 * Extracts a bounded preview window around a match inside a compact JSONL line so
 * grep never truncates away the matched text on wide single-line records.
 */
export function extractMatchWindow(
  line: string,
  matchIndex: number,
  matchLength: number,
  maxChars: number,
): string {
  if (line.length <= maxChars) return line;
  if (matchIndex < 0 || matchIndex + matchLength <= maxChars - 1) {
    return `${line.slice(0, maxChars)}…`;
  }

  // Preserve leading JSONL path tag (e.g. `["items",12,`) if short so the model sees record location.
  let prefix = "";
  if (line.startsWith("[")) {
    const tagMatch = /^\[(?:"[^"]{1,32}",|\d+,){1,4}/.exec(line);
    if (tagMatch && tagMatch[0].length <= 48 && tagMatch[0].length < matchIndex) {
      prefix = `${tagMatch[0]}…`;
    }
  }

  const budget = Math.max(40, maxChars - prefix.length);
  const before = Math.floor((budget - Math.min(matchLength, Math.floor(budget / 2))) / 2);
  let start = Math.max(prefix ? prefix.length - 1 : 0, matchIndex - before);
  let end = Math.min(line.length, start + budget);
  if (end - start < budget) {
    start = Math.max(0, end - budget);
  }
  const leftEllipsis = !prefix && start > 0 ? "…" : "";
  const rightEllipsis = end < line.length ? "…" : "";
  return `${prefix}${leftEllipsis}${line.slice(start, end)}${rightEllipsis}`;
}
