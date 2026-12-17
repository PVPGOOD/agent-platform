import { mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const DEFAULT_OFFLOAD_THRESHOLD_CHARS = 24_000;
const MAX_OFFLOAD_BYTES = 4 * 1024 * 1024;
const MAX_GREP_OUTPUT_CHARS = 12_000;
const MAX_LINE_PREVIEW_CHARS = 320;
const DEFAULT_RETENTION_MS = 24 * 60 * 60 * 1000;

export interface ArtifactMeta {
  artifactId: string;
  tool: string;
  filePath: string;
  bytes: number;
  lines: number;
  truncatedOnDisk: boolean;
  createdAt: string;
}

export interface RawToolArtifact {
  url?: string;
  contentType: string;
  rawBytes: number;
  rawText: string;
}

export interface OffloadedToolPayload {
  offloaded: true;
  artifactId: string;
  tool: string;
  bytes: number;
  lines: number;
  truncatedOnDisk?: true;
  schema: unknown;
  hint: string;
}

export interface ArtifactGrepInput {
  pattern: string;
  artifactId?: string | undefined;
  jsonPath?: string | undefined;
  regex?: boolean | undefined;
  ignoreCase?: boolean | undefined;
  contextLines?: number | undefined;
  maxMatches?: number | undefined;
}

export interface ArtifactReadInput {
  artifactId: string;
  jsonPath?: string | undefined;
  startLine?: number | undefined;
  endLine?: number | undefined;
  maxChars?: number | undefined;
}

function sanitizeSegment(input: string): string {
  return input.replace(/[^a-zA-Z0-9._-]+/g, "_").slice(0, 64) || "run";
}

function truncateText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  return `${text.slice(0, maxChars)}…`;
}

function previewString(value: string): string {
  const singleLine = value.replace(/\r?\n/g, "\\n");
  if (value.length <= 120) return `string (${value.length} chars): ${JSON.stringify(singleLine)}`;
  const lines = value.split(/\r?\n/).length;
  return `string (${value.length} chars, ${lines} lines) preview: ${JSON.stringify(truncateText(singleLine, 100))}`;
}

function compactSampleValue(value: unknown, depth = 0): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value === "string") return truncateText(value.replace(/\r?\n/g, " "), 80);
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
  for (const key of Object.keys(obj).slice(0, 6)) {
    out[key] = compactSampleValue(obj[key], depth + 1);
  }
  return out;
}

/**
 * Generates a compact JSON schema/skeleton summary so the model understands
 * the structure and size of an offloaded tool result without flooding context.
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
  for (const key of keys.slice(0, 20)) {
    summary[key] = summarizeJsonSchema(obj[key], depth + 1);
  }
  if (keys.length > 20) {
    summary._moreKeys = keys.slice(20, 40);
    if (keys.length > 40) summary._totalKeys = keys.length;
  }
  return summary;
}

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

  const regex = /([^.[\]]+)|\[(\d*):(\d*)\]|\[(\d+)\]|\[(\*|\s*)\]/g;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(cleaned)) !== null) {
    if (match[1] !== undefined) {
      tokens.push({ kind: "key", key: match[1] });
    } else if (match[2] !== undefined || match[3] !== undefined) {
      const start = match[2] ? Number.parseInt(match[2], 10) : 0;
      const end = match[3] ? Number.parseInt(match[3], 10) : undefined;
      tokens.push({ kind: "slice", start, end });
    } else if (match[4] !== undefined) {
      tokens.push({ kind: "index", index: Number.parseInt(match[4], 10) });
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
      // Wildcard keeps array; subsequent key tokens project across elements.
    }
  }
  return current;
}

interface SearchableUnit {
  field?: string;
  lines: string[];
}

function extractSearchableUnits(value: unknown, jsonPath?: string): SearchableUnit[] {
  if (jsonPath) {
    const target = resolveJsonPath(value, jsonPath);
    if (target === undefined) return [];
    if (typeof target === "string") {
      return [{ field: jsonPath, lines: target.split(/\r?\n/) }];
    }
    return [{ field: jsonPath, lines: JSON.stringify(target, null, 2).split(/\r?\n/) }];
  }

  // When searching the whole artifact without a jsonPath, unpack top-level or
  // nested multiline string fields (e.g. file `content`, PR `patch`, markdown)
  // so grep returns readable real lines instead of giant escaped JSON strings.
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

  const jsonLines = JSON.stringify(value, null, 2).split(/\r?\n/);
  if (multilineUnits.length === 0) {
    return [{ lines: jsonLines }];
  }
  // Search unpacked multiline fields first, plus compact metadata lines from JSON.
  const compactJsonLines = jsonLines.filter((line) => line.length <= 400);
  return [...multilineUnits, ...(compactJsonLines.length ? [{ lines: compactJsonLines }] : [])];
}

function buildMatcher(
  pattern: string,
  regex: boolean,
  ignoreCase: boolean,
): (line: string) => boolean {
  if (!pattern) throw new Error("pattern 不能为空");
  if (pattern.length > 200) throw new Error("pattern 过长（上限 200 字符）");
  if (regex) {
    const flags = ignoreCase ? "i" : "";
    const compiled = new RegExp(pattern, flags);
    return (line) => compiled.test(line);
  }
  const needle = ignoreCase ? pattern.toLowerCase() : pattern;
  return (line) => (ignoreCase ? line.toLowerCase() : line).includes(needle);
}

/**
 * Recursively parses JSON-encoded strings (e.g. MCP text[] wrappers containing
 * stringified JSON payloads) so offloaded files are stored as clean, multi-line
 * structured JSON that can be grepped and read line-by-line.
 */
function unwrapNestedJson(value: unknown, depth = 0): unknown {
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

export class ToolArtifactStore {
  private readonly dir: string;
  private readonly entries = new Map<string, ArtifactMeta>();
  private readonly parsedCache = new Map<string, unknown>();
  private seq = 0;

  constructor(
    readonly runId: string,
    readonly baseDir = join(tmpdir(), "agent-platform-tool-artifacts"),
    readonly thresholdChars = DEFAULT_OFFLOAD_THRESHOLD_CHARS,
  ) {
    this.dir = join(baseDir, sanitizeSegment(runId));
  }

  /**
   * Best-effort cleanup of stale run artifact directories older than retentionMs.
   */
  static pruneExpired(baseDir: string, retentionMs = DEFAULT_RETENTION_MS): void {
    try {
      const nowMs = Date.now();
      for (const name of readdirSync(baseDir)) {
        const full = join(baseDir, name);
        try {
          const st = statSync(full);
          if (st.isDirectory() && nowMs - st.mtimeMs > retentionMs) {
            rmSync(full, { recursive: true, force: true });
          }
        } catch {
          // ignore individual entry errors
        }
      }
    } catch {
      // ignore if directory does not exist yet
    }
  }

  list(): ArtifactMeta[] {
    return [...this.entries.values()];
  }

  /**
   * Persists a raw tool response (e.g. unstripped HTML, raw Markdown, or untruncated JSON)
   * to disk under the run's artifact namespace so the agent can inspect raw data on demand
   * via `artifact_grep` / `artifact_read` without bloating the default clean context.
   */
  saveRaw(tool: string, raw: RawToolArtifact): ArtifactMeta {
    mkdirSync(this.dir, { recursive: true });
    const artifactId = `a${++this.seq}`;
    const filePath = join(this.dir, `${artifactId}-${sanitizeSegment(tool)}-raw.json`);

    let parsedJson: unknown;
    const trimmed = raw.rawText.trim();
    if (
      raw.contentType.includes("json") ||
      (trimmed.length >= 2 &&
        ((trimmed.startsWith("{") && trimmed.endsWith("}")) ||
          (trimmed.startsWith("[") && trimmed.endsWith("]"))))
    ) {
      try {
        parsedJson = JSON.parse(trimmed);
      } catch {
        // Keep as rawText string if not valid JSON.
      }
    }

    const basePayload: Record<string, unknown> = {
      ...(raw.url ? { url: raw.url } : {}),
      contentType: raw.contentType,
      rawBytes: raw.rawBytes,
      ...(parsedJson !== undefined ? { rawJson: parsedJson } : { rawText: raw.rawText }),
    };

    let formatted = JSON.stringify(basePayload, null, 2);
    let truncatedOnDisk = false;
    let storedValue: unknown = basePayload;
    if (Buffer.byteLength(formatted, "utf8") > MAX_OFFLOAD_BYTES) {
      truncatedOnDisk = true;
      const truncatedPayload = {
        ...(raw.url ? { url: raw.url } : {}),
        contentType: raw.contentType,
        rawBytes: raw.rawBytes,
        _truncatedOnDisk: true,
        rawText: raw.rawText.slice(0, 512_000),
      };
      formatted = JSON.stringify(truncatedPayload, null, 2);
      storedValue = truncatedPayload;
    }

    writeFileSync(filePath, formatted, "utf8");
    const bytes = Buffer.byteLength(formatted, "utf8");
    const lines = formatted.split(/\r?\n/).length;
    const meta: ArtifactMeta = {
      artifactId,
      tool: `${tool}:raw`,
      filePath,
      bytes,
      lines,
      truncatedOnDisk,
      createdAt: new Date().toISOString(),
    };
    this.entries.set(artifactId, meta);
    this.parsedCache.set(artifactId, storedValue);
    return meta;
  }

  /**
   * Offloads a large tool result to disk as formatted JSON and returns a compact
   * schema + preview handle for the model context. Returns null if below threshold.
   */
  maybeOffload(tool: string, result: unknown): OffloadedToolPayload | null {
    if (tool === "artifact_grep" || tool === "artifact_read") return null;
    const compactJson = JSON.stringify(result);
    if (!compactJson || compactJson.length <= this.thresholdChars) return null;

    mkdirSync(this.dir, { recursive: true });
    const artifactId = `a${++this.seq}`;
    const filePath = join(this.dir, `${artifactId}-${sanitizeSegment(tool)}.json`);

    const normalized = unwrapNestedJson(result);
    let formatted = JSON.stringify(normalized, null, 2);
    let truncatedOnDisk = false;
    let storedValue = normalized;
    if (Buffer.byteLength(formatted, "utf8") > MAX_OFFLOAD_BYTES) {
      truncatedOnDisk = true;
      const truncatedPayload = {
        _truncatedOnDisk: true,
        _originalBytes: Buffer.byteLength(formatted, "utf8"),
        preview: formatted.slice(0, 512_000),
      };
      formatted = JSON.stringify(truncatedPayload, null, 2);
      storedValue = truncatedPayload;
    }

    writeFileSync(filePath, formatted, "utf8");
    const bytes = Buffer.byteLength(formatted, "utf8");
    const lines = formatted.split(/\r?\n/).length;
    const meta: ArtifactMeta = {
      artifactId,
      tool,
      filePath,
      bytes,
      lines,
      truncatedOnDisk,
      createdAt: new Date().toISOString(),
    };
    this.entries.set(artifactId, meta);
    this.parsedCache.set(artifactId, storedValue);

    return {
      offloaded: true,
      artifactId,
      tool,
      bytes,
      lines,
      ...(truncatedOnDisk ? { truncatedOnDisk: true } : {}),
      schema: summarizeJsonSchema(normalized),
      hint: `完整 JSON 已落盘（artifactId: "${artifactId}"）。请用 artifact_grep 搜索关键词/正则，或用 artifact_read 按 jsonPath / 行号精确读取需要的片段；未读取或被截断的内容必须如实告知用户，严禁猜测或编造。`,
    };
  }

  private load(artifactId: string): { meta: ArtifactMeta; data: unknown } {
    if (!/^a\d+$/.test(artifactId)) {
      throw new Error(`无效的 artifactId: ${artifactId}`);
    }
    const meta = this.entries.get(artifactId);
    if (!meta) {
      const available = [...this.entries.keys()].join(", ") || "无";
      throw new Error(`未找到落盘结果 ${artifactId}（当前可用：${available}）`);
    }
    if (this.parsedCache.has(artifactId)) {
      return { meta, data: this.parsedCache.get(artifactId) };
    }
    const raw = readFileSync(meta.filePath, "utf8");
    const data = JSON.parse(raw) as unknown;
    this.parsedCache.set(artifactId, data);
    return { meta, data };
  }

  grep(input: ArtifactGrepInput): {
    pattern: string;
    totalMatches: number;
    truncated: boolean;
    searchedArtifacts: string[];
    matches: Array<{
      artifactId: string;
      tool: string;
      field?: string;
      line: number;
      text: string;
      context?: string[];
    }>;
  } {
    const matcher = buildMatcher(input.pattern, input.regex ?? false, input.ignoreCase ?? true);
    const contextLines = Math.max(0, Math.min(5, input.contextLines ?? 2));
    const maxMatches = Math.max(1, Math.min(50, input.maxMatches ?? 20));
    const targetIds = input.artifactId ? [input.artifactId] : [...this.entries.keys()];

    const matches: Array<{
      artifactId: string;
      tool: string;
      field?: string;
      line: number;
      text: string;
      context?: string[];
    }> = [];
    let totalMatches = 0;
    let truncated = false;
    let outputChars = 0;

    for (const id of targetIds) {
      const { meta, data } = this.load(id);
      const units = extractSearchableUnits(data, input.jsonPath);
      for (const unit of units) {
        for (let i = 0; i < unit.lines.length; i++) {
          const lineText = unit.lines[i]!;
          if (!matcher(lineText)) continue;
          totalMatches++;
          if (matches.length >= maxMatches || outputChars >= MAX_GREP_OUTPUT_CHARS) {
            truncated = true;
            continue;
          }
          const preview = truncateText(lineText, MAX_LINE_PREVIEW_CHARS);
          let context: string[] | undefined;
          if (contextLines > 0) {
            const start = Math.max(0, i - contextLines);
            const end = Math.min(unit.lines.length - 1, i + contextLines);
            context = [];
            for (let j = start; j <= end; j++) {
              const marker = j === i ? ">" : " ";
              context.push(
                `${marker}${j + 1}: ${truncateText(unit.lines[j]!, MAX_LINE_PREVIEW_CHARS)}`,
              );
            }
          }
          const entry = {
            artifactId: meta.artifactId,
            tool: meta.tool,
            ...(unit.field ? { field: unit.field } : {}),
            line: i + 1,
            text: preview,
            ...(context ? { context } : {}),
          };
          outputChars += JSON.stringify(entry).length;
          matches.push(entry);
        }
      }
    }

    return {
      pattern: input.pattern,
      totalMatches,
      truncated,
      searchedArtifacts: targetIds,
      matches,
    };
  }

  read(input: ArtifactReadInput): {
    artifactId: string;
    tool: string;
    jsonPath?: string;
    totalLines: number;
    startLine: number;
    endLine: number;
    truncated: boolean;
    content: string;
  } {
    const { meta, data } = this.load(input.artifactId);
    const target = input.jsonPath ? resolveJsonPath(data, input.jsonPath) : data;
    if (target === undefined) {
      throw new Error(`在 ${input.artifactId} 中未找到路径 "${input.jsonPath}"`);
    }
    const text = typeof target === "string" ? target : JSON.stringify(target, null, 2);
    const allLines = text.split(/\r?\n/);
    const totalLines = allLines.length;
    const startLine = Math.max(1, Math.min(totalLines, input.startLine ?? 1));
    const requestedEnd = input.endLine ?? startLine + 249;
    const maxLineEnd = Math.min(totalLines, startLine + 499);
    const endLine = Math.max(startLine, Math.min(requestedEnd, maxLineEnd));
    const maxChars = Math.max(500, Math.min(32_000, input.maxChars ?? 16_000));

    const slice = allLines.slice(startLine - 1, endLine);
    let content = slice.map((line, idx) => `${startLine + idx}: ${line}`).join("\n");
    let truncated = endLine < totalLines;
    if (content.length > maxChars) {
      content = `${content.slice(0, maxChars)}\n…(已按 maxChars=${maxChars} 截断，请缩小行号范围或使用 artifact_grep；未读部分严禁猜测编造，无法补读时请如实说明)`;
      truncated = true;
    }

    return {
      artifactId: meta.artifactId,
      tool: meta.tool,
      ...(input.jsonPath ? { jsonPath: input.jsonPath } : {}),
      totalLines,
      startLine,
      endLine,
      truncated,
      content,
    };
  }
}
