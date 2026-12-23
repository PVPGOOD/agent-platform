import {
  dataBackupCreateSchema,
  dataBackupInfoSchema,
  dataBackupRestoreResultSchema,
  dataExportBundleSchema,
  dataExportRequestSchema,
  dataResetApplySchema,
  dataResetPreviewSchema,
  dataResetRequestSchema,
  dataResetResultSchema,
  dataStatusSchema,
} from "@agent-platform/api-contracts";
import { sha256Json } from "@agent-platform/store";
import { HttpError } from "../../errors.js";
import type { RouteContext } from "./shared.js";

const SECRET_KEY_PATTERN =
  /(secret|token|api[-_]?key|password|encrypted|authorization|credential|bearer|private[-_]?key)/i;
const REDACTED_MARKER = "[REDACTED]";

function redactSecrets(value: unknown, parentKey?: string): unknown {
  if (parentKey && SECRET_KEY_PATTERN.test(parentKey) && typeof value === "string" && value) {
    return REDACTED_MARKER;
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactSecrets(item));
  }
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      if (SECRET_KEY_PATTERN.test(key) && entry !== null && entry !== undefined && entry !== "") {
        out[key] = REDACTED_MARKER;
      } else {
        out[key] = redactSecrets(entry, key);
      }
    }
    return out;
  }
  return value;
}

function sanitizeExportedRows(
  domain: string,
  table: string,
  rows: Array<Record<string, unknown>>,
): Array<Record<string, unknown>> {
  if (domain === "config" && table === "settings") {
    return rows.map((row) => {
      const copy = { ...row };
      if (typeof copy.data === "string") {
        try {
          copy.data = JSON.stringify(redactSecrets(JSON.parse(copy.data)));
        } catch {
          copy.data = REDACTED_MARKER;
        }
      }
      return copy;
    });
  }
  if (domain === "config" && table === "audit_events") {
    return rows.map((row) => {
      const copy = { ...row };
      if (typeof copy.data === "string") {
        try {
          copy.data = JSON.stringify(redactSecrets(JSON.parse(copy.data)));
        } catch {
          copy.data = REDACTED_MARKER;
        }
      }
      return copy;
    });
  }
  return rows;
}

export function registerDataRoutes({
  route,
  id,
  deps: { store },
}: RouteContext): void {
  route("GET", "/data/status", dataStatusSchema, () => store.data.status());

  route(
    "POST",
    "/data/backups",
    dataBackupInfoSchema,
    (request) => {
      const input = dataBackupCreateSchema.parse(request.body ?? {});
      const backup = store.data.createBackup(input.label);
      store.data.recordAudit("data.backup.created", {
        id: backup.id,
        bytes: backup.bytes,
        label: backup.label ?? null,
      });
      return backup;
    },
    dataBackupCreateSchema,
  );

  route(
    "POST",
    "/data/backups/:id/restore",
    dataBackupRestoreResultSchema,
    (request) => {
      const backupId = id(request);
      try {
        const result = store.data.restoreBackup(backupId);
        store.data.recordAudit("data.backup.restored", {
          restoredId: result.restoredId,
          safetyBackupId: result.safetyBackup.id,
        });
        return result;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (message.includes("not found")) throw new HttpError(404, "BACKUP_NOT_FOUND", message);
        throw new HttpError(400, "INVALID_BACKUP", message);
      }
    },
  );

  route(
    "POST",
    "/data/reset/preview",
    dataResetPreviewSchema,
    (request) => {
      const input = dataResetRequestSchema.parse(request.body);
      return store.data.previewReset(input.domains);
    },
    dataResetRequestSchema,
  );

  route(
    "POST",
    "/data/reset/apply",
    dataResetResultSchema,
    (request) => {
      const input = dataResetApplySchema.parse(request.body);
      try {
        const result = store.data.applyReset(input.domains, {
          createBackup: input.createBackup,
          confirmProtected: input.confirmProtected,
        });
        store.data.recordAudit("data.reset.applied", {
          domains: result.domains,
          deletedRecords: result.deletedRecords,
          deletedFiles: result.deletedFiles,
          backupId: result.backup?.id ?? null,
        });
        return result;
      } catch (error) {
        throw new HttpError(
          400,
          "RESET_REJECTED",
          error instanceof Error ? error.message : String(error),
        );
      }
    },
    dataResetApplySchema,
  );

  route(
    "POST",
    "/data/export",
    dataExportBundleSchema,
    (request) => {
      const input = dataExportRequestSchema.parse(request.body ?? {});
      const raw = store.data.exportDomainData(input.domains);
      const domains: Record<string, Record<string, Array<Record<string, unknown>>>> = {};
      const checksums: Record<string, string> = {};
      for (const [domain, tables] of Object.entries(raw.domains)) {
        const sanitizedTables: Record<string, Array<Record<string, unknown>>> = {};
        for (const [table, rows] of Object.entries(tables)) {
          const sanitized = sanitizeExportedRows(domain, table, rows);
          sanitizedTables[table] = sanitized;
          checksums[`${domain}/${table}`] = sha256Json(sanitized);
        }
        domains[domain] = sanitizedTables;
      }
      const notes = [
        "导出模式为 sanitized：所有 API Key、Token、凭据与加密密文字段已替换为 [REDACTED]。",
      ];
      if (input.domains.includes("memory") && !input.domains.includes("chat")) {
        notes.push("已导出记忆域但未包含聊天域：memory_evidence 中的 message_id 仅作历史引用保留。");
      }
      if (input.domains.includes("knowledge")) {
        notes.push("研究库磁盘文件（.data/research/）不包含在 JSON 导出内，如需完整备份请使用快照功能。");
      }
      return {
        format: "agent-platform-bundle/v1" as const,
        exportedAt: new Date().toISOString(),
        schemaVersion: raw.schemaVersion,
        sanitized: true as const,
        domainVersions: raw.domainVersions,
        checksums,
        domains,
        notes,
      };
    },
    dataExportRequestSchema,
  );
}
