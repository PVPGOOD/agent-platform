import { formatValueAsJsonlLines } from "./jsonl.js";

/**
 * Resolves a lightweight JSONPath expression such as:
 * - "content"
 * - "result.files[0].patch"
 * - "items[0:5]"
 * - "files[].filename"
 */
export function resolveJsonPath(root: unknown, rawPath?: string): unknown {
  if (!rawPath || !rawPath.trim() || rawPath.trim() === "$") return root;
  const cleaned = rawPath.trim().replace(/^\$\.?/, "");
  const tokens: Array<
    | { kind: "key"; key: string }
    | { kind: "index"; index: number }
    | { kind: "slice"; start: number; end: number | undefined }
    | { kind: "wildcard" }
  > = [];

  const regex = /([^.[\]]+)|\["([^"]+)"\]|\['([^']+)'\]|\[(\d*):(\d*)\]|\[(\d+)\]|\[(\*|\s*)\]/g;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(cleaned)) !== null) {
    if (match[1] !== undefined) {
      tokens.push({ kind: "key", key: match[1] });
    } else if (match[2] !== undefined) {
      tokens.push({ kind: "key", key: match[2] });
    } else if (match[3] !== undefined) {
      tokens.push({ kind: "key", key: match[3] });
    } else if (match[4] !== undefined || match[5] !== undefined) {
      const start = match[4] ? Number.parseInt(match[4], 10) : 0;
      const end = match[5] ? Number.parseInt(match[5], 10) : undefined;
      tokens.push({ kind: "slice", start, end });
    } else if (match[6] !== undefined) {
      tokens.push({ kind: "index", index: Number.parseInt(match[6], 10) });
    } else {
      tokens.push({ kind: "wildcard" });
    }
  }

  let current: unknown = root;
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]!;
    if (current === null || current === undefined) return undefined;
    if (token.kind === "key") {
      if (Array.isArray(current)) {
        current = current.map((item) =>
          item && typeof item === "object"
            ? (item as Record<string, unknown>)[token.key]
            : undefined,
        );
      } else if (typeof current === "object") {
        current = (current as Record<string, unknown>)[token.key];
      } else {
        return undefined;
      }
    } else if (token.kind === "index") {
      if (!Array.isArray(current)) return undefined;
      current = current[token.index];
    } else if (token.kind === "slice") {
      if (!Array.isArray(current)) return undefined;
      current = current.slice(token.start, token.end);
    } else if (token.kind === "wildcard") {
      if (!Array.isArray(current)) return undefined;
    }
  }
  return current;
}

export interface SearchableUnit {
  field?: string;
  lines: string[];
}

function stripUnpackedMultilineStrings(node: unknown, depth = 0): unknown {
  if (depth > 3 || node === null || node === undefined) return node;
  if (typeof node === "string") {
    return node.includes("\n") && node.length >= 160 ? "[multiline]" : node;
  }
  if (Array.isArray(node)) {
    const limit = Math.min(node.length, 40);
    return node.map((item, i) =>
      i < limit ? stripUnpackedMultilineStrings(item, depth + 1) : item,
    );
  }
  if (typeof node === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
      out[k] = stripUnpackedMultilineStrings(v, depth + 1);
    }
    return out;
  }
  return node;
}

export function extractSearchableUnits(value: unknown, jsonPath?: string): SearchableUnit[] {
  if (jsonPath) {
    const target = resolveJsonPath(value, jsonPath);
    if (target === undefined) return [];
    if (typeof target === "string") {
      return [{ field: jsonPath, lines: target.split(/\r?\n/) }];
    }
    return [{ field: jsonPath, lines: formatValueAsJsonlLines(target) }];
  }

  const multilineUnits: SearchableUnit[] = [];
  const visit = (node: unknown, path: string, depth: number) => {
    if (depth > 3 || node === null || node === undefined) return;
    if (typeof node === "string") {
      if (node.includes("\n") && node.length >= 160) {
        multilineUnits.push({ field: path || "$", lines: node.split(/\r?\n/) });
      }
      return;
    }
    if (Array.isArray(node)) {
      const limit = Math.min(node.length, 40);
      for (let i = 0; i < limit; i++) {
        visit(node[i], `${path}[${i}]`, depth + 1);
      }
      return;
    }
    if (typeof node === "object") {
      for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
        visit(v, path ? `${path}.${k}` : k, depth + 1);
      }
    }
  };
  visit(value, "", 0);

  if (multilineUnits.length === 0) {
    return [{ lines: formatValueAsJsonlLines(value) }];
  }
  const compactJsonlLines = formatValueAsJsonlLines(stripUnpackedMultilineStrings(value));
  return [...multilineUnits, ...(compactJsonlLines.length ? [{ lines: compactJsonlLines }] : [])];
}

export interface LineMatcher {
  find(line: string): { index: number; length: number } | null;
}

export function buildMatcher(pattern: string, regex: boolean, ignoreCase: boolean): LineMatcher {
  if (!pattern) throw new Error("pattern 不能为空");
  if (pattern.length > 200) throw new Error("pattern 过长（上限 200 字符）");
  if (regex) {
    const flags = ignoreCase ? "i" : "";
    const compiled = new RegExp(pattern, flags);
    return {
      find(line: string) {
        const hit = compiled.exec(line);
        return hit ? { index: hit.index, length: hit[0].length } : null;
      },
    };
  }
  const needle = ignoreCase ? pattern.toLowerCase() : pattern;
  return {
    find(line: string) {
      const idx = (ignoreCase ? line.toLowerCase() : line).indexOf(needle);
      return idx >= 0 ? { index: idx, length: needle.length } : null;
    },
  };
}

/**
 * Recursively parses JSON-encoded strings (e.g. MCP text[] wrappers containing
 * stringified JSON payloads) so offloaded files are stored as clean, multi-line
 * structured JSON that can be grepped and read line-by-line.
 */
export function unwrapNestedJson(value: unknown, depth = 0): unknown {
  if (depth > 3 || value === null || value === undefined) return value;
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (
      trimmed.length >= 2 &&
      ((trimmed.startsWith("{") && trimmed.endsWith("}")) ||
        (trimmed.startsWith("[") && trimmed.endsWith("]")))
    ) {
      try {
        return unwrapNestedJson(JSON.parse(trimmed), depth + 1);
      } catch {
        return value;
      }
    }
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => unwrapNestedJson(item, depth + 1));
  }
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = unwrapNestedJson(v, depth + 1);
    }
    return out;
  }
  return value;
}
