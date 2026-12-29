import { mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildOffloadEnvelope } from "./artifact-preview.js";
import {
  buildMatcher,
  extractSearchableUnits,
  resolveJsonPath,
  unwrapNestedJson,
} from "./artifact-search.js";
import { hasLargeCollectionOrText, truncateText } from "./json-summary.js";
import {
  extractMatchWindow,
  formatValueAsJsonlLines,
  parseJsonlValue,
  serializeValueToJsonl,
  type JsonlArtifactFormat,
} from "./jsonl.js";
import type { WebEvidenceExcerpt } from "./web-evidence.js";

export { resolveJsonPath } from "./artifact-search.js";
export { summarizeJsonSchema } from "./json-summary.js";

export const DEFAULT_OFFLOAD_THRESHOLD_CHARS = 8_000;
export const MCP_OFFLOAD_THRESHOLD_CHARS = 6_000;
export const EXTERNAL_MCP_OFFLOAD_THRESHOLD_CHARS = 4_000;
export const MCP_ALWAYS_OFFLOAD_MIN_CHARS = 4_000;
const MAX_OFFLOAD_BYTES = 4 * 1024 * 1024;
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

    return buildOffloadEnvelope({
      artifactId,
      tool,
      bytes,
      lines,
      truncatedOnDisk,
      storedValue,
      focus: options?.webFocus,
    });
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
      const hints: string[] = [];
      const trimmedPath = input.jsonPath?.trim() ?? "";
      const parentPath = trimmedPath.replace(/\.[^.[\]]+$/, "");
      if (parentPath && parentPath !== trimmedPath) {
        const parentVal = resolveJsonPath(data, parentPath);
        if (parentVal && typeof parentVal === "object" && !Array.isArray(parentVal)) {
          const parentKeys = Object.keys(parentVal as Record<string, unknown>).slice(0, 12);
          if (parentKeys.length) hints.push(`"${parentPath}" 可用字段：${parentKeys.join(", ")}`);
        }
      }
      const available =
        data && typeof data === "object" && !Array.isArray(data)
          ? Object.keys(data as Record<string, unknown>).slice(0, 12)
          : [];
      if (available.length) hints.push(`可用顶层路径：${available.join(", ")}`);
      const hint = hints.length ? `（${hints.join("；")}）` : "";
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
