import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  rmSync,
  statSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { now } from "@agent-platform/protocol";
import type { StoreDatabase } from "./database.js";

export type DataDomain =
  | "chat"
  | "usage"
  | "memory"
  | "knowledge"
  | "identities"
  | "config";

export interface DomainSpec {
  domain: DataDomain;
  label: string;
  protected: boolean;
  version: number;
  tables: readonly string[];
  deleteOrder: readonly string[];
}

export const DATA_DOMAIN_SPECS: readonly DomainSpec[] = [
  {
    domain: "chat",
    label: "聊天与执行记录",
    protected: false,
    version: 1,
    tables: [
      "messages",
      "runs",
      "deliveries",
      "execution_nodes",
      "subagent_sessions",
      "events",
      "tickets",
    ],
    deleteOrder: [
      "execution_nodes",
      "subagent_sessions",
      "knowledge_answers",
      "memory_evidence",
      "runs",
      "deliveries",
      "messages",
      "tickets",
      "events",
    ],
  },
  {
    domain: "usage",
    label: "模型用量明细",
    protected: false,
    version: 1,
    tables: ["llm_usage_events"],
    deleteOrder: ["llm_usage_events"],
  },
  {
    domain: "memory",
    label: "记忆与版本",
    protected: false,
    version: 1,
    tables: ["memory_items", "memory_versions", "memory_evidence"],
    deleteOrder: ["memory_evidence", "memory_versions", "memory_items"],
  },
  {
    domain: "knowledge",
    label: "资讯库与研究资料",
    protected: false,
    version: 1,
    tables: [
      "knowledge_feed_status",
      "knowledge_articles",
      "knowledge_answers",
      "research_records",
      "research_tainted_turns",
    ],
    deleteOrder: [
      "knowledge_answers",
      "knowledge_articles",
      "knowledge_feed_status",
      "research_tainted_turns",
      "research_records",
    ],
  },
  {
    domain: "identities",
    label: "用户、账号与群组",
    protected: true,
    version: 1,
    tables: [
      "platform_users",
      "user_accounts",
      "platform_groups",
      "group_members",
      "user_merge_history",
    ],
    deleteOrder: [
      "group_members",
      "platform_groups",
      "user_accounts",
      "user_merge_history",
      "platform_users",
    ],
  },
  {
    domain: "config",
    label: "服务端配置（供应商/模型/MCP）",
    protected: true,
    version: 1,
    tables: ["settings", "audit_events"],
    deleteOrder: ["settings", "audit_events"],
  },
];

const SPEC_BY_DOMAIN = new Map<DataDomain, DomainSpec>(
  DATA_DOMAIN_SPECS.map((spec) => [spec.domain, spec]),
);

const DOMAIN_VERSIONS_KEY = "domain_versions";
const SAFE_BACKUP_ID = /^[a-zA-Z0-9._-]+\.sqlite$/;

export interface DataBackupInfo {
  id: string;
  fileName: string;
  bytes: number;
  createdAt: string;
  label?: string;
}

export interface DataDomainStatus {
  domain: DataDomain;
  label: string;
  protected: boolean;
  version: number;
  records: number;
  tables: Record<string, number>;
  files?: number;
  fileBytes?: number;
}

export interface DataStatus {
  schemaVersion: number;
  databaseBytes: number;
  domains: DataDomainStatus[];
  backups: DataBackupInfo[];
}

export interface DataResetPreview {
  domains: DataDomain[];
  estimatedRecords: number;
  byDomain: Record<string, number>;
  estimatedFileBytes: number;
  warnings: string[];
  requiresProtectedConfirm: boolean;
}

export interface DataResetResult {
  domains: DataDomain[];
  deletedRecords: number;
  byDomain: Record<string, number>;
  deletedFiles: number;
  backup: DataBackupInfo | null;
  warnings: string[];
}

export interface RawDomainExport {
  schemaVersion: number;
  domainVersions: Record<string, number>;
  domains: Record<string, Record<string, Array<Record<string, unknown>>>>;
}

export interface DataImportResult {
  domains: DataDomain[];
  mode: "merge" | "replace";
  importedRecords: number;
  byDomain: Record<string, number>;
  backup: DataBackupInfo | null;
  warnings: string[];
}

function uniqueDomains(domains: readonly DataDomain[]): DataDomain[] {
  const seen = new Set<DataDomain>();
  const out: DataDomain[] = [];
  for (const domain of domains) {
    if (!seen.has(domain) && SPEC_BY_DOMAIN.has(domain)) {
      seen.add(domain);
      out.push(domain);
    }
  }
  return out;
}

function dirStats(dir: string): { files: number; bytes: number } {
  if (!existsSync(dir)) return { files: 0, bytes: 0 };
  let files = 0;
  let bytes = 0;
  const walk = (current: string) => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const full = join(current, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile()) {
        files += 1;
        bytes += statSync(full).size;
      }
    }
  };
  walk(dir);
  return { files, bytes };
}

export function sha256Json(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function parseBackupLabel(fileName: string): string | undefined {
  const match = /^snapshot-\d{8}T\d{6}Z(?:-(.+))?\.sqlite$/.exec(fileName);
  return match?.[1];
}

function backupStamp(): string {
  return new Date().toISOString().replace(/[-:]/g, "").slice(0, 15) + "Z";
}

function escapeSqlString(value: string): string {
  return value.replaceAll("'", "''");
}

export class DataLifecycleRepository {
  private readonly backupDir: string | null;
  private readonly researchDir: string | null;

  constructor(
    private readonly db: StoreDatabase,
    private readonly dbPath: string,
  ) {
    if (dbPath === ":memory:") {
      this.backupDir = null;
      this.researchDir = null;
    } else {
      const base = dirname(resolve(dbPath));
      this.backupDir = join(base, "backups");
      this.researchDir = join(base, "research");
    }
    this.ensureDomainVersions();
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
    const row = this.db.sql
      .prepare("SELECT max(version) AS version FROM schema_version")
      .get() as { version?: number } | undefined;
    return Number(row?.version ?? 0);
  }

  private countTable(table: string): number {
    if (table === "settings") {
      const row = this.db.sql
        .prepare("SELECT count(*) AS count FROM settings WHERE key <> ?")
        .get(DOMAIN_VERSIONS_KEY) as { count?: number } | undefined;
      return Number(row?.count ?? 0);
    }
    const row = this.db.sql
      .prepare(`SELECT count(*) AS count FROM ${table}`)
      .get() as { count?: number } | undefined;
    return Number(row?.count ?? 0);
  }

  status(): DataStatus {
    const versions = this.domainVersions();
    const research = this.researchDir ? dirStats(this.researchDir) : { files: 0, bytes: 0 };
    const domains: DataDomainStatus[] = DATA_DOMAIN_SPECS.map((spec) => {
      const tables: Record<string, number> = {};
      let records = 0;
      for (const table of spec.tables) {
        const count = this.countTable(table);
        tables[table] = count;
        records += count;
      }
      const status: DataDomainStatus = {
        domain: spec.domain,
        label: spec.label,
        protected: spec.protected,
        version: versions[spec.domain] ?? spec.version,
        records,
        tables,
      };
      if (spec.domain === "knowledge") {
        status.files = research.files;
        status.fileBytes = research.bytes;
      }
      return status;
    });
    const databaseBytes =
      this.dbPath !== ":memory:" && existsSync(this.dbPath)
        ? statSync(this.dbPath).size
        : 0;
    return {
      schemaVersion: this.schemaVersion(),
      databaseBytes,
      domains,
      backups: this.listBackups(),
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
        .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='schema_version'")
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
      "llm_usage_events",
      "memory_items",
      "memory_versions",
      "memory_evidence",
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
      this.db.transaction(() => {
        this.db.sql.exec("PRAGMA foreign_keys=OFF");
        try {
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
                this.db.sql
                  .prepare(`PRAGMA restore_src.table_info(${table})`)
                  .all() as Array<{ name: string }>
              ).map((c) => c.name),
            );
            const common = mainCols.filter((c) => srcCols.has(c));
            if (common.length === 0) continue;
            const cols = common.map((c) => `"${c}"`).join(", ");
            this.db.sql.exec(
              `INSERT INTO main.${table} (${cols}) SELECT ${cols} FROM restore_src.${table}`,
            );
          }
        } finally {
          this.db.sql.exec("PRAGMA foreign_keys=ON");
        }
      });
    } finally {
      this.db.sql.exec("DETACH DATABASE restore_src");
    }
    this.ensureDomainVersions();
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
              ? this.db.sql
                  .prepare("DELETE FROM settings WHERE key <> ?")
                  .run(DOMAIN_VERSIONS_KEY).changes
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

    return {
      domains,
      deletedRecords,
      byDomain,
      deletedFiles,
      backup,
      warnings,
    };
  }

  exportDomainData(inputDomains: readonly DataDomain[]): RawDomainExport {
    const domains = uniqueDomains(inputDomains);
    const payload: Record<string, Record<string, Array<Record<string, unknown>>>> = {};
    for (const domain of domains) {
      const spec = SPEC_BY_DOMAIN.get(domain)!;
      const tableData: Record<string, Array<Record<string, unknown>>> = {};
      for (const table of spec.tables) {
        const rows =
          table === "settings"
            ? this.db.sql
                .prepare("SELECT * FROM settings WHERE key <> ? ORDER BY key")
                .all(DOMAIN_VERSIONS_KEY)
            : this.db.sql.prepare(`SELECT * FROM ${table}`).all();
        tableData[table] = rows.map((row) => ({ ...(row as Record<string, unknown>) }));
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
    const byDomain: Record<string, number> = {};
    let importedRecords = 0;

    this.db.transaction(() => {
      this.db.sql.exec("PRAGMA foreign_keys=OFF");
      try {
        if (mode === "replace") {
          const deletedTables = new Set<string>();
          for (const domain of domains) {
            const spec = SPEC_BY_DOMAIN.get(domain)!;
            for (const table of spec.deleteOrder) {
              if (deletedTables.has(table)) continue;
              deletedTables.add(table);
              if (table === "settings") {
                this.db.sql
                  .prepare("DELETE FROM settings WHERE key <> ?")
                  .run(DOMAIN_VERSIONS_KEY);
              } else {
                this.db.sql.prepare(`DELETE FROM ${table}`).run();
              }
            }
          }
        }
        for (const domain of domains) {
          const spec = SPEC_BY_DOMAIN.get(domain)!;
          const tables = domainData[domain] ?? {};
          let domainCount = 0;
          for (const table of spec.tables) {
            const rows = tables[table];
            if (!Array.isArray(rows) || rows.length === 0) continue;
            const liveCols = new Set(
              (
                this.db.sql.prepare(`PRAGMA main.table_info(${table})`).all() as Array<{
                  name: string;
                }>
              ).map((c) => c.name),
            );
            for (const rawRow of rows) {
              if (table === "settings" && rawRow.key === DOMAIN_VERSIONS_KEY) continue;
              const row = options?.transformRow ? options.transformRow(domain, table, rawRow) : rawRow;
              const cols = Object.keys(row).filter((col) => liveCols.has(col));
              if (!cols.length) continue;
              const colSql = cols.map((c) => `"${c}"`).join(", ");
              const placeholders = cols.map(() => "?").join(", ");
              const values = cols.map((col) => {
                const v = row[col];
                if (v === undefined) return null;
                if (v === null || typeof v === "string" || typeof v === "number") return v;
                if (typeof v === "boolean") return v ? 1 : 0;
                return JSON.stringify(v);
              });
              this.db.sql
                .prepare(`INSERT OR REPLACE INTO "${table}" (${colSql}) VALUES (${placeholders})`)
                .run(...values);
              domainCount += 1;
            }
          }
          byDomain[domain] = domainCount;
          importedRecords += domainCount;
        }
      } finally {
        this.db.sql.exec("PRAGMA foreign_keys=ON");
      }
    });

    this.ensureDomainVersions();
    return {
      domains,
      mode,
      importedRecords,
      byDomain,
      backup,
      warnings: options?.extraWarnings ?? [],
    };
  }

  recordAudit(kind: string, data: unknown): void {
    this.db.sql
      .prepare("INSERT INTO audit_events(at,kind,data) VALUES (?,?,?)")
      .run(now(), kind, JSON.stringify(data));
  }
}
