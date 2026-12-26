import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { brotliCompressSync, brotliDecompressSync, constants as zlibConstants } from "node:zlib";
import { now } from "@agent-platform/protocol";
import type { StoreDatabase } from "./database.js";
import type { ArchivedMessage } from "./records.js";

export interface ColdArchiveChunkInfo {
  domain: string;
  dayKey: string;
  filePath: string;
  rows: number;
  rawBytes: number;
  compressedBytes: number;
  sha256: string;
  conversations: string[];
  archivedAt: string;
}

export interface ColdArchiveSummary {
  chunks: number;
  totalRows: number;
  rawBytes: number;
  compressedBytes: number;
  oldestDay: string | null;
  newestDay: string | null;
  compressionRatio: number | null;
}

export interface ColdArchivePreview {
  beforeDate: string;
  conversationKey: string | null;
  days: Array<{ dayKey: string; rows: number; rawBytes: number }>;
  totalRows: number;
  totalRawBytes: number;
  estimatedCompressedBytes: number;
}

export interface ColdArchiveResult {
  archivedDays: string[];
  archivedRows: number;
  rawBytes: number;
  compressedBytes: number;
  chunks: ColdArchiveChunkInfo[];
}

export interface ColdMessageStub {
  id: string;
  connectorId: string;
  conversationKey: string;
  sentAt: string;
  self: boolean;
  senderName: string;
  textPreview: string;
  cold: true;
  coldRef: string;
}

const MAX_CACHE_DAYS = 4;
const BROTLI_QUALITY = 5;

export function toLocalDayKey(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  return new Intl.DateTimeFormat("sv-SE", {
    timeZone: "Asia/Shanghai",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(date);
}

function sha256Buffer(buf: Buffer): string {
  return createHash("sha256").update(buf).digest("hex");
}

function isColdStub(parsed: unknown): parsed is ColdMessageStub {
  return Boolean(
    parsed &&
    typeof parsed === "object" &&
    (parsed as Record<string, unknown>).cold === true &&
    typeof (parsed as Record<string, unknown>).coldRef === "string",
  );
}

function parseColdRef(coldRef: string): { dayKey: string; id: string } | null {
  const idx = coldRef.indexOf("#");
  if (idx <= 0) return null;
  return { dayKey: coldRef.slice(0, idx), id: coldRef.slice(idx + 1) };
}

function buildStub(archived: ArchivedMessage, coldRef: string): ColdMessageStub {
  const text = archived.message.segments
    .map((seg) => (seg.type === "text" ? seg.text : ""))
    .join(" ")
    .replace(/\s+/g, " ")
    .trim();
  return {
    id: archived.id,
    connectorId: archived.connectorId,
    conversationKey: archived.conversationKey,
    sentAt: archived.message.sentAt,
    self: archived.self,
    senderName: archived.message.sender.nickname ?? archived.message.sender.userId,
    textPreview: text.slice(0, 60),
    cold: true,
    coldRef,
  };
}

function extractMemoryBadge(sql: StoreDatabase["sql"], messageId: string): string | null {
  const row = sql
    .prepare(
      `SELECT kind, data FROM audit_events
       WHERE kind IN ('memory.organized', 'memory.organize_failed')
         AND json_extract(data, '$.messageId') = ?
       ORDER BY id DESC LIMIT 1`,
    )
    .get(messageId) as { kind: string; data: string } | undefined;
  if (!row) return null;
  try {
    const parsed = JSON.parse(row.data) as Record<string, unknown>;
    return JSON.stringify({
      kind: row.kind,
      ...(typeof parsed.accepted === "number" ? { accepted: parsed.accepted } : {}),
      ...(typeof parsed.durationMs === "number" ? { durationMs: parsed.durationMs } : {}),
      ...(typeof parsed.error === "string" ? { error: parsed.error.slice(0, 200) } : {}),
    });
  } catch {
    return null;
  }
}

/**
 * Lossless per-day Brotli-compressed cold storage for chat messages.
 * Hot SQLite rows retain their primary key and lightweight metadata stub + `cold_ref`
 * so `runs` and `memory_evidence` foreign keys remain 100% intact.
 */
export class ColdChatArchive {
  private readonly coldDir: string | null;
  private readonly dayCache = new Map<string, Map<string, ArchivedMessage>>();

  constructor(
    private readonly db: StoreDatabase,
    private readonly dbPath: string,
  ) {
    this.coldDir = dbPath === ":memory:" ? null : join(dirname(resolve(dbPath)), "cold", "chat");
  }

  get baseDir(): string | null {
    return this.coldDir;
  }

  private dayFilePath(dayKey: string): string {
    if (!this.coldDir) {
      throw new Error("In-memory database does not support cold file archiving");
    }
    const [year, month] = dayKey.split("-");
    if (!year || !month) throw new Error(`Invalid dayKey: ${dayKey}`);
    return join(this.coldDir, year, month, `${dayKey}.jsonl.br`);
  }

  private readChunkInfo(dayKey: string): ColdArchiveChunkInfo | null {
    const row = this.db.sql
      .prepare(
        `SELECT domain, day_key, file_path, rows, raw_bytes, compressed_bytes, sha256, conversations, archived_at
         FROM cold_archive_chunks WHERE domain = 'chat' AND day_key = ?`,
      )
      .get(dayKey) as Record<string, unknown> | undefined;
    if (!row) return null;
    return {
      domain: String(row.domain),
      dayKey: String(row.day_key),
      filePath: String(row.file_path),
      rows: Number(row.rows),
      rawBytes: Number(row.raw_bytes),
      compressedBytes: Number(row.compressed_bytes),
      sha256: String(row.sha256),
      conversations: JSON.parse(String(row.conversations)) as string[],
      archivedAt: String(row.archived_at),
    };
  }

  listChunks(startDate?: string, endDate?: string): ColdArchiveChunkInfo[] {
    const clauses = ["domain = 'chat'"];
    const params: string[] = [];
    if (startDate) {
      clauses.push("day_key >= ?");
      params.push(startDate);
    }
    if (endDate) {
      clauses.push("day_key <= ?");
      params.push(endDate);
    }
    const rows = this.db.sql
      .prepare(
        `SELECT domain, day_key, file_path, rows, raw_bytes, compressed_bytes, sha256, conversations, archived_at
         FROM cold_archive_chunks WHERE ${clauses.join(" AND ")} ORDER BY day_key ASC`,
      )
      .all(...params) as Array<Record<string, unknown>>;
    return rows.map((row) => ({
      domain: String(row.domain),
      dayKey: String(row.day_key),
      filePath: String(row.file_path),
      rows: Number(row.rows),
      rawBytes: Number(row.raw_bytes),
      compressedBytes: Number(row.compressed_bytes),
      sha256: String(row.sha256),
      conversations: JSON.parse(String(row.conversations)) as string[],
      archivedAt: String(row.archived_at),
    }));
  }

  summary(): ColdArchiveSummary {
    const row = this.db.sql
      .prepare(
        `SELECT count(*) AS chunks,
                coalesce(sum(rows), 0) AS totalRows,
                coalesce(sum(raw_bytes), 0) AS rawBytes,
                coalesce(sum(compressed_bytes), 0) AS compressedBytes,
                min(day_key) AS oldestDay,
                max(day_key) AS newestDay
         FROM cold_archive_chunks WHERE domain = 'chat'`,
      )
      .get() as Record<string, unknown> | undefined;
    const rawBytes = Number(row?.rawBytes ?? 0);
    const compressedBytes = Number(row?.compressedBytes ?? 0);
    return {
      chunks: Number(row?.chunks ?? 0),
      totalRows: Number(row?.totalRows ?? 0),
      rawBytes,
      compressedBytes,
      oldestDay: row?.oldestDay ? String(row.oldestDay) : null,
      newestDay: row?.newestDay ? String(row.newestDay) : null,
      compressionRatio:
        rawBytes > 0 && compressedBytes > 0
          ? Number((rawBytes / compressedBytes).toFixed(2))
          : null,
    };
  }

  private loadDayMap(dayKey: string): Map<string, ArchivedMessage> | null {
    const cached = this.dayCache.get(dayKey);
    if (cached) {
      // Refresh LRU ordering.
      this.dayCache.delete(dayKey);
      this.dayCache.set(dayKey, cached);
      return cached;
    }
    const chunk = this.readChunkInfo(dayKey);
    if (!chunk || !existsSync(chunk.filePath)) return null;
    const compressed = readFileSync(chunk.filePath);
    const raw = brotliDecompressSync(compressed).toString("utf8");
    const map = new Map<string, ArchivedMessage>();
    for (const line of raw.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      const parsed = JSON.parse(trimmed) as ArchivedMessage;
      map.set(parsed.id, parsed);
    }
    this.dayCache.set(dayKey, map);
    while (this.dayCache.size > MAX_CACHE_DAYS) {
      const oldestKey = this.dayCache.keys().next().value;
      if (!oldestKey) break;
      this.dayCache.delete(oldestKey);
    }
    return map;
  }

  /**
   * Resolve a raw `messages.data` JSON string (hot full payload OR cold stub).
   * Falls back to the stub's metadata preview if the cold shard is missing on disk.
   */
  hydrateRow(rawData: string, coldRefCol?: string | null): ArchivedMessage {
    const parsed = JSON.parse(rawData) as unknown;
    const effectiveRef =
      typeof coldRefCol === "string" && coldRefCol
        ? coldRefCol
        : isColdStub(parsed)
          ? parsed.coldRef
          : null;
    if (effectiveRef) {
      const ref = parseColdRef(effectiveRef);
      if (ref) {
        const dayMap = this.loadDayMap(ref.dayKey);
        const full = dayMap?.get(ref.id);
        if (full) return full;
      }
    }
    if (isColdStub(parsed)) {
      return {
        id: parsed.id,
        connectorId: parsed.connectorId,
        conversationKey: parsed.conversationKey,
        self: parsed.self,
        message: {
          messageId: parsed.id,
          conversation: {
            platform: "unknown",
            conversationId: parsed.conversationKey,
            kind: "group",
          },
          sender: { platform: "unknown", userId: parsed.senderName, nickname: parsed.senderName },
          segments: [
            {
              type: "text",
              text: parsed.textPreview ? `[冷盘归档缺失] ${parsed.textPreview}` : "[冷盘归档缺失]",
            },
          ],
          sentAt: parsed.sentAt,
        },
      };
    }
    return parsed as ArchivedMessage;
  }

  previewArchive(beforeDate: string, conversationKey?: string): ColdArchivePreview {
    const params: string[] = [beforeDate];
    const convClause = conversationKey ? "AND conversation_key = ?" : "";
    if (conversationKey) params.push(conversationKey);
    const rows = this.db.sql
      .prepare(
        `SELECT coalesce(day_key, substr(json_extract(data, '$.message.sentAt'), 1, 10)) AS dayKey,
                data
         FROM messages
         WHERE cold_ref IS NULL
           AND coalesce(day_key, substr(json_extract(data, '$.message.sentAt'), 1, 10)) < ?
           ${convClause}`,
      )
      .all(...params) as Array<{ dayKey: string | null; data: string }>;

    const byDay = new Map<string, { rows: number; rawBytes: number }>();
    let totalRows = 0;
    let totalRawBytes = 0;
    for (const row of rows) {
      const dk = row.dayKey || "";
      if (!/^\d{4}-\d{2}-\d{2}$/.test(dk)) continue;
      const bytes = Buffer.byteLength(row.data, "utf8");
      const entry = byDay.get(dk) ?? { rows: 0, rawBytes: 0 };
      entry.rows += 1;
      entry.rawBytes += bytes;
      byDay.set(dk, entry);
      totalRows += 1;
      totalRawBytes += bytes;
    }
    const days = [...byDay.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([dayKey, stats]) => ({ dayKey, ...stats }));
    // Conservative estimate based on production 5.4x Brotli-5 compression ratio.
    const estimatedCompressedBytes = totalRawBytes > 0 ? Math.ceil(totalRawBytes / 5) : 0;
    return {
      beforeDate,
      conversationKey: conversationKey ?? null,
      days,
      totalRows,
      totalRawBytes,
      estimatedCompressedBytes,
    };
  }

  archiveBefore(beforeDate: string, conversationKey?: string): ColdArchiveResult {
    if (!this.coldDir) {
      throw new Error("In-memory database does not support cold archiving");
    }
    const params: string[] = [beforeDate];
    const convClause = conversationKey ? "AND conversation_key = ?" : "";
    if (conversationKey) params.push(conversationKey);
    const hotRows = this.db.sql
      .prepare(
        `SELECT id, conversation_key, data,
                coalesce(day_key, substr(json_extract(data, '$.message.sentAt'), 1, 10)) AS dayKey
         FROM messages
         WHERE cold_ref IS NULL
           AND coalesce(day_key, substr(json_extract(data, '$.message.sentAt'), 1, 10)) < ?
           ${convClause}
         ORDER BY rowid ASC`,
      )
      .all(...params) as Array<{
      id: string;
      conversation_key: string;
      data: string;
      dayKey: string | null;
    }>;

    const grouped = new Map<
      string,
      Array<{ id: string; conversationKey: string; raw: string; parsed: ArchivedMessage }>
    >();
    for (const row of hotRows) {
      const parsed = JSON.parse(row.data) as ArchivedMessage;
      const dayKey = toLocalDayKey(parsed.message.sentAt) || row.dayKey || "";
      if (!/^\d{4}-\d{2}-\d{2}$/.test(dayKey) || dayKey >= beforeDate) continue;
      const list = grouped.get(dayKey) ?? [];
      list.push({ id: row.id, conversationKey: row.conversation_key, raw: row.data, parsed });
      grouped.set(dayKey, list);
    }

    const archivedDays: string[] = [];
    const chunks: ColdArchiveChunkInfo[] = [];
    let archivedRows = 0;
    let totalRawBytes = 0;
    let totalCompressedBytes = 0;

    for (const [dayKey, entries] of [...grouped.entries()].sort(([a], [b]) => a.localeCompare(b))) {
      // Merge with existing shard if the same day was partially archived previously (e.g. per-conversation).
      const merged = new Map<string, ArchivedMessage>();
      const existing = this.loadDayMap(dayKey);
      if (existing) {
        for (const [id, msg] of existing) merged.set(id, msg);
      }
      for (const entry of entries) {
        merged.set(entry.id, entry.parsed);
      }
      const sortedValues = [...merged.values()].sort(
        (a, b) => a.message.sentAt.localeCompare(b.message.sentAt) || a.id.localeCompare(b.id),
      );
      const rawBuf = Buffer.from(
        sortedValues.map((m) => JSON.stringify(m)).join("\n") + "\n",
        "utf8",
      );
      const compressed = brotliCompressSync(rawBuf, {
        params: { [zlibConstants.BROTLI_PARAM_QUALITY]: BROTLI_QUALITY },
      });
      const sha256 = sha256Buffer(compressed);
      const target = this.dayFilePath(dayKey);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, compressed);
      writeFileSync(
        `${target}.meta.json`,
        JSON.stringify(
          {
            domain: "chat",
            dayKey,
            rows: sortedValues.length,
            rawBytes: rawBuf.length,
            compressedBytes: compressed.length,
            sha256,
            conversations: [...new Set(sortedValues.map((m) => m.conversationKey))],
            archivedAt: now(),
          },
          null,
          2,
        ),
        "utf8",
      );

      // Verify shard can be decompressed cleanly before stubbing hot SQLite rows.
      const verifyCheck = brotliDecompressSync(readFileSync(target));
      if (verifyCheck.length !== rawBuf.length) {
        throw new Error(`Cold archive verification failed for ${dayKey}`);
      }

      const convs = [...new Set(sortedValues.map((m) => m.conversationKey))];
      const archivedAt = now();
      const chunkInfo: ColdArchiveChunkInfo = {
        domain: "chat",
        dayKey,
        filePath: target,
        rows: sortedValues.length,
        rawBytes: rawBuf.length,
        compressedBytes: compressed.length,
        sha256,
        conversations: convs,
        archivedAt,
      };

      this.db.transaction(() => {
        const updateMsg = this.db.sql.prepare(
          `UPDATE messages SET data = ?, cold_ref = ?, sent_at = ?, day_key = ?, memory_badge = coalesce(memory_badge, ?)
           WHERE id = ?`,
        );
        for (const entry of entries) {
          const coldRef = `${dayKey}#${entry.id}`;
          const stub = buildStub(entry.parsed, coldRef);
          const badge = entry.parsed.self ? null : extractMemoryBadge(this.db.sql, entry.id);
          updateMsg.run(
            JSON.stringify(stub),
            coldRef,
            entry.parsed.message.sentAt,
            dayKey,
            badge,
            entry.id,
          );
        }
        this.db.sql
          .prepare(
            `INSERT INTO cold_archive_chunks (domain, day_key, file_path, rows, raw_bytes, compressed_bytes, sha256, conversations, archived_at)
             VALUES ('chat', ?, ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(domain, day_key) DO UPDATE SET
               file_path = excluded.file_path,
               rows = excluded.rows,
               raw_bytes = excluded.raw_bytes,
               compressed_bytes = excluded.compressed_bytes,
               sha256 = excluded.sha256,
               conversations = excluded.conversations,
               archived_at = excluded.archived_at`,
          )
          .run(
            dayKey,
            target,
            sortedValues.length,
            rawBuf.length,
            compressed.length,
            sha256,
            JSON.stringify(convs),
            archivedAt,
          );
      });

      this.dayCache.delete(dayKey);
      archivedDays.push(dayKey);
      chunks.push(chunkInfo);
      archivedRows += entries.length;
      totalRawBytes += rawBuf.length;
      totalCompressedBytes += compressed.length;
    }

    return {
      archivedDays,
      archivedRows,
      rawBytes: totalRawBytes,
      compressedBytes: totalCompressedBytes,
      chunks,
    };
  }

  rehydrateDay(dayKey: string): { dayKey: string; restoredRows: number } {
    const dayMap = this.loadDayMap(dayKey);
    if (!dayMap) {
      throw new Error(`Cold archive shard not found for day ${dayKey}`);
    }
    let restoredRows = 0;
    this.db.transaction(() => {
      const update = this.db.sql.prepare(
        "UPDATE messages SET data = ?, cold_ref = NULL WHERE id = ? AND cold_ref IS NOT NULL",
      );
      for (const [id, msg] of dayMap) {
        restoredRows += Number(update.run(JSON.stringify(msg), id).changes);
      }
    });
    return { dayKey, restoredRows };
  }

  exportDayRange(
    startDate?: string,
    endDate?: string,
    conversationKey?: string,
  ): {
    days: ColdArchiveChunkInfo[];
    messages: ArchivedMessage[];
    compressedBytes: number;
  } {
    const chunks = this.listChunks(startDate, endDate);
    const messages: ArchivedMessage[] = [];
    let compressedBytes = 0;
    for (const chunk of chunks) {
      if (conversationKey && !chunk.conversations.includes(conversationKey)) continue;
      if (existsSync(chunk.filePath)) {
        compressedBytes += statSync(chunk.filePath).size;
      }
      const dayMap = this.loadDayMap(chunk.dayKey);
      if (!dayMap) continue;
      for (const msg of dayMap.values()) {
        if (conversationKey && msg.conversationKey !== conversationKey) continue;
        messages.push(msg);
      }
    }
    messages.sort(
      (a, b) => a.message.sentAt.localeCompare(b.message.sentAt) || a.id.localeCompare(b.id),
    );
    return { days: chunks, messages, compressedBytes };
  }
}
