export type JsonlRecordFormat = "jsonl-array" | "jsonl-object" | "jsonl-single";

export interface SerializedJsonl {
  lines: string[];
  format: JsonlRecordFormat;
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
): void {
  const inline: Record<string, unknown> = {};
  const deferred: Array<() => void> = [];

  for (const [key, val] of Object.entries(obj)) {
    if (val === undefined) continue;
    if (Array.isArray(val) && shouldExpandArray(val)) {
      if (
        val.length === 1 &&
        depth < MAX_EXPAND_DEPTH &&
        isPlainObject(val[0]) &&
        shouldRecurseObject(val[0])
      ) {
        const inner = val[0];
        deferred.push(() => expandObject(inner, [...path, key, 0], lines, depth + 1));
      } else {
        deferred.push(() => {
          for (let i = 0; i < val.length; i++) {
            const item = val[i] === undefined ? null : val[i];
            lines.push(JSON.stringify([...path, key, i, item]));
          }
        });
      }
    } else if (depth < MAX_EXPAND_DEPTH && isPlainObject(val) && shouldRecurseObject(val)) {
      deferred.push(() => expandObject(val, [...path, key], lines, depth + 1));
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

export function serializeValueToJsonl(value: unknown): SerializedJsonl {
  if (Array.isArray(value)) {
    if (value.length === 0) return { lines: ["[]"], format: "jsonl-single" };
    return {
      lines: value.map((item) => JSON.stringify(item === undefined ? null : item)),
      format: "jsonl-array",
    };
  }
  if (isPlainObject(value)) {
    const lines: string[] = [];
    expandObject(value, [], lines, 0);
    if (lines.length === 0) lines.push("{}");
    return { lines, format: "jsonl-object" };
  }
  return {
    lines: [JSON.stringify(value === undefined ? null : value)],
    format: "jsonl-single",
  };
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
    const nextIsArray = typeof path[i + 1] === "number";
    if (Array.isArray(current)) {
      const idx = seg as number;
      if (nextIsArray) {
        if (!Array.isArray(current[idx])) current[idx] = [];
      } else if (!isPlainObject(current[idx])) {
        current[idx] = {};
      }
      current = current[idx] as Record<string, unknown> | unknown[];
    } else {
      const key = String(seg);
      if (nextIsArray) {
        if (!Array.isArray(current[key])) current[key] = [];
      } else if (!isPlainObject(current[key])) {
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

export function parseJsonlValue(lines: readonly string[], format?: JsonlRecordFormat): unknown {
  const nonEmpty = lines.filter((line) => line.trim().length > 0);
  if (nonEmpty.length === 0) return null;
  if (format === "jsonl-single") return JSON.parse(nonEmpty[0]!) as unknown;
  if (format === "jsonl-array") return nonEmpty.map((line) => JSON.parse(line) as unknown);
  if (format === "jsonl-object") {
    const root: Record<string, unknown> = {};
    for (const line of nonEmpty) {
      const parsed = JSON.parse(line) as unknown;
      if (Array.isArray(parsed) && parsed.length >= 2) {
        setAtPath(root, parsed.slice(0, -1) as Array<string | number>, parsed[parsed.length - 1]);
      } else if (isPlainObject(parsed)) {
        Object.assign(root, parsed);
      }
    }
    return root;
  }
  return nonEmpty.length === 1
    ? (JSON.parse(nonEmpty[0]!) as unknown)
    : nonEmpty.map((line) => JSON.parse(line) as unknown);
}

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
  if (end - start < budget) start = Math.max(0, end - budget);
  const leftEllipsis = !prefix && start > 0 ? "…" : "";
  const rightEllipsis = end < line.length ? "…" : "";
  return `${prefix}${leftEllipsis}${line.slice(start, end)}${rightEllipsis}`;
}
