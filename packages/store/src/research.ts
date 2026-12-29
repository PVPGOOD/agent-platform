import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { now } from "@agent-platform/protocol";
import type { StoreDatabase } from "./database.js";
import {
  extractMatchWindow,
  parseJsonlValue,
  serializeValueToJsonl,
  type JsonlRecordFormat,
} from "./jsonl.js";

export interface ResearchRecordMeta {
  recordId: string;
  conversationKey: string;
  runId: string;
  tool: string;
  query: string;
  urls: string[];
  title: string;
  summary: string;
  filePath: string;
  bytes: number;
  lines: number;
  createdAt: string;
}

export interface ResearchSearchInput {
  query?: string | undefined;
  url?: string | undefined;
  tool?: string | undefined;
  conversationKey?: string | undefined;
  limit?: number | undefined;
}

export interface ResearchReadInput {
  recordId: string;
  conversationKey?: string | undefined;
  jsonPath?: string | undefined;
  grep?: string | undefined;
  startLine?: number | undefined;
  endLine?: number | undefined;
  maxChars?: number | undefined;
}

export interface ResearchTaintedTurn {
  runId: string;
  conversationKey: string;
  triggerMessageId: string;
  replyExternalIds: string[];
  recordIds: string[];
  compactedSummary: string | null;
  compactedAt: string | null;
  createdAt: string;
}

const MAX_PERSIST_BYTES = 8 * 1024 * 1024;
const MAX_SEARCHABLE_CHARS = 32_000;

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
  if (Array.isArray(value)) return value.map((item) => unwrapNestedJson(item, depth + 1));
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = unwrapNestedJson(v, depth + 1);
    }
    return out;
  }
  return value;
}

function collectMetadata(
  args: unknown,
  payload: unknown,
): { query: string; urls: string[]; title: string; summary: string; searchableText: string } {
  const urls = new Set<string>();
  const titles: string[] = [];
  const textParts: string[] = [];
  let textLen = 0;

  const pushText = (value: string) => {
    const clean = value.replace(/\s+/g, " ").trim();
    if (!clean || textLen >= MAX_SEARCHABLE_CHARS) return;
    const remaining = MAX_SEARCHABLE_CHARS - textLen;
    const slice = clean.slice(0, remaining);
    textParts.push(slice);
    textLen += slice.length + 1;
  };

  const visit = (value: unknown, depth = 0) => {
    if (depth > 6 || value === null || value === undefined) return;
    if (typeof value === "string") {
      for (const match of value.matchAll(/https?:\/\/[^\s"'<>)\]]+/gi)) {
        if (urls.size < 40) urls.add(match[0]);
      }
      pushText(value);
      return;
    }
    if (Array.isArray(value)) {
      for (const item of value.slice(0, 80)) visit(item, depth + 1);
      return;
    }
    if (typeof value === "object") {
      const obj = value as Record<string, unknown>;
      for (const key of ["title", "fullName", "name", "repo", "subject"]) {
        if (typeof obj[key] === "string" && obj[key].trim() && titles.length < 4) {
          titles.push(obj[key].trim().slice(0, 140));
        }
      }
      for (const key of ["url", "htmlUrl", "html_url", "link", "canonicalUrl"]) {
        if (typeof obj[key] === "string" && /^https?:\/\//i.test(obj[key]) && urls.size < 40) {
          urls.add(obj[key]);
        }
      }
      for (const v of Object.values(obj)) visit(v, depth + 1);
    }
  };

  const argObj =
    args && typeof args === "object" && !Array.isArray(args)
      ? (args as Record<string, unknown>)
      : {};
  const queryParts: string[] = [];
  for (const key of ["query", "url", "topic", "title", "owner", "repo", "path", "category"]) {
    const v = argObj[key];
    if (typeof v === "string" && v.trim()) queryParts.push(v.trim());
  }
  const query = queryParts.join(" ").slice(0, 300);

  visit(args);
  visit(payload);

  const searchableText = textParts.join("\n").slice(0, MAX_SEARCHABLE_CHARS);
  const title = titles[0] ?? (query || "research record");
  const summary = searchableText.slice(0, 360);
  return { query, urls: [...urls], title, summary, searchableText };
}

function resolveSimplePath(root: unknown, jsonPath: string): unknown {
  const parts = jsonPath
    .trim()
    .replace(/^\$\.?/, "")
    .split(".")
    .filter(Boolean);
  let current: unknown = root;
  for (const raw of parts) {
    if (current === null || current === undefined) return undefined;
    const match = /^([^[\]]+)?(?:\[(\d+)\])?$/.exec(raw);
    if (!match) return undefined;
    const [, prop, idx] = match;
    if (prop) {
      if (typeof current !== "object" || Array.isArray(current)) return undefined;
      current = (current as Record<string, unknown>)[prop];
    }
    if (idx !== undefined) {
      if (!Array.isArray(current)) return undefined;
      current = current[Number(idx)];
    }
  }
  return current;
}

function compactResearchUrls(urls: readonly string[]): { urls: string[]; urlsTotal?: number } {
  if (urls.length <= 10) return { urls: [...urls] };
  // Prefer human-readable web/tag/commit/doc URLs over repetitive binary release download assets.
  const isNoisyAsset = (u: string) =>
    /\/releases\/download\/|\.(?:tar\.gz|tgz|zip|exe|dmg|AppImage|deb|rpm|sha256|asc)$|\/(?:SHA256SUMS|latest\.json)$/i.test(
      u,
    );
  const primary = urls.filter((u) => !isNoisyAsset(u));
  const secondary = urls.filter(isNoisyAsset);
  const selected = [...primary, ...secondary].slice(0, 12);
  return {
    urls: selected,
    ...(urls.length > selected.length ? { urlsTotal: urls.length } : {}),
  };
}

export class ResearchRepository {
  private readonly dir: string;
  private readonly ephemeral: boolean;

  constructor(
    private readonly db: StoreDatabase,
    databasePath: string,
  ) {
    if (databasePath === ":memory:") {
      this.ephemeral = true;
      this.dir = join(tmpdir(), "agent-platform-research-mem", crypto.randomUUID());
    } else {
      this.ephemeral = false;
      this.dir = join(dirname(databasePath), "research");
    }
  }

  get baseDir(): string {
    return this.dir;
  }

  record(input: {
    conversationKey: string;
    runId: string;
    tool: string;
    args: unknown;
    result: unknown;
  }): ResearchRecordMeta {
    const createdAt = now();
    const day = createdAt.slice(0, 10);
    const recordId = `res_${createdAt.slice(0, 10).replace(/-/g, "")}_${crypto.randomUUID().slice(0, 8)}`;
    const normalized = unwrapNestedJson(input.result);
    const serializedResult = serializeValueToJsonl(normalized);
    const header = {
      recordId,
      conversationKey: input.conversationKey,
      runId: input.runId,
      tool: input.tool,
      args: input.args,
      createdAt,
      _jsonlFormat: serializedResult.format,
    };
    let allLines = [JSON.stringify(header), ...serializedResult.lines];
    let serialized = allLines.join("\n");
    const rawBytes = Buffer.byteLength(serialized, "utf8");
    if (rawBytes > MAX_PERSIST_BYTES) {
      const truncatedPayload = {
        _truncatedOnDisk: true,
        _originalBytes: rawBytes,
        preview: serializedResult.lines.join("\n").slice(0, 512_000),
      };
      const truncatedJsonl = serializeValueToJsonl(truncatedPayload);
      allLines = [
        JSON.stringify({ ...header, _jsonlFormat: truncatedJsonl.format }),
        ...truncatedJsonl.lines,
      ];
      serialized = allLines.join("\n");
    }
    const dayDir = join(this.dir, day);
    mkdirSync(dayDir, { recursive: true });
    const filePath = join(dayDir, `${recordId}.jsonl`);
    writeFileSync(filePath, serialized, "utf8");
    const bytes = Buffer.byteLength(serialized, "utf8");
    const lines = allLines.length;
    const meta = collectMetadata(input.args, normalized);

    this.db.sql
      .prepare(
        `INSERT INTO research_records
         (id, conversation_key, run_id, tool, query, urls, title, summary, searchable_text, file_path, bytes, lines, created_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      )
      .run(
        recordId,
        input.conversationKey,
        input.runId,
        input.tool,
        meta.query,
        JSON.stringify(meta.urls),
        meta.title,
        meta.summary,
        meta.searchableText,
        filePath,
        bytes,
        lines,
        createdAt,
      );

    return {
      recordId,
      conversationKey: input.conversationKey,
      runId: input.runId,
      tool: input.tool,
      query: meta.query,
      urls: meta.urls,
      title: meta.title,
      summary: meta.summary,
      filePath,
      bytes,
      lines,
      createdAt,
    };
  }

  search(input: ResearchSearchInput = {}): ResearchRecordMeta[] {
    const limit = Math.max(1, Math.min(30, input.limit ?? 10));
    const baseClauses: string[] = [];
    const baseParams: (string | number)[] = [];
    if (input.conversationKey) {
      baseClauses.push("conversation_key = ?");
      baseParams.push(input.conversationKey);
    }
    if (input.tool?.trim()) {
      baseClauses.push("tool = ?");
      baseParams.push(input.tool.trim());
    }
    if (input.url?.trim()) {
      baseClauses.push("lower(urls) LIKE ?");
      baseParams.push(`%${input.url.trim().toLowerCase()}%`);
    }
    const terms = input.query?.trim()
      ? input.query.trim().toLowerCase().split(/\s+/).filter(Boolean).slice(0, 6)
      : [];
    const termClause =
      "(instr(lower(title), ?) > 0 OR instr(lower(query), ?) > 0 OR instr(lower(urls), ?) > 0 OR instr(lower(searchable_text), ?) > 0)";
    const runQuery = (mode: "and" | "or") => {
      const clauses = [...baseClauses];
      const params: (string | number)[] = [...baseParams];
      if (terms.length) {
        if (mode === "and") {
          for (const term of terms) {
            clauses.push(termClause);
            params.push(term, term, term, term);
          }
        } else {
          clauses.push(`(${terms.map(() => termClause).join(" OR ")})`);
          for (const term of terms) {
            params.push(term, term, term, term);
          }
        }
      }
      const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
      const rank =
        mode === "or"
          ? terms.map(() => "CASE WHEN " + termClause + " THEN 1 ELSE 0 END").join(" + ") +
            " DESC, "
          : "";
      if (rank) for (const term of terms) params.push(term, term, term, term);
      return this.db.sql
        .prepare(
          `SELECT id, conversation_key, run_id, tool, query, urls, title, summary, file_path, bytes, lines, created_at
           FROM research_records ${where} ORDER BY ${rank}created_at DESC LIMIT ?`,
        )
        .all(...params, limit);
    };
    let rows = runQuery("and");
    if (rows.length === 0 && terms.length > 1) {
      rows = runQuery("or");
    }
    return rows.map((row) => ({
      recordId: String(row.id),
      conversationKey: String(row.conversation_key),
      runId: String(row.run_id),
      tool: String(row.tool),
      query: String(row.query),
      urls: JSON.parse(String(row.urls)) as string[],
      title: String(row.title),
      summary: String(row.summary),
      filePath: String(row.file_path),
      bytes: Number(row.bytes),
      lines: Number(row.lines),
      createdAt: String(row.created_at),
    }));
  }

  get(recordId: string): ResearchRecordMeta | null {
    const row = this.db.sql
      .prepare(
        `SELECT id, conversation_key, run_id, tool, query, urls, title, summary, file_path, bytes, lines, created_at
         FROM research_records WHERE id = ?`,
      )
      .get(recordId);
    if (!row) return null;
    return {
      recordId: String(row.id),
      conversationKey: String(row.conversation_key),
      runId: String(row.run_id),
      tool: String(row.tool),
      query: String(row.query),
      urls: JSON.parse(String(row.urls)) as string[],
      title: String(row.title),
      summary: String(row.summary),
      filePath: String(row.file_path),
      bytes: Number(row.bytes),
      lines: Number(row.lines),
      createdAt: String(row.created_at),
    };
  }

  private parseRecordPayload(filePath: string, raw: string): unknown {
    if (filePath.endsWith(".jsonl")) {
      const rawLines = raw.split(/\r?\n/).filter((line) => line.trim().length > 0);
      const header = rawLines[0]
        ? (JSON.parse(rawLines[0]) as { _jsonlFormat?: JsonlRecordFormat; result?: unknown })
        : null;
      if (header && header._jsonlFormat && rawLines.length > 1) {
        return parseJsonlValue(rawLines.slice(1), header._jsonlFormat);
      }
      if (header && header.result !== undefined) {
        return header.result;
      }
      return parseJsonlValue(rawLines);
    }
    const parsed = JSON.parse(raw) as { result?: unknown };
    return parsed.result !== undefined ? parsed.result : parsed;
  }

  readPayload(recordId: string, conversationKey: string): unknown {
    const meta = this.get(recordId);
    if (!meta || meta.conversationKey !== conversationKey) return undefined;
    try {
      return this.parseRecordPayload(meta.filePath, readFileSync(meta.filePath, "utf8"));
    } catch {
      // A missing or truncated archive still has searchable metadata.
      return undefined;
    }
  }

  read(input: ResearchReadInput) {
    const meta = this.get(input.recordId);
    if (!meta || (input.conversationKey && meta.conversationKey !== input.conversationKey))
      return { error: `找不到本地研究记录：${input.recordId}` };
    if (!existsSync(meta.filePath)) {
      return { error: `研究记录原文文件不存在：${meta.recordId}` };
    }
    const raw = readFileSync(meta.filePath, "utf8");
    let text = raw;
    let sourceIncomplete = false;
    const releaseLines = new Map<number, string>();
    try {
      const rootPayload = this.parseRecordPayload(meta.filePath, raw);
      if (rootPayload && typeof rootPayload === "object") {
        const data = rootPayload as Record<string, unknown>;
        // Legacy GitHub records may contain only the first 900 characters of each release.
        sourceIncomplete =
          data._truncatedOnDisk === true ||
          (meta.tool === "github_list_releases" &&
            (data.hasMore !== false ||
              !Array.isArray(data.releases) ||
              data.releases.some(
                (item) => typeof item?.body === "string" && item.body.endsWith("...(truncated)"),
              )));
      }
      if (input.jsonPath?.trim()) {
        const target = resolveSimplePath(rootPayload, input.jsonPath.trim());
        if (target === undefined) {
          return {
            error: `jsonPath "${input.jsonPath}" 在记录 ${meta.recordId} 中不存在`,
            recordId: meta.recordId,
          };
        }
        text = typeof target === "string" ? target : serializeValueToJsonl(target).lines.join("\n");
      } else if (
        meta.tool === "github_list_releases" &&
        rootPayload &&
        typeof rootPayload === "object" &&
        "releases" in rootPayload &&
        Array.isArray(rootPayload.releases)
      ) {
        // Use the same line coordinates for grep and range reads, even for multi-line release bodies.
        const { releases, ...metadata } = rootPayload;
        const lines = [JSON.stringify(metadata)];
        for (const item of releases) {
          if (!item || typeof item !== "object") continue;
          const { body, ...header } = item;
          for (const line of [JSON.stringify(header), ...String(body ?? "").split(/\r?\n/)]) {
            if (typeof item.tagName === "string")
              releaseLines.set(lines.length, item.tagName.slice(0, 100));
            lines.push(line);
          }
        }
        text = lines.join("\n");
      } else if (rootPayload && typeof rootPayload === "object" && !Array.isArray(rootPayload)) {
        const obj = rootPayload as Record<string, unknown>;
        const docField =
          typeof obj.content === "string" && obj.content.includes("\n")
            ? "content"
            : typeof obj.text === "string" && obj.text.includes("\n")
              ? "text"
              : null;
        if (docField) {
          // Expand multi-line document fields (`content` / `text`) into real lines so
          // `startLine`..`endLine` pagination and `grep` work naturally without JSON escape bloat.
          const { [docField]: body, ...metadata } = obj;
          const metaLines = Object.keys(metadata).length
            ? serializeValueToJsonl(metadata).lines
            : [];
          text = [...metaLines, ...String(body).split(/\r?\n/)].join("\n");
        } else {
          text = serializeValueToJsonl(rootPayload).lines.join("\n");
        }
      } else {
        text =
          typeof rootPayload === "string"
            ? rootPayload
            : serializeValueToJsonl(rootPayload).lines.join("\n");
      }
    } catch {
      if (input.jsonPath?.trim()) {
        return { error: `记录 ${meta.recordId} 不是可解析的 JSON/JSONL`, recordId: meta.recordId };
      }
    }
    const coverage = sourceIncomplete
      ? {
          sourceIncomplete: true,
          warning: "原始资料可能截断或仍有未读页。零命中不代表原文不存在，需读取完整来源再判断。",
        }
      : {};
    const maxChars = Math.max(500, Math.min(20_000, input.maxChars ?? 10_000));
    if (input.grep?.trim()) {
      const needle = input.grep.trim().toLowerCase();
      // Unescape literal \n inside JSON string fields so grep matches readable lines cleanly.
      const searchableLines = (releaseLines.size ? text : text.replace(/\\n/g, "\n")).split("\n");
      const matches: Array<{ line: number; text: string; context: string[] }> = [];
      let totalMatches = 0;
      let usedChars = 0;
      let truncated = false;
      for (let i = 0; i < searchableLines.length; i++) {
        const line = searchableLines[i]!;
        const hitIdx = line.toLowerCase().indexOf(needle);
        if (hitIdx < 0) continue;
        totalMatches++;
        if (matches.length >= 20 || usedChars >= maxChars) {
          truncated = true;
          continue;
        }
        const preview = extractMatchWindow(line, hitIdx, needle.length, 480);
        const from = Math.max(0, i - 2);
        const to = Math.min(searchableLines.length - 1, i + 2);
        const context: string[] = [];
        for (let j = from; j <= to; j++) {
          const marker = j === i ? ">" : " ";
          const ctxText = j === i ? preview : searchableLines[j]!.slice(0, 480);
          context.push(`${marker}${j + 1}: ${ctxText}`);
        }
        const entry = {
          line: i + 1,
          ...(releaseLines.has(i) ? { release: releaseLines.get(i) } : {}),
          text: preview,
          context,
        };
        usedChars += JSON.stringify(entry).length;
        matches.push(entry);
      }
      return {
        recordId: meta.recordId,
        tool: meta.tool,
        ...coverage,
        ...(meta.tool === "github_list_releases"
          ? {
              scope: input.jsonPath?.trim() || "本记录已保存的发布页",
              matchMode: "仅字面匹配该关键词，不代表所有同义说法",
            }
          : {}),
        grep: input.grep.trim(),
        totalLines: searchableLines.length,
        totalMatches,
        truncated,
        matches,
      };
    }
    const lines = text.split("\n");
    const totalLines = lines.length;
    const startLine = Math.max(1, Math.min(input.startLine ?? 1, totalLines));
    const maxSpan = 200;
    const endLine = Math.max(
      startLine,
      Math.min(input.endLine ?? startLine + 119, startLine + maxSpan - 1, totalLines),
    );
    const sliced = lines.slice(startLine - 1, endLine).join("\n");
    const truncatedByChars = sliced.length > maxChars;
    const content = truncatedByChars ? `${sliced.slice(0, maxChars)}\n...(truncated)` : sliced;
    const compactUrls = compactResearchUrls(meta.urls);
    return {
      recordId: meta.recordId,
      tool: meta.tool,
      ...(meta.title ? { title: meta.title } : {}),
      ...(meta.query && meta.query !== meta.title ? { query: meta.query } : {}),
      ...(compactUrls.urls.length ? compactUrls : {}),
      totalLines,
      startLine,
      endLine,
      ...coverage,
      truncated: truncatedByChars || endLine < totalLines,
      content,
    };
  }

  recordIdsForRun(runId: string): string[] {
    return this.db.sql
      .prepare("SELECT id FROM research_records WHERE run_id = ? ORDER BY created_at ASC")
      .all(runId)
      .map((row) => String(row.id));
  }

  markTaintedTurn(input: {
    runId: string;
    conversationKey: string;
    triggerMessageId: string;
    replyExternalIds: string[];
    recordIds: string[];
  }): void {
    const createdAt = now();
    this.db.sql
      .prepare(
        `INSERT INTO research_tainted_turns
         (run_id, conversation_key, trigger_message_id, reply_external_ids, record_ids, compacted_summary, compacted_at, created_at)
         VALUES (?,?,?,?,?,NULL,NULL,?)
         ON CONFLICT(run_id) DO UPDATE SET
           reply_external_ids = excluded.reply_external_ids,
           record_ids = excluded.record_ids`,
      )
      .run(
        input.runId,
        input.conversationKey,
        input.triggerMessageId,
        JSON.stringify([...new Set(input.replyExternalIds.filter(Boolean))]),
        JSON.stringify([...new Set(input.recordIds.filter(Boolean))]),
        createdAt,
      );
  }

  listTaintedTurns(conversationKey: string, onlyUncompacted = false): ResearchTaintedTurn[] {
    const filter = onlyUncompacted ? "AND compacted_at IS NULL" : "";
    return this.db.sql
      .prepare(
        `SELECT run_id, conversation_key, trigger_message_id, reply_external_ids, record_ids, compacted_summary, compacted_at, created_at
         FROM research_tainted_turns
         WHERE conversation_key = ? ${filter}
         ORDER BY created_at ASC`,
      )
      .all(conversationKey)
      .map((row) => ({
        runId: String(row.run_id),
        conversationKey: String(row.conversation_key),
        triggerMessageId: String(row.trigger_message_id),
        replyExternalIds: JSON.parse(String(row.reply_external_ids)) as string[],
        recordIds: JSON.parse(String(row.record_ids)) as string[],
        compactedSummary: row.compacted_summary ? String(row.compacted_summary) : null,
        compactedAt: row.compacted_at ? String(row.compacted_at) : null,
        createdAt: String(row.created_at),
      }));
  }

  compactTaintedTurn(runId: string, summary: string): boolean {
    const result = this.db.sql
      .prepare(
        "UPDATE research_tainted_turns SET compacted_summary = ?, compacted_at = ? WHERE run_id = ? AND compacted_at IS NULL",
      )
      .run(summary.trim().slice(0, 600), now(), runId);
    return result.changes > 0;
  }

  compactedReplyMap(
    conversationKey: string,
  ): Map<
    string,
    { runId: string; summary: string; recordIds: string[]; primaryExternalId: string }
  > {
    const map = new Map<
      string,
      { runId: string; summary: string; recordIds: string[]; primaryExternalId: string }
    >();
    const rows = this.db.sql
      .prepare(
        `SELECT run_id, reply_external_ids, record_ids, compacted_summary
         FROM research_tainted_turns
         WHERE conversation_key = ? AND compacted_at IS NOT NULL AND compacted_summary IS NOT NULL`,
      )
      .all(conversationKey);
    for (const row of rows) {
      const replyExternalIds = JSON.parse(String(row.reply_external_ids)) as string[];
      if (!replyExternalIds.length) continue;
      const entry = {
        runId: String(row.run_id),
        summary: String(row.compacted_summary),
        recordIds: JSON.parse(String(row.record_ids)) as string[],
        primaryExternalId: replyExternalIds[0]!,
      };
      for (const extId of replyExternalIds) map.set(extId, entry);
    }
    return map;
  }

  close(): void {
    if (this.ephemeral) {
      try {
        rmSync(this.dir, { recursive: true, force: true });
      } catch {
        // Ignore temp cleanup failures.
      }
    }
  }
}
