import { z } from "zod";

export const dataDomainSchema = z.enum([
  "chat",
  "usage",
  "memory",
  "knowledge",
  "identities",
  "config",
]);
export type DataDomain = z.infer<typeof dataDomainSchema>;

export const dataDomainStatusSchema = z.strictObject({
  domain: dataDomainSchema,
  label: z.string(),
  protected: z.boolean(),
  version: z.number().int().min(1),
  records: z.number().int().min(0),
  tables: z.record(z.string(), z.number().int().min(0)),
  files: z.number().int().min(0).optional(),
  fileBytes: z.number().int().min(0).optional(),
});
export type DataDomainStatus = z.infer<typeof dataDomainStatusSchema>;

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
  domains: z.array(dataDomainSchema).min(1).max(6),
  preserveKnowledgeAnswers: z.boolean().optional(),
});
export type DataResetRequest = z.infer<typeof dataResetRequestSchema>;

export const dataResetApplySchema = z.strictObject({
  domains: z.array(dataDomainSchema).min(1).max(6),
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
  domains: z.array(dataDomainSchema).min(1).max(6).default(["config", "identities", "memory", "knowledge"]),
  includeSecrets: z.boolean().default(false),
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
  domains: z.array(dataDomainSchema).min(1).max(6).optional(),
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
