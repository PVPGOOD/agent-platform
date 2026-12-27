import { createHash } from "node:crypto";
import { existsSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import type { ColdArchiveSummary } from "./cold-chat.js";

export type DataDomain =
  "chat" | "usage" | "memory" | "knowledge" | "identities" | "audit" | "config";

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
    tables: ["memory_items", "memory_versions", "memory_evidence", "session_digests"],
    deleteOrder: ["memory_evidence", "memory_versions", "memory_items", "session_digests"],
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
    domain: "audit",
    label: "审计与接口请求日志",
    protected: false,
    version: 1,
    tables: ["audit_events", "audit_api_requests", "security_events"],
    deleteOrder: ["audit_events", "audit_api_requests", "security_events"],
  },
  {
    domain: "config",
    label: "服务端配置（供应商/模型/MCP）",
    protected: true,
    version: 1,
    tables: ["settings"],
    deleteOrder: ["settings"],
  },
];

export const SPEC_BY_DOMAIN = new Map<DataDomain, DomainSpec>(
  DATA_DOMAIN_SPECS.map((spec) => [spec.domain, spec]),
);

export const DOMAIN_VERSIONS_KEY = "domain_versions";
export const SAFE_BACKUP_ID = /^[a-zA-Z0-9._-]+\.sqlite$/;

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
  bytes: number;
  tables: Record<string, number>;
  tableBytes: Record<string, number>;
  files?: number;
  fileBytes?: number;
}

export interface DataRecommendation {
  id: string;
  title: string;
  severity: "info" | "warning" | "high";
  domain: DataDomain;
  estimatedReclaimBytes: number;
  reason: string;
  action: "compact_executions" | "prune_audit" | "archive_chat" | "clean_inbound_events" | "vacuum";
}

export interface DataFilesBreakdown {
  researchBytes: number;
  researchFiles: number;
  workspaceBytes: number;
  coldBytes: number;
  backupsBytes: number;
}

export interface DataMigrationStatusItem {
  id: string;
  status: "pending" | "running" | "paused" | "done" | "failed";
  processedRows: number;
  totalRows: number;
  lastError: string | null;
}

export interface DataStatus {
  schemaVersion: number;
  databaseBytes: number;
  walBytes: number;
  freelistBytes: number;
  totalPayloadBytes: number;
  filesBreakdown: DataFilesBreakdown;
  coldArchive: ColdArchiveSummary;
  recommendations: DataRecommendation[];
  dataMigrations: DataMigrationStatusItem[];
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

export function uniqueDomains(domains: readonly DataDomain[]): DataDomain[] {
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

export function dirStats(dir: string): { files: number; bytes: number } {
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

export function parseBackupLabel(fileName: string): string | undefined {
  const match = /^snapshot-\d{8}T\d{6}Z(?:-(.+))?\.sqlite$/.exec(fileName);
  return match?.[1];
}

export function backupStamp(): string {
  return new Date().toISOString().replace(/[-:]/g, "").slice(0, 15) + "Z";
}

export function escapeSqlString(value: string): string {
  return value.replaceAll("'", "''");
}
