import { z } from "zod";

export const dataDomainSchema = z.enum([
  "chat",
  "usage",
  "memory",
  "knowledge",
  "identities",
  "audit",
  "config",
]);
export type DataDomain = z.infer<typeof dataDomainSchema>;

export const dataDomainStatusSchema = z.strictObject({
  domain: dataDomainSchema,
  label: z.string(),
  protected: z.boolean(),
  version: z.number().int().min(1),
  records: z.number().int().min(0),
  bytes: z.number().int().min(0).optional(),
  tables: z.record(z.string(), z.number().int().min(0)),
  tableBytes: z.record(z.string(), z.number().int().min(0)).optional(),
  files: z.number().int().min(0).optional(),
  fileBytes: z.number().int().min(0).optional(),
});
export type DataDomainStatus = z.infer<typeof dataDomainStatusSchema>;

export const dataRecommendationSchema = z.strictObject({
  id: z.string().min(1),
  title: z.string().min(1),
  severity: z.enum(["info", "warning", "high"]),
  domain: dataDomainSchema,
  estimatedReclaimBytes: z.number().int().min(0),
  reason: z.string().min(1),
  action: z.enum([
    "compact_executions",
    "prune_audit",
    "archive_chat",
    "clean_inbound_events",
    "vacuum",
  ]),
});
export type DataRecommendation = z.infer<typeof dataRecommendationSchema>;

export const dataColdArchiveSummarySchema = z.strictObject({
  chunks: z.number().int().min(0),
  totalRows: z.number().int().min(0),
  rawBytes: z.number().int().min(0),
  compressedBytes: z.number().int().min(0),
  oldestDay: z.string().nullable(),
  newestDay: z.string().nullable(),
  compressionRatio: z.number().nullable(),
});
export type DataColdArchiveSummary = z.infer<typeof dataColdArchiveSummarySchema>;

export const dataFilesBreakdownSchema = z.strictObject({
  researchBytes: z.number().int().min(0),
  researchFiles: z.number().int().min(0),
  workspaceBytes: z.number().int().min(0),
  coldBytes: z.number().int().min(0),
  backupsBytes: z.number().int().min(0),
});
export type DataFilesBreakdown = z.infer<typeof dataFilesBreakdownSchema>;

export const dataMigrationStatusItemSchema = z.strictObject({
  id: z.string().min(1),
  status: z.enum(["pending", "running", "paused", "done", "failed"]),
  processedRows: z.number().int().min(0),
  totalRows: z.number().int().min(0),
  lastError: z.string().nullable(),
});
export type DataMigrationStatusItem = z.infer<typeof dataMigrationStatusItemSchema>;

export const dataBackupInfoSchema = z.strictObject({
  id: z.string().min(1),
  fileName: z.string().min(1),
  bytes: z.number().int().min(0),
  createdAt: z.string().min(1),
  label: z.string().optional(),
});
export type DataBackupInfo = z.infer<typeof dataBackupInfoSchema>;

export const dataStatusSchema = z.strictObject({
  schemaVersion: z.number().int().min(0),
  databaseBytes: z.number().int().min(0),
  walBytes: z.number().int().min(0).optional(),
  freelistBytes: z.number().int().min(0).optional(),
  totalPayloadBytes: z.number().int().min(0).optional(),
  filesBreakdown: dataFilesBreakdownSchema.optional(),
  coldArchive: dataColdArchiveSummarySchema.optional(),
  recommendations: z.array(dataRecommendationSchema).optional(),
  dataMigrations: z.array(dataMigrationStatusItemSchema).optional(),
  domains: z.array(dataDomainStatusSchema),
  backups: z.array(dataBackupInfoSchema),
});
export type DataStatus = z.infer<typeof dataStatusSchema>;

export const dataBackupCreateSchema = z.strictObject({
  label: z
    .string()
    .trim()
    .min(1)
    .max(48)
    .regex(/^[a-zA-Z0-9._-]+$/)
    .optional(),
});
export type DataBackupCreate = z.infer<typeof dataBackupCreateSchema>;

export const dataBackupRestoreResultSchema = z.strictObject({
  restoredId: z.string().min(1),
  safetyBackup: dataBackupInfoSchema,
});
export type DataBackupRestoreResult = z.infer<typeof dataBackupRestoreResultSchema>;

export const dataResetRequestSchema = z.strictObject({
  domains: z.array(dataDomainSchema).min(1).max(7),
  preserveKnowledgeAnswers: z.boolean().optional(),
});
export type DataResetRequest = z.infer<typeof dataResetRequestSchema>;

export const dataResetApplySchema = z.strictObject({
  domains: z.array(dataDomainSchema).min(1).max(7),
  createBackup: z.boolean().default(true),
  confirmProtected: z.boolean().default(false),
});
export type DataResetApply = z.infer<typeof dataResetApplySchema>;

export const dataResetPreviewSchema = z.strictObject({
  domains: z.array(dataDomainSchema),
  estimatedRecords: z.number().int().min(0),
  byDomain: z.record(z.string(), z.number().int().min(0)),
  estimatedFileBytes: z.number().int().min(0),
  warnings: z.array(z.string()),
  requiresProtectedConfirm: z.boolean(),
});
export type DataResetPreview = z.infer<typeof dataResetPreviewSchema>;

export const dataResetResultSchema = z.strictObject({
  domains: z.array(dataDomainSchema),
  deletedRecords: z.number().int().min(0),
  byDomain: z.record(z.string(), z.number().int().min(0)),
  deletedFiles: z.number().int().min(0),
  backup: dataBackupInfoSchema.nullable(),
  warnings: z.array(z.string()),
});
export type DataResetResult = z.infer<typeof dataResetResultSchema>;

export const dataExportRequestSchema = z.strictObject({
  domains: z
    .array(dataDomainSchema)
    .min(1)
    .max(7)
    .default(["config", "identities", "memory", "knowledge"]),
  includeSecrets: z.boolean().default(false),
  startDate: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/)
    .optional(),
  endDate: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/)
    .optional(),
  includeCold: z.boolean().default(false),
});
export type DataExportRequest = z.infer<typeof dataExportRequestSchema>;

export const dataSecretEncodingSchema = z.enum(["redacted", "vault", "plain"]);
export type DataSecretEncoding = z.infer<typeof dataSecretEncodingSchema>;

export const dataExportBundleSchema = z.strictObject({
  format: z.literal("agent-platform-bundle/v1"),
  exportedAt: z.string().min(1),
  schemaVersion: z.number().int().min(0),
  sanitized: z.boolean(),
  secretEncoding: dataSecretEncodingSchema.optional(),
  domainVersions: z.record(z.string(), z.number().int().min(1)),
  checksums: z.record(z.string(), z.string()),
  domains: z.record(z.string(), z.record(z.string(), z.array(z.record(z.string(), z.unknown())))),
  notes: z.array(z.string()),
});
export type DataExportBundle = z.infer<typeof dataExportBundleSchema>;

export const dataImportModeSchema = z.enum(["merge", "replace"]);
export type DataImportMode = z.infer<typeof dataImportModeSchema>;

export const dataImportRequestSchema = z.strictObject({
  bundle: dataExportBundleSchema,
  domains: z.array(dataDomainSchema).min(1).max(7).optional(),
  mode: dataImportModeSchema.default("merge"),
  createBackup: z.boolean().default(true),
  confirmProtected: z.boolean().default(false),
});
export type DataImportRequest = z.infer<typeof dataImportRequestSchema>;

export const dataImportResultSchema = z.strictObject({
  domains: z.array(dataDomainSchema),
  mode: dataImportModeSchema,
  importedRecords: z.number().int().min(0),
  byDomain: z.record(z.string(), z.number().int().min(0)),
  backup: dataBackupInfoSchema.nullable(),
  warnings: z.array(z.string()),
});
export type DataImportResult = z.infer<typeof dataImportResultSchema>;

export const dataOptimizeRequestSchema = z.strictObject({
  action: z.enum([
    "compact_executions",
    "prune_audit",
    "archive_chat",
    "clean_inbound_events",
    "vacuum",
  ]),
  olderThanDays: z.number().int().min(0).max(3650).optional(),
  beforeDate: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/)
    .optional(),
  executionMode: z.enum(["drop_llm_request", "slim_tool_output", "prune_all"]).optional(),
  auditKinds: z.array(z.string().min(1).max(64)).max(32).optional(),
  dryRun: z.boolean().default(true),
});
export type DataOptimizeRequest = z.infer<typeof dataOptimizeRequestSchema>;

export const dataOptimizeResultSchema = z.strictObject({
  action: dataOptimizeRequestSchema.shape.action,
  dryRun: z.boolean(),
  affectedRecords: z.number().int().min(0),
  estimatedReclaimBytes: z.number().int().min(0),
  reclaimedBytes: z.number().int().min(0),
  summary: z.string(),
});
export type DataOptimizeResult = z.infer<typeof dataOptimizeResultSchema>;

export const clearableTableSchema = z.enum([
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
]);
export type ClearableTable = z.infer<typeof clearableTableSchema>;

export const dataTableClearRequestSchema = z.strictObject({
  table: clearableTableSchema,
  dryRun: z.boolean().default(true),
  createBackup: z.boolean().default(false),
});
export type DataTableClearRequest = z.infer<typeof dataTableClearRequestSchema>;

export const dataTableClearResultSchema = z.strictObject({
  table: clearableTableSchema,
  dryRun: z.boolean(),
  affectedRecords: z.number().int().min(0),
  estimatedBytes: z.number().int().min(0),
  warnings: z.array(z.string()),
  backup: dataBackupInfoSchema.nullable(),
  summary: z.string(),
});
export type DataTableClearResult = z.infer<typeof dataTableClearResultSchema>;
