import { mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hasLargeCollectionOrText, summarizeJsonSchema, truncateText } from "./json-summary.js";
import {
  extractMatchWindow,
  formatValueAsJsonlLines,
  parseJsonlValue,
  serializeValueToJsonl,
  type JsonlArtifactFormat,
} from "./jsonl.js";
import { findWebFocus, webEvidence, type WebEvidenceExcerpt } from "./web-evidence.js";

export { summarizeJsonSchema } from "./json-summary.js";

export const DEFAULT_OFFLOAD_THRESHOLD_CHARS = 8_000;
export const MCP_OFFLOAD_THRESHOLD_CHARS = 6_000;
export const EXTERNAL_MCP_OFFLOAD_THRESHOLD_CHARS = 4_000;
export const MCP_ALWAYS_OFFLOAD_MIN_CHARS = 4_000;
const MAX_OFFLOAD_BYTES = 4 * 1024 * 1024;
const MAX_SCHEMA_CHARS = 2_000;
const MAX_GREP_OUTPUT_CHARS = 12_000;
const MAX_LINE_PREVIEW_CHARS = 480;
const DEFAULT_RETENTION_MS = 24 * 60 * 60 * 1000;

export interface ArtifactMeta {
  artifactId: string;
  tool: string;
  filePath: string;
  format: JsonlArtifactFormat;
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
  preview?: WebEvidenceExcerpt[];
  links?: { text: string; url: string }[];
  readFields?: { artifactId: string; jsonPath: string }[];
  readContent?: Pick<ArtifactReadInput, "artifactId" | "jsonPath" | "startLine" | "endLine">;
  focusMatch?: "exact" | "terms" | "none";
  contentTruncated?: true;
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

export interface MaybeOffloadOptions {
  thresholdChars?: number | undefined;
  offloadLargeCollections?: boolean | undefined;
  /** Offload any structured MCP result above thresholdChars (default 240) so only its JSON schema + artifactId enter context. */
  alwaysOffload?: boolean | undefined;
  webFocus?: string | undefined;
}

function sanitizeSegment(input: string): string {
  return input.replace(/[^a-zA-Z0-9._-]+/g, "_").slice(0, 64) || "run";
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
      // Wildcard keeps array; subsequent key tokens project across elements.
    }
  }
  return current;
}

interface SearchableUnit {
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

function extractSearchableUnits(value: unknown, jsonPath?: string): SearchableUnit[] {
  if (jsonPath) {
    const target = resolveJsonPath(value, jsonPath);
    if (target === undefined) return [];
    if (typeof target === "string") {
      return [{ field: jsonPath, lines: target.split(/\r?\n/) }];
    }
    return [{ field: jsonPath, lines: formatValueAsJsonlLines(target) }];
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

  if (multilineUnits.length === 0) {
    return [{ lines: formatValueAsJsonlLines(value) }];
  }
  // Search unpacked multiline fields first, plus compact JSONL metadata/collection lines
  // with already-unpacked multiline strings elided to avoid duplicate hits.
  const compactJsonlLines = formatValueAsJsonlLines(stripUnpackedMultilineStrings(value));
  return [...multilineUnits, ...(compactJsonlLines.length ? [{ lines: compactJsonlLines }] : [])];
}

interface LineMatcher {
  find(line: string): { index: number; length: number } | null;
}

function buildMatcher(pattern: string, regex: boolean, ignoreCase: boolean): LineMatcher {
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
    const filePath = join(this.dir, `${artifactId}-${sanitizeSegment(tool)}-raw.jsonl`);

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

    let serialized = serializeValueToJsonl(basePayload);
    let formatted = serialized.lines.join("\n");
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
      serialized = serializeValueToJsonl(truncatedPayload);
      formatted = serialized.lines.join("\n");
      storedValue = truncatedPayload;
    }

    writeFileSync(filePath, formatted, "utf8");
    const bytes = Buffer.byteLength(formatted, "utf8");
    const lines = serialized.lines.length;
    const meta: ArtifactMeta = {
      artifactId,
      tool: `${tool}:raw`,
      filePath,
      format: serialized.format,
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
   * Offloads a large or structured-collection tool result to disk as compact JSONL and returns
   * a noise-stripped schema + preview handle for the model context.
   */
  maybeOffload(
    tool: string,
    result: unknown,
    options?: MaybeOffloadOptions,
  ): OffloadedToolPayload | null {
    if (
      tool === "artifact_grep" ||
      tool === "artifact_read" ||
      tool === "research_read" ||
      tool === "skills_read" ||
      tool === "tool_discover"
    )
      return null;
    const compactJson = JSON.stringify(result);
    if (!compactJson) return null;
    const threshold = options?.thresholdChars ?? this.thresholdChars;
    const normalized = unwrapNestedJson(result);
    const shouldOffload =
      compactJson.length > threshold ||
      (Boolean(options?.alwaysOffload) &&
        compactJson.length > MCP_ALWAYS_OFFLOAD_MIN_CHARS &&
        typeof normalized === "object" &&
        normalized !== null) ||
      (Boolean(options?.offloadLargeCollections) && hasLargeCollectionOrText(normalized));
    if (!shouldOffload) return null;

    mkdirSync(this.dir, { recursive: true });
    const artifactId = `a${++this.seq}`;
    const filePath = join(this.dir, `${artifactId}-${sanitizeSegment(tool)}.jsonl`);
    let serialized = serializeValueToJsonl(normalized);
    let formatted = serialized.lines.join("\n");
    let truncatedOnDisk = false;
    let storedValue = normalized;
    if (Buffer.byteLength(formatted, "utf8") > MAX_OFFLOAD_BYTES) {
      truncatedOnDisk = true;
      const truncatedPayload = {
        _truncatedOnDisk: true,
        _originalBytes: Buffer.byteLength(formatted, "utf8"),
        preview: formatted.slice(0, 512_000),
      };
      serialized = serializeValueToJsonl(truncatedPayload);
      formatted = serialized.lines.join("\n");
      storedValue = truncatedPayload;
    }

    writeFileSync(filePath, formatted, "utf8");
    const bytes = Buffer.byteLength(formatted, "utf8");
    const lines = serialized.lines.length;
    const meta: ArtifactMeta = {
      artifactId,
      tool,
      filePath,
      format: serialized.format,
      bytes,
      lines,
      truncatedOnDisk,
      createdAt: new Date().toISOString(),
    };
    this.entries.set(artifactId, meta);
    this.parsedCache.set(artifactId, storedValue);

    const web =
      storedValue && typeof storedValue === "object"
        ? (storedValue as Record<string, unknown>)
        : undefined;
    const content =
      tool === "web_fetch" && typeof web?.content === "string" ? web.content : undefined;
    const feed = (tool === "info_digest" || tool === "info_search") && Array.isArray(web?.items);
    const sourcePath = feed
      ? "items"
      : tool === "web_search"
        ? Array.isArray(web?.sources)
          ? "sources"
          : Array.isArray(web?.results)
            ? "results"
            : undefined
        : undefined;
    const focus = options?.webFocus;
    const match = content && focus ? findWebFocus(content, focus) : undefined;
    const preview = webEvidence(tool, storedValue)
      .slice(0, feed ? 6 : sourcePath ? 3 : tool === "web_fetch" ? 1 : 5)
      .map(({ evidence, index }) => {
        if (sourcePath) {
          return {
            ...evidence,
            excerpt: truncateText(evidence.excerpt, feed ? 150 : 300),
            sourcePath: `${sourcePath}[${index}]`,
          };
        }
        if (!content || !match) return evidence;
        const start = match.index ? content.lastIndexOf("\n", match.index - 1) + 1 : 0;
        const next = content.indexOf("\n", match.index);
        const line = content.slice(start, next < 0 ? undefined : next).trimEnd();
        return {
          ...evidence,
          excerpt: extractMatchWindow(line, match.index - start, match.length, 550),
          line: match.line,
          ...(match.tableHeader ? { tableHeader: truncateText(match.tableHeader, 220) } : {}),
        };
      });
    const readContent =
      content !== undefined
        ? {
            artifactId,
            jsonPath: "content",
            ...(match ? { startLine: Math.max(1, match.line - 1), endLine: match.line + 1 } : {}),
          }
        : undefined;
    // Avoid putting a second sample of the same body or search hits in the schema.
    const schema = readContent
      ? { content: "string", ...(Array.isArray(web?.links) ? { links: "array" } : {}) }
      : sourcePath
        ? { [sourcePath]: { length: (web?.[sourcePath] as unknown[]).length } }
        : summarizeJsonSchema(storedValue);
    const schemaJson = JSON.stringify(schema);
    const readFields =
      tool.startsWith("github_") && !truncatedOnDisk
        ? [
            "readme",
            "recentCommits",
            "maintenance.recentCommits",
            "releases",
            "content",
            "pullRequests",
          ]
            .filter((path) => resolveJsonPath(storedValue, path) != null)
            .map((jsonPath) => ({ artifactId, jsonPath }))
        : [];
    return {
      offloaded: true,
      artifactId,
      tool,
      bytes,
      lines,
      ...(truncatedOnDisk ? { truncatedOnDisk: true } : {}),
      schema:
        schemaJson.length <= MAX_SCHEMA_CHARS ? schema : truncateText(schemaJson, MAX_SCHEMA_CHARS),
      ...(preview.length ? { preview } : {}),
      ...(tool === "web_fetch" && web?.docsQuery && Array.isArray(web.links)
        ? { links: web.links.slice(0, 8) }
        : {}),
      ...(readContent ? { readContent } : {}),
      ...(readContent && focus ? { focusMatch: match?.match ?? "none" } : {}),
      ...(readContent && web?.truncated === true ? { contentTruncated: true } : {}),
      ...(readFields.length ? { readFields } : {}),
      hint: feed
        ? "这是资讯摘要。速览按日期和链接筛选后直接交付。缺项按 items[下标] 回读，不加 result 前缀。仅关键细节或冲突需另读原页。"
        : readFields.length
          ? "用 readFields 中的参数调用 artifact_read；字段从根开始，不加 result 前缀。rawArtifactId 是另一份原始响应。"
          : readContent
            ? 'preview 是原文摘录，links 仅作导航。优先按 readContent 回读正文，或用 artifact_grep(artifactId, jsonPath="content", pattern=精确标识符) 定位。正文截断且未命中时才查 rawArtifactId 的 rawData。'
            : sourcePath
              ? "预览用于选择来源。先读相关原页；确需更多搜索摘要时，用 artifact_read 按 sourcePath 或数组切片读取所需条目。"
              : "结果已按 JSONL 落盘；预览不足时用 artifact_read(artifactId, jsonPath/startLine/endLine) 分段读取，不知位置才用 artifact_grep(artifactId, pattern)。jsonPath 从工具字段开始。",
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
    const data = meta.filePath.endsWith(".jsonl")
      ? parseJsonlValue(raw, meta.format)
      : (JSON.parse(raw) as unknown);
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
          const hit = matcher.find(lineText);
          if (!hit) continue;
          totalMatches++;
          if (matches.length >= maxMatches || outputChars >= MAX_GREP_OUTPUT_CHARS) {
            truncated = true;
            continue;
          }
          const preview = extractMatchWindow(
            lineText,
            hit.index,
            hit.length,
            MAX_LINE_PREVIEW_CHARS,
          );
          let context: string[] | undefined;
          if (contextLines > 0) {
            const start = Math.max(0, i - contextLines);
            const end = Math.min(unit.lines.length - 1, i + contextLines);
            context = [];
            for (let j = start; j <= end; j++) {
              const marker = j === i ? ">" : " ";
              const linePreview =
                j === i ? preview : truncateText(unit.lines[j]!, MAX_LINE_PREVIEW_CHARS);
              context.push(`${marker}${j + 1}: ${linePreview}`);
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
    partialEndLine?: true;
    content: string;
  } {
    const { meta, data } = this.load(input.artifactId);
    let resolvedPath = input.jsonPath;
    let target = resolvedPath ? resolveJsonPath(data, resolvedPath) : data;
    if (
      target === undefined &&
      resolvedPath &&
      data &&
      typeof data === "object" &&
      !Array.isArray(data) &&
      !Object.hasOwn(data as Record<string, unknown>, "result")
    ) {
      const stripped = resolvedPath
        .trim()
        .replace(/^\$\.?/, "")
        .replace(/^result(?:\.|$)/, "");
      if (stripped !== resolvedPath.trim().replace(/^\$\.?/, "")) {
        const fallback = stripped ? resolveJsonPath(data, stripped) : data;
        if (fallback !== undefined) {
          target = fallback;
          resolvedPath = stripped || undefined;
        }
      }
    }
    if (target === undefined) {
      const available =
        data && typeof data === "object" && !Array.isArray(data)
          ? Object.keys(data as Record<string, unknown>).slice(0, 12)
          : [];
      const hint = available.length ? `（可用顶层路径：${available.join(", ")}）` : "";
      throw new Error(`在 ${input.artifactId} 中未找到路径 "${input.jsonPath}"${hint}`);
    }
    const allLines =
      typeof target === "string" ? target.split(/\r?\n/) : formatValueAsJsonlLines(target);
    const totalLines = allLines.length;
    const startLine = Math.max(1, Math.min(totalLines, input.startLine ?? 1));
    const requestedEnd = input.endLine ?? startLine + 149;
    const maxLineEnd = Math.min(totalLines, startLine + 499);
    let endLine = Math.max(startLine, Math.min(requestedEnd, maxLineEnd));
    const maxChars = Math.max(500, Math.min(24_000, input.maxChars ?? 8_000));

    const slice = allLines.slice(startLine - 1, endLine);
    let content = slice.map((line, idx) => `${startLine + idx}: ${line}`).join("\n");
    let truncated = endLine < totalLines;
    let partialEndLine = false;
    if (content.length > maxChars) {
      partialEndLine = content[maxChars] !== "\n" && content[maxChars - 1] !== "\n";
      const clipped = content.slice(0, maxChars).replace(/\n$/, "");
      endLine = startLine + clipped.split("\n").length - 1;
      content = `${clipped}\n…(已按 maxChars=${maxChars} 截断；可分段续读，过长单行用 artifact_grep 定位)`;
      truncated = true;
    }

    return {
      artifactId: meta.artifactId,
      tool: meta.tool,
      ...(resolvedPath ? { jsonPath: resolvedPath } : {}),
      totalLines,
      startLine,
      endLine,
      truncated,
      ...(partialEndLine ? { partialEndLine: true } : {}),
      content,
    };
  }
}
