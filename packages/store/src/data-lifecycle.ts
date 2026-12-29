import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, rmSync, statSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { now } from "@agent-platform/protocol";
import type { ColdArchiveSummary, ColdChatArchive } from "./cold-chat.js";
import type { StoreDatabase } from "./database.js";
import { prunePreMigrateBackups } from "./migrate/runner.js";
import type { DataCleanupReport } from "./migrate/types.js";
import {
  DATA_DOMAIN_SPECS,
  DOMAIN_VERSIONS_KEY,
  SAFE_BACKUP_ID,
  SPEC_BY_DOMAIN,
  backupStamp,
  dirStats,
  escapeSqlString,
  parseBackupLabel,
  sha256Json,
  uniqueDomains,
  type DataBackupInfo,
  type DataDomain,
  type DataDomainStatus,
  type DataFilesBreakdown,
  type DataImportResult,
  type DataMigrationStatusItem,
  type DataRecommendation,
  type DataResetPreview,
  type DataResetResult,
  type DataStatus,
  type DomainSpec,
  type RawDomainExport,
} from "./data-lifecycle-types.js";
import { applyImportTransaction } from "./data-lifecycle-transfer.js";

export {
  DATA_DOMAIN_SPECS,
  sha256Json,
  type DataBackupInfo,
  type DataDomain,
  type DataDomainStatus,
  type DataFilesBreakdown,
  type DataImportResult,
  type DataMigrationStatusItem,
  type DataRecommendation,
  type DataResetPreview,
  type DataResetResult,
  type DataStatus,
  type DomainSpec,
  type RawDomainExport,
};

export class DataLifecycleRepository {
  private readonly backupDir: string | null;
  private readonly researchDir: string | null;
  private readonly workspaceDir: string | null;
  private readonly coldDir: string | null;
  private readonly walPath: string | null;
  private statusCache: { expiresAt: number; value: DataStatus } | null = null;

  constructor(
    private readonly db: StoreDatabase,
    private readonly dbPath: string,
    private readonly coldChat?: ColdChatArchive,
  ) {
    if (dbPath === ":memory:") {
      this.backupDir = null;
      this.researchDir = null;
      this.workspaceDir = null;
      this.coldDir = null;
      this.walPath = null;
    } else {
      const base = dirname(resolve(dbPath));
      this.backupDir = join(base, "backups");
      this.researchDir = join(base, "research");
      this.workspaceDir = join(base, "workspace");
      this.coldDir = join(base, "cold");
      this.walPath = `${dbPath}-wal`;
    }
    if (!this.db.readOnly) this.ensureDomainVersions();
  }

  invalidateStatusCache(): void {
    this.statusCache = null;
  }

  private tableExists(table: string): boolean {
    return Boolean(
      this.db.sql.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table),
    );
  }

  private tableStats(table: string): { count: number; bytes: number } {
    if (!this.tableExists(table)) return { count: 0, bytes: 0 };
    const cols = (
      this.db.sql.prepare(`PRAGMA table_info("${table}")`).all() as Array<{ name: string }>
    ).map((c) => `coalesce(octet_length(CAST("${c.name}" AS TEXT)), 0)`);
    const sumExpr = cols.length ? cols.join(" + ") : "0";
    if (table === "settings") {
      const row = this.db.sql
        .prepare(
          `SELECT count(*) AS count, coalesce(sum(${sumExpr}), 0) AS bytes FROM settings WHERE key <> ?`,
        )
        .get(DOMAIN_VERSIONS_KEY) as { count?: number; bytes?: number } | undefined;
      return { count: Number(row?.count ?? 0), bytes: Number(row?.bytes ?? 0) };
    }
    const row = this.db.sql
      .prepare(`SELECT count(*) AS count, coalesce(sum(${sumExpr}), 0) AS bytes FROM "${table}"`)
      .get() as { count?: number; bytes?: number } | undefined;
    return { count: Number(row?.count ?? 0), bytes: Number(row?.bytes ?? 0) };
  }

  private ensureDomainVersions(): void {
    const versions: Record<string, number> = {};
    for (const spec of DATA_DOMAIN_SPECS) versions[spec.domain] = spec.version;
    const row = this.db.sql
      .prepare("SELECT data FROM settings WHERE key=?")
      .get(DOMAIN_VERSIONS_KEY) as { data?: string } | undefined;
    if (!row) {
      this.db.sql
        .prepare("INSERT OR IGNORE INTO settings(key, data) VALUES (?, ?)")
        .run(DOMAIN_VERSIONS_KEY, JSON.stringify(versions));
    }
  }

  domainVersions(): Record<string, number> {
    const defaults: Record<string, number> = {};
    for (const spec of DATA_DOMAIN_SPECS) defaults[spec.domain] = spec.version;
    const row = this.db.sql
      .prepare("SELECT data FROM settings WHERE key=?")
      .get(DOMAIN_VERSIONS_KEY) as { data?: string } | undefined;
    if (!row?.data) return defaults;
    try {
      const parsed = JSON.parse(row.data) as Record<string, unknown>;
      for (const spec of DATA_DOMAIN_SPECS) {
        if (typeof parsed[spec.domain] === "number") {
          defaults[spec.domain] = parsed[spec.domain] as number;
        }
      }
    } catch {
      // ignore corrupted version metadata and keep defaults
    }
    return defaults;
  }

  schemaVersion(): number {
    if (!this.tableExists("schema_migrations")) return 0;
    const row = this.db.sql
      .prepare("SELECT max(version) AS version FROM schema_migrations")
      .get() as { version?: number } | undefined;
    return Number(row?.version ?? 0);
  }

  /**
   * Unified maintenance cleanup for migration metadata and snapshots plus integrity checks.
   */
  cleanupMigrationsAndHealth(options?: {
    keepPreMigrateBackups?: number;
    registeredJobIds?: readonly string[];
  }): DataCleanupReport {
    const prunedJobs: string[] = [];
    if (this.tableExists("data_migrations")) {
      const keep = new Set(options?.registeredJobIds ?? []);
      const rows = this.db.sql
        .prepare("SELECT id FROM data_migrations WHERE status = 'done' ORDER BY id ASC")
        .all() as Array<{ id: string }>;
      const toDelete = rows.map((row) => String(row.id)).filter((id) => !keep.has(id));
      if (toDelete.length > 0) {
        const del = this.db.sql.prepare("DELETE FROM data_migrations WHERE id = ?");
        this.db.transaction(() => {
          for (const id of toDelete) del.run(id);
        });
        prunedJobs.push(...toDelete);
      }
    }
    const prunedBackups = this.backupDir
      ? prunePreMigrateBackups(this.backupDir, options?.keepPreMigrateBackups ?? 3)
      : [];
    const fkViolations = this.db.sql.prepare("PRAGMA foreign_key_check").all();
    const quick = this.db.sql.prepare("PRAGMA quick_check").get() as
      { quick_check?: string } | undefined;
    return {
      prunedJobs,
      prunedBackups,
      foreignKeyViolations: fkViolations.length,
      integrityOk: quick?.quick_check === "ok",
    };
  }

  private countTable(table: string): number {
    if (table === "settings") {
      const row = this.db.sql
        .prepare("SELECT count(*) AS count FROM settings WHERE key <> ?")
        .get(DOMAIN_VERSIONS_KEY) as { count?: number } | undefined;
      return Number(row?.count ?? 0);
    }
    const row = this.db.sql.prepare(`SELECT count(*) AS count FROM ${table}`).get() as
      { count?: number } | undefined;
    return Number(row?.count ?? 0);
  }

  private buildRecommendations(
    domains: readonly DataDomainStatus[],
    freelistBytes: number,
  ): DataRecommendation[] {
    const recs: DataRecommendation[] = [];
    const byDomain = new Map(domains.map((d) => [d.domain, d]));
    const chat = byDomain.get("chat");
    const audit = byDomain.get("audit");

    const execBytes = chat?.tableBytes.execution_nodes ?? 0;
    if (execBytes >= 1024 * 1024) {
      const est = Math.floor(execBytes * 0.85);
      recs.push({
        id: "compact-executions",
        title: "瘦身历史执行记录（execution_nodes）",
        severity: execBytes >= 50 * 1024 * 1024 ? "high" : "warning",
        domain: "chat",
        estimatedReclaimBytes: est,
        reason: `execution_nodes 当前占用 ${(execBytes / 1048576).toFixed(1)} MiB；剥离冗余 llm.request 与大 tool 输出可释放约 ${(est / 1048576).toFixed(1)} MiB，不影响聊天记录和记忆。`,
        action: "compact_executions",
      });
    }

    const reqRows = audit?.tables.audit_api_requests ?? 0;
    const reqBytes = audit?.tableBytes.audit_api_requests ?? 0;
    const evtBytes = audit?.tableBytes.audit_events ?? 0;
    if (reqRows >= 5000 || reqBytes + evtBytes >= 2 * 1024 * 1024) {
      recs.push({
        id: "prune-audit",
        title: "清理历史审计与轮询接口日志",
        severity: reqRows >= 20000 ? "high" : "warning",
        domain: "audit",
        estimatedReclaimBytes: Math.floor((reqBytes + evtBytes) * 0.8),
        reason: `audit_api_requests 含 ${reqRows.toLocaleString("zh-CN")} 条记录，audit_events 占 ${(evtBytes / 1048576).toFixed(1)} MiB；建议保留近期必要日志并清理旧噪音事件。`,
        action: "prune_audit",
      });
    }

    const msgRows = chat?.tables.messages ?? 0;
    const msgBytes = chat?.tableBytes.messages ?? 0;
    if (msgRows >= 200 && msgBytes >= 512 * 1024) {
      recs.push({
        id: "archive-chat",
        title: "将较早聊天记录无损压缩至冷盘",
        severity: "info",
        domain: "chat",
        estimatedReclaimBytes: Math.floor(msgBytes * 0.7),
        reason: `messages 当前有 ${msgRows.toLocaleString("zh-CN")} 条热消息（${(msgBytes / 1048576).toFixed(1)} MiB）；转存按天 .jsonl.br 冷盘可无损保留全文并保持外键不断。`,
        action: "archive_chat",
      });
    }

    const eventsBytes = chat?.tableBytes.events ?? 0;
    if (eventsBytes >= 1024 * 1024) {
      recs.push({
        id: "clean-inbound-events",
        title: "清理冗余入站原始帧（events）",
        severity: "info",
        domain: "chat",
        estimatedReclaimBytes: eventsBytes,
        reason: `events 占 ${(eventsBytes / 1048576).toFixed(1)} MiB，与 messages 几乎重复；保留近 7 天即可，不影响 connectors.ack 水位。`,
        action: "clean_inbound_events",
      });
    }

    if (freelistBytes >= 4 * 1024 * 1024) {
      recs.push({
        id: "vacuum-db",
        title: "执行 VACUUM 回收数据库空闲页",
        severity: "warning",
        domain: "chat",
        estimatedReclaimBytes: freelistBytes,
        reason: `数据库存在 ${(freelistBytes / 1048576).toFixed(1)} MiB 可回收空闲页，执行 VACUUM 可立即缩小磁盘文件体积。`,
        action: "vacuum",
      });
    }
    return recs;
  }

  private listDataMigrations(): DataMigrationStatusItem[] {
    if (!this.tableExists("data_migrations")) return [];
    const rows = this.db.sql
      .prepare(
        `SELECT id, status, processed_rows, total_rows, last_error FROM data_migrations ORDER BY id ASC`,
      )
      .all() as Array<Record<string, unknown>>;
    return rows.map((row) => ({
      id: String(row.id),
      status: String(row.status) as DataMigrationStatusItem["status"],
      processedRows: Number(row.processed_rows ?? 0),
      totalRows: Number(row.total_rows ?? 0),
      lastError:
        row.last_error === null || row.last_error === undefined ? null : String(row.last_error),
    }));
  }

  status(options?: { bypassCache?: boolean }): DataStatus {
    const nowMs = Date.now();
    if (!options?.bypassCache && this.statusCache && this.statusCache.expiresAt > nowMs) {
      return this.statusCache.value;
    }
    const versions = this.domainVersions();
    const research = this.researchDir ? dirStats(this.researchDir) : { files: 0, bytes: 0 };
    const workspace = this.workspaceDir ? dirStats(this.workspaceDir) : { files: 0, bytes: 0 };
    const cold = this.coldDir ? dirStats(this.coldDir) : { files: 0, bytes: 0 };
    const backups = this.backupDir ? dirStats(this.backupDir) : { files: 0, bytes: 0 };
    let totalPayloadBytes = 0;

    const domains: DataDomainStatus[] = DATA_DOMAIN_SPECS.map((spec) => {
      const tables: Record<string, number> = {};
      const tableBytes: Record<string, number> = {};
      let records = 0;
      let bytes = 0;
      for (const table of spec.tables) {
        const stats = this.tableStats(table);
        tables[table] = stats.count;
        tableBytes[table] = stats.bytes;
        records += stats.count;
        bytes += stats.bytes;
      }
      totalPayloadBytes += bytes;
      const status: DataDomainStatus = {
        domain: spec.domain,
        label: spec.label,
        protected: spec.protected,
        version: versions[spec.domain] ?? spec.version,
        records,
        bytes,
        tables,
        tableBytes,
      };
      if (spec.domain === "knowledge") {
        status.files = research.files;
        status.fileBytes = research.bytes;
      }
      return status;
    });
    const databaseBytes =
      this.dbPath !== ":memory:" && existsSync(this.dbPath) ? statSync(this.dbPath).size : 0;
    const walBytes = this.walPath && existsSync(this.walPath) ? statSync(this.walPath).size : 0;
    const pageSize = Number(
      (this.db.sql.prepare("PRAGMA page_size").get() as { page_size?: number } | undefined)
        ?.page_size ?? 4096,
    );
    const freelistCount = Number(
      (
        this.db.sql.prepare("PRAGMA freelist_count").get() as
          { freelist_count?: number } | undefined
      )?.freelist_count ?? 0,
    );
    const freelistBytes = pageSize * freelistCount;
    const coldArchive: ColdArchiveSummary = this.coldChat
      ? this.coldChat.summary()
      : {
          chunks: 0,
          totalRows: 0,
          rawBytes: 0,
          compressedBytes: 0,
          oldestDay: null,
          newestDay: null,
          compressionRatio: null,
        };
    const result: DataStatus = {
      schemaVersion: this.schemaVersion(),
      databaseBytes,
      walBytes,
      freelistBytes,
      totalPayloadBytes,
      filesBreakdown: {
        researchBytes: research.bytes,
        researchFiles: research.files,
        workspaceBytes: workspace.bytes,
        coldBytes: cold.bytes,
        backupsBytes: backups.bytes,
      },
      coldArchive,
      recommendations: this.buildRecommendations(domains, freelistBytes),
      dataMigrations: this.listDataMigrations(),
      domains,
      backups: this.listBackups(),
    };
    this.statusCache = { expiresAt: nowMs + 15_000, value: result };
    return result;
  }

  settingsBreakdown(): Array<{ key: string; bytes: number; category: "core" | "cache" | "state" }> {
    const rows = this.db.sql
      .prepare("SELECT key, octet_length(data) AS bytes FROM settings ORDER BY bytes DESC")
      .all() as Array<{ key: string; bytes: number }>;
    return rows.map((row) => {
      const key = String(row.key);
      const category =
        key === "pricing.models_dev_cache_v1" || key === "system.broadcast.history"
          ? "cache"
          : key.startsWith("memory.compactedThrough:") ||
              key.startsWith("prompt.contractVersion:") ||
              key.startsWith("update-notice:") ||
              key === "domain_versions"
            ? "state"
            : "core";
      return { key, bytes: Number(row.bytes), category };
    });
  }

  chatDaysBreakdown(limit = 30): Array<{
    dayKey: string;
    hotRows: number;
    hotBytes: number;
    coldRows: number;
    coldCompressedBytes: number;
  }> {
    const cap = Math.max(1, Math.min(180, limit));
    const map = new Map<
      string,
      {
        dayKey: string;
        hotRows: number;
        hotBytes: number;
        coldRows: number;
        coldCompressedBytes: number;
      }
    >();
    const hotRows = this.db.sql
      .prepare(
        `SELECT coalesce(day_key, substr(json_extract(data, '$.message.sentAt'), 1, 10)) AS dayKey,
                count(*) AS cnt,
                coalesce(sum(octet_length(data)), 0) AS bytes
         FROM messages
         WHERE cold_ref IS NULL
         GROUP BY dayKey
         ORDER BY dayKey DESC
         LIMIT ?`,
      )
      .all(cap) as Array<{ dayKey: string | null; cnt: number; bytes: number }>;
    for (const row of hotRows) {
      const dk = row.dayKey || "unknown";
      map.set(dk, {
        dayKey: dk,
        hotRows: Number(row.cnt),
        hotBytes: Number(row.bytes),
        coldRows: 0,
        coldCompressedBytes: 0,
      });
    }
    if (this.coldChat) {
      for (const chunk of this.coldChat.listChunks()) {
        const entry = map.get(chunk.dayKey) ?? {
          dayKey: chunk.dayKey,
          hotRows: 0,
          hotBytes: 0,
          coldRows: 0,
          coldCompressedBytes: 0,
        };
        entry.coldRows = chunk.rows;
        entry.coldCompressedBytes = chunk.compressedBytes;
        map.set(chunk.dayKey, entry);
      }
    }
    return [...map.values()].sort((a, b) => b.dayKey.localeCompare(a.dayKey)).slice(0, cap);
  }

  cleanInboundEvents(
    olderThanDays: number,
    dryRun = false,
  ): {
    matched: number;
    deleted: number;
    estimatedBytes: number;
  } {
    const cutoff = new Date(Date.now() - Math.max(0, olderThanDays) * 24 * 3600_000).toISOString();
    const stats = this.db.sql
      .prepare(
        `SELECT count(*) AS cnt, coalesce(sum(octet_length(data)), 0) AS bytes
         FROM events
         WHERE coalesce(json_extract(data, '$.payload.message.sentAt'), '') < ?`,
      )
      .get(cutoff) as { cnt: number; bytes: number };
    const matched = Number(stats.cnt ?? 0);
    const estimatedBytes = Number(stats.bytes ?? 0);
    if (dryRun) return { matched, deleted: 0, estimatedBytes };
    const deleted = Number(
      this.db.sql
        .prepare(
          "DELETE FROM events WHERE coalesce(json_extract(data, '$.payload.message.sentAt'), '') < ?",
        )
        .run(cutoff).changes,
    );
    this.invalidateStatusCache();
    return { matched, deleted, estimatedBytes };
  }

  vacuum(): { beforeBytes: number; afterBytes: number; reclaimedBytes: number } {
    if (this.dbPath === ":memory:") {
      return { beforeBytes: 0, afterBytes: 0, reclaimedBytes: 0 };
    }
    const beforeBytes = existsSync(this.dbPath) ? statSync(this.dbPath).size : 0;
    this.db.sql.exec("VACUUM");
    this.db.sql.exec("PRAGMA wal_checkpoint(TRUNCATE);");
    const afterBytes = existsSync(this.dbPath) ? statSync(this.dbPath).size : 0;
    this.invalidateStatusCache();
    return { beforeBytes, afterBytes, reclaimedBytes: Math.max(0, beforeBytes - afterBytes) };
  }

  clearTable(
    table: string,
    options?: { dryRun?: boolean; createBackup?: boolean },
  ): {
    table: string;
    dryRun: boolean;
    affectedRecords: number;
    estimatedBytes: number;
    warnings: string[];
    backup: DataBackupInfo | null;
  } {
    const CLEARABLE_TABLES = new Set([
      "execution_nodes",
      "events",
      "audit_events",
      "audit_api_requests",
      "security_events",
      "llm_usage_events",
      "knowledge_articles",
      "knowledge_feed_status",
      "knowledge_answers",
      "research_records",
      "research_tainted_turns",
      "subagent_sessions",
      "subagent_tasks",
      "deliveries",
      "memory_evidence",
      "session_digests",
    ]);
    if (!CLEARABLE_TABLES.has(table)) {
      throw new Error(`Table is protected or cannot be cleared individually: ${table}`);
    }
    const stats = this.tableStats(table);
    const warnings: string[] = [];
    if (table === "execution_nodes") {
      warnings.push("清空前会自动回填 llm_usage_events 统计列，不影响 Token 与速率统计。");
    } else if (table === "memory_evidence") {
      warnings.push("将解除记忆与原话消息的证据关联，记忆本体与版本历史仍会保留。");
    } else if (table === "events") {
      warnings.push("仅删除入站原始帧记录，connectors.ack 水位不受影响。");
    } else if (table === "audit_events") {
      warnings.push("历史消息的「记忆抓取状态」徽标若未归档冷盘可能会变成未记录。");
    } else if (table === "research_records") {
      warnings.push(
        "仅清空 SQLite 研究索引表，如需删除 .data/research/ 本地文件请使用「数据与备份 → 按需清理」。",
      );
    }
    const dryRun = options?.dryRun !== false;
    if (dryRun) {
      return {
        table,
        dryRun: true,
        affectedRecords: stats.count,
        estimatedBytes: stats.bytes,
        warnings,
        backup: null,
      };
    }
    const shouldBackup = options?.createBackup === true && this.backupDir !== null;
    const backup = shouldBackup ? this.createBackup(`pre-clear-${table}`) : null;
    let deleted = 0;
    this.db.transaction(() => {
      if (table === "execution_nodes" && this.tableExists("llm_usage_events")) {
        this.db.sql.exec(`
          UPDATE llm_usage_events
          SET agent_execution_id = coalesce(agent_execution_id, (SELECT json_extract(n.data, '$.parentId') FROM execution_nodes n WHERE n.id = llm_usage_events.execution_node_id)),
              has_thinking = CASE WHEN has_thinking = 1 THEN 1 ELSE coalesce((SELECT length(coalesce(json_extract(n.data, '$.output.thinking'), '')) > 0 FROM execution_nodes n WHERE n.id = llm_usage_events.execution_node_id), 0) END,
              ttft_includes_thinking = coalesce((SELECT coalesce(json_extract(n.data, '$.ttftIncludesThinking'), 1) FROM execution_nodes n WHERE n.id = llm_usage_events.execution_node_id), ttft_includes_thinking)
          WHERE execution_node_id IS NOT NULL
        `);
      }
      deleted = Number(this.db.sql.prepare(`DELETE FROM "${table}"`).run().changes);
    });
    this.invalidateStatusCache();
    return {
      table,
      dryRun: false,
      affectedRecords: deleted,
      estimatedBytes: stats.bytes,
      warnings,
      backup,
    };
  }

  listBackups(): DataBackupInfo[] {
    if (!this.backupDir || !existsSync(this.backupDir)) return [];
    const entries = readdirSync(this.backupDir, { withFileTypes: true })
      .filter((entry) => entry.isFile() && SAFE_BACKUP_ID.test(entry.name))
      .map((entry) => {
        const full = join(this.backupDir!, entry.name);
        const info = statSync(full);
        const label = parseBackupLabel(entry.name);
        const item: DataBackupInfo = {
          id: entry.name,
          fileName: entry.name,
          bytes: info.size,
          createdAt: info.mtime.toISOString(),
        };
        if (label) item.label = label;
        return item;
      })
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id));
    return entries;
  }

  createBackup(label?: string): DataBackupInfo {
    if (!this.backupDir) {
      throw new Error("In-memory database does not support file backups");
    }
    mkdirSync(this.backupDir, { recursive: true });
    const cleanLabel = label ? label.replace(/[^a-zA-Z0-9._-]/g, "_") : undefined;
    const baseName = `snapshot-${backupStamp()}${cleanLabel ? `-${cleanLabel}` : ""}`;
    let fileName = `${baseName}.sqlite`;
    let suffix = 1;
    while (existsSync(join(this.backupDir, fileName))) {
      fileName = `${baseName}-${suffix++}.sqlite`;
    }
    const target = join(this.backupDir, fileName);
    this.db.sql.exec(`VACUUM INTO '${escapeSqlString(target)}'`);
    const info = statSync(target);
    const result: DataBackupInfo = {
      id: fileName,
      fileName,
      bytes: info.size,
      createdAt: info.mtime.toISOString(),
    };
    if (cleanLabel) result.label = cleanLabel;
    return result;
  }

  restoreBackup(id: string): { restoredId: string; safetyBackup: DataBackupInfo } {
    if (!this.backupDir) {
      throw new Error("In-memory database does not support backup restore");
    }
    const safeName = basename(id);
    if (!SAFE_BACKUP_ID.test(safeName)) {
      throw new Error(`Invalid backup id: ${id}`);
    }
    const sourcePath = join(this.backupDir, safeName);
    if (!existsSync(sourcePath)) {
      throw new Error(`Backup not found: ${safeName}`);
    }

    // Verify backup can be opened before mutating the live database.
    const probe = new DatabaseSync(sourcePath, { readOnly: true });
    try {
      const tableCheck = probe
        .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='schema_migrations'")
        .get();
      if (!tableCheck) throw new Error("Backup file is not a valid agent-platform database");
    } finally {
      probe.close();
    }

    const safetyBackup = this.createBackup("pre-restore");
    const restoreTables = [
      "settings",
      "audit_events",
      "platform_users",
      "user_accounts",
      "platform_groups",
      "group_members",
      "user_merge_history",
      "connectors",
      "events",
      "messages",
      "tickets",
      "runs",
      "deliveries",
      "execution_nodes",
      "subagent_sessions",
      "subagent_tasks",
      "llm_usage_events",
      "memory_items",
      "memory_versions",
      "memory_evidence",
      "session_digests",
      "knowledge_feed_status",
      "knowledge_articles",
      "knowledge_answers",
      "research_records",
      "research_tainted_turns",
    ];
    const deleteOrder = [...restoreTables].reverse();

    this.db.sql.exec(`ATTACH DATABASE '${escapeSqlString(sourcePath)}' AS restore_src`);
    try {
      const srcTables = new Set(
        (
          this.db.sql
            .prepare("SELECT name FROM restore_src.sqlite_master WHERE type='table'")
            .all() as Array<{ name: string }>
        ).map((row) => row.name),
      );
      // SQLite ignores PRAGMA foreign_keys changes inside an active transaction, so toggle outside BEGIN/COMMIT.
      this.db.sql.exec("PRAGMA foreign_keys=OFF");
      try {
        this.db.transaction(() => {
          for (const table of deleteOrder) {
            this.db.sql.exec(`DELETE FROM main.${table}`);
          }
          for (const table of restoreTables) {
            if (!srcTables.has(table)) continue;
            const mainCols = (
              this.db.sql.prepare(`PRAGMA main.table_info(${table})`).all() as Array<{
                name: string;
              }>
            ).map((c) => c.name);
            const srcCols = new Set(
              (
                this.db.sql.prepare(`PRAGMA restore_src.table_info(${table})`).all() as Array<{
                  name: string;
                }>
              ).map((c) => c.name),
            );
            const common = mainCols.filter((c) => srcCols.has(c));
            if (common.length === 0) continue;
            const cols = common.map((c) => `"${c}"`).join(", ");
            this.db.sql.exec(
              `INSERT INTO main.${table} (${cols}) SELECT ${cols} FROM restore_src.${table}`,
            );
          }
        });
      } finally {
        this.db.sql.exec("PRAGMA foreign_keys=ON");
      }
    } finally {
      this.db.sql.exec("DETACH DATABASE restore_src");
    }
    this.db.runMigrations({ skipBackup: true });
    if (!this.db.readOnly) this.ensureDomainVersions();
    this.invalidateStatusCache();
    return { restoredId: safeName, safetyBackup };
  }

  private buildWarnings(domains: readonly DataDomain[]): string[] {
    const selected = new Set(domains);
    const warnings: string[] = [];
    if (selected.has("chat") && !selected.has("memory")) {
      const items = this.countTable("memory_items");
      const evidence = this.countTable("memory_evidence");
      if (items > 0 || evidence > 0) {
        warnings.push(
          `保留 ${items} 条记忆本体，但将解除 ${evidence} 条原话证据引用（memory_evidence）。`,
        );
      }
    }
    if (selected.has("chat") && !selected.has("knowledge")) {
      const answers = this.countTable("knowledge_answers");
      if (answers > 0) {
        warnings.push(`删除聊天记录将连带清除 ${answers} 条关联的问答知识（knowledge_answers）。`);
      }
    }
    if (selected.has("config")) {
      warnings.push("包含服务端配置（供应商、模型、API Key、MCP 配置）；master.key 不会被删除。");
    }
    if (selected.has("identities")) {
      warnings.push("包含用户、平台账号绑定与群组权限设置。");
    }
    return warnings;
  }

  previewReset(inputDomains: readonly DataDomain[]): DataResetPreview {
    const domains = uniqueDomains(inputDomains);
    const byDomain: Record<string, number> = {};
    let estimatedRecords = 0;
    let estimatedFileBytes = 0;
    for (const domain of domains) {
      const spec = SPEC_BY_DOMAIN.get(domain)!;
      let count = 0;
      for (const table of spec.tables) count += this.countTable(table);
      byDomain[domain] = count;
      estimatedRecords += count;
      if (domain === "knowledge" && this.researchDir) {
        estimatedFileBytes = dirStats(this.researchDir).bytes;
      }
    }
    return {
      domains,
      estimatedRecords,
      byDomain,
      estimatedFileBytes,
      warnings: this.buildWarnings(domains),
      requiresProtectedConfirm: domains.some((d) => SPEC_BY_DOMAIN.get(d)?.protected),
    };
  }

  applyReset(
    inputDomains: readonly DataDomain[],
    options?: { createBackup?: boolean; confirmProtected?: boolean },
  ): DataResetResult {
    const domains = uniqueDomains(inputDomains);
    const requiresProtected = domains.some((d) => SPEC_BY_DOMAIN.get(d)?.protected);
    if (requiresProtected && !options?.confirmProtected) {
      throw new Error("Protected domains (config/identities) require confirmProtected=true");
    }
    const warnings = this.buildWarnings(domains);
    const shouldBackup = options?.createBackup !== false && this.backupDir !== null;
    const backup = shouldBackup ? this.createBackup("pre-reset") : null;

    const deletedTables = new Set<string>();
    const byDomain: Record<string, number> = {};
    let deletedRecords = 0;
    let deletedFiles = 0;

    this.db.transaction(() => {
      for (const domain of domains) {
        const spec = SPEC_BY_DOMAIN.get(domain)!;
        let domainCount = 0;
        for (const table of spec.deleteOrder) {
          if (deletedTables.has(table)) continue;
          deletedTables.add(table);
          const changes =
            table === "settings"
              ? this.db.sql.prepare("DELETE FROM settings WHERE key <> ?").run(DOMAIN_VERSIONS_KEY)
                  .changes
              : this.db.sql.prepare(`DELETE FROM ${table}`).run().changes;
          domainCount += Number(changes);
        }
        byDomain[domain] = domainCount;
        deletedRecords += domainCount;
      }
    });

    if (domains.includes("knowledge") && this.researchDir && existsSync(this.researchDir)) {
      const stats = dirStats(this.researchDir);
      deletedFiles = stats.files;
      rmSync(this.researchDir, { recursive: true, force: true });
      mkdirSync(this.researchDir, { recursive: true });
    }

    this.invalidateStatusCache();
    return {
      domains,
      deletedRecords,
      byDomain,
      deletedFiles,
      backup,
      warnings,
    };
  }

  exportDomainData(
    inputDomains: readonly DataDomain[],
    options?: {
      startDate?: string | undefined;
      endDate?: string | undefined;
      includeCold?: boolean | undefined;
    },
  ): RawDomainExport {
    const domains = uniqueDomains(inputDomains);
    const payload: Record<string, Record<string, Array<Record<string, unknown>>>> = {};
    for (const domain of domains) {
      const spec = SPEC_BY_DOMAIN.get(domain)!;
      const tableData: Record<string, Array<Record<string, unknown>>> = {};
      for (const table of spec.tables) {
        if (!this.tableExists(table)) {
          tableData[table] = [];
          continue;
        }
        let rows: Array<Record<string, unknown>>;
        if (table === "settings") {
          rows = this.db.sql
            .prepare("SELECT * FROM settings WHERE key <> ? ORDER BY key")
            .all(DOMAIN_VERSIONS_KEY) as Array<Record<string, unknown>>;
        } else if (
          table === "messages" &&
          (options?.startDate || options?.endDate || options?.includeCold)
        ) {
          const clauses: string[] = [];
          const params: string[] = [];
          if (options.startDate) {
            clauses.push(
              "coalesce(day_key, substr(json_extract(data, '$.message.sentAt'), 1, 10)) >= ?",
            );
            params.push(options.startDate);
          }
          if (options.endDate) {
            clauses.push(
              "coalesce(day_key, substr(json_extract(data, '$.message.sentAt'), 1, 10)) <= ?",
            );
            params.push(options.endDate);
          }
          const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
          const rawRows = this.db.sql
            .prepare(`SELECT * FROM messages ${where} ORDER BY rowid ASC`)
            .all(...params) as Array<Record<string, unknown>>;
          rows = rawRows.map((row) => {
            if (
              options.includeCold &&
              this.coldChat &&
              row.cold_ref &&
              typeof row.data === "string"
            ) {
              const full = this.coldChat.hydrateRow(row.data, String(row.cold_ref));
              return { ...row, data: JSON.stringify(full), cold_ref: null };
            }
            return { ...row };
          });
        } else {
          rows = this.db.sql.prepare(`SELECT * FROM "${table}"`).all() as Array<
            Record<string, unknown>
          >;
        }
        tableData[table] = rows.map((row) => ({ ...row }));
      }
      payload[domain] = tableData;
    }
    return {
      schemaVersion: this.schemaVersion(),
      domainVersions: this.domainVersions(),
      domains: payload,
    };
  }

  importDomainData(
    inputDomains: readonly DataDomain[],
    domainData: Record<string, Record<string, Array<Record<string, unknown>>>>,
    options?: {
      mode?: "merge" | "replace";
      createBackup?: boolean;
      confirmProtected?: boolean;
      sourceSchemaVersion?: number;
      transformRow?: (
        domain: DataDomain,
        table: string,
        row: Record<string, unknown>,
      ) => Record<string, unknown>;
      extraWarnings?: string[];
    },
  ): DataImportResult {
    const domains = uniqueDomains(inputDomains);
    if (!domains.length) {
      throw new Error("No valid data domains selected for import");
    }
    const mode = options?.mode ?? "merge";
    const requiresProtected = domains.some((d) => SPEC_BY_DOMAIN.get(d)?.protected);
    if (requiresProtected && !options?.confirmProtected) {
      throw new Error("Protected domains (config/identities) require confirmProtected=true");
    }
    const shouldBackup = options?.createBackup !== false && this.backupDir !== null;
    const backup = shouldBackup ? this.createBackup("pre-import") : null;
    let importedRecords = 0;
    let byDomain: Record<string, number> = {};
    const warnings = [...(options?.extraWarnings ?? [])];
    const currentSchema = this.schemaVersion();
    if (options?.sourceSchemaVersion && options.sourceSchemaVersion !== currentSchema) {
      warnings.push(
        `来源备份包来自 schema v${options.sourceSchemaVersion}，已按当前 v${currentSchema} 表结构对齐导入。`,
      );
    }

    // SQLite ignores PRAGMA foreign_keys changes inside an active transaction, so toggle outside BEGIN/COMMIT.
    this.db.sql.exec("PRAGMA foreign_keys=OFF");
    try {
      this.db.transaction(() => {
        const applied = applyImportTransaction(
          this.db.sql,
          domains,
          domainData,
          mode,
          options?.transformRow,
        );
        byDomain = applied.byDomain;
        importedRecords = applied.importedRecords;
        warnings.push(...applied.warnings);
      });
    } finally {
      this.db.sql.exec("PRAGMA foreign_keys=ON");
    }

    if (!this.db.readOnly) this.ensureDomainVersions();
    this.invalidateStatusCache();
    return {
      domains,
      mode,
      importedRecords,
      byDomain,
      backup,
      warnings,
    };
  }

  recordAudit(kind: string, data: unknown): void {
    this.db.sql
      .prepare("INSERT INTO audit_events(at,kind,data) VALUES (?,?,?)")
      .run(now(), kind, JSON.stringify(data));
  }
}
