import {
  dataBackupCreateSchema,
  dataBackupInfoSchema,
  dataBackupRestoreResultSchema,
  dataExportBundleSchema,
  dataExportRequestSchema,
  dataImportRequestSchema,
  dataImportResultSchema,
  dataOptimizeRequestSchema,
  dataOptimizeResultSchema,
  dataResetApplySchema,
  dataResetPreviewSchema,
  dataResetRequestSchema,
  dataResetResultSchema,
  dataStatusSchema,
  dataTableClearRequestSchema,
  dataTableClearResultSchema,
  type DataDomain,
} from "@agent-platform/api-contracts";
import { DATA_DOMAIN_SPECS, sha256Json } from "@agent-platform/store";
import { HttpError } from "../../errors.js";
import type { RouteContext } from "./shared.js";

const VALID_DOMAINS = new Set<string>(DATA_DOMAIN_SPECS.map((spec) => spec.domain));

const SECRET_KEY_PATTERN =
  /(secret|token|api[-_]?key|password|encrypted|authorization|credential|bearer|private[-_]?key)/i;
const VAULT_FIELD_KEYS = new Set(["encryptedKey", "encryptedToken", "encrypted"]);
const VAULT_MAP_KEYS = new Set(["encryptedSecrets"]);
const REDACTED_MARKER = "[REDACTED]";

function transformVaultFields(
  value: unknown,
  transform: (raw: string) => string,
  parentKey?: string,
): unknown {
  if (parentKey && VAULT_FIELD_KEYS.has(parentKey) && typeof value === "string" && value) {
    try {
      return transform(value);
    } catch {
      return value;
    }
  }
  if (
    parentKey &&
    VAULT_MAP_KEYS.has(parentKey) &&
    value !== null &&
    typeof value === "object" &&
    !Array.isArray(value)
  ) {
    const out: Record<string, unknown> = {};
    for (const [slot, entry] of Object.entries(value as Record<string, unknown>)) {
      if (typeof entry === "string" && entry) {
        try {
          out[slot] = transform(entry);
        } catch {
          out[slot] = entry;
        }
      } else {
        out[slot] = entry;
      }
    }
    return out;
  }
  if (Array.isArray(value)) {
    return value.map((item) => transformVaultFields(item, transform));
  }
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      out[key] = transformVaultFields(entry, transform, key);
    }
    return out;
  }
  return value;
}

function transformSettingsRows(
  domain: string,
  table: string,
  rows: Array<Record<string, unknown>>,
  transform: (raw: string) => string,
): Array<Record<string, unknown>> {
  if (domain !== "config" || table !== "settings") return rows;
  return rows.map((row) => {
    if (typeof row.data !== "string") return row;
    try {
      return {
        ...row,
        data: JSON.stringify(transformVaultFields(JSON.parse(row.data), transform)),
      };
    } catch {
      return row;
    }
  });
}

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
      const isPrimitiveMeta = typeof entry === "boolean" || typeof entry === "number";
      if (
        SECRET_KEY_PATTERN.test(key) &&
        !isPrimitiveMeta &&
        entry !== null &&
        entry !== undefined &&
        entry !== ""
      ) {
        out[key] = REDACTED_MARKER;
      } else {
        out[key] = redactSecrets(entry, key);
      }
    }
    return out;
  }
  return value;
}

function restoreRedactedSecrets(incoming: unknown, existing: unknown, parentKey?: string): unknown {
  if (
    parentKey &&
    SECRET_KEY_PATTERN.test(parentKey) &&
    incoming === REDACTED_MARKER &&
    typeof existing === "string" &&
    existing
  ) {
    return existing;
  }
  if (Array.isArray(incoming)) {
    const existingArr = Array.isArray(existing) ? existing : [];
    return incoming.map((item, idx) => restoreRedactedSecrets(item, existingArr[idx]));
  }
  if (incoming !== null && typeof incoming === "object") {
    const existingObj =
      existing !== null && typeof existing === "object"
        ? (existing as Record<string, unknown>)
        : {};
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(incoming as Record<string, unknown>)) {
      if (
        SECRET_KEY_PATTERN.test(key) &&
        entry === REDACTED_MARKER &&
        existingObj[key] !== undefined &&
        existingObj[key] !== null &&
        existingObj[key] !== ""
      ) {
        out[key] = existingObj[key];
      } else if (key === "hasCredential" && entry === REDACTED_MARKER) {
        out[key] =
          typeof existingObj.hasCredential === "boolean" ? existingObj.hasCredential : false;
      } else {
        out[key] = restoreRedactedSecrets(entry, existingObj[key], key);
      }
    }
    return out;
  }
  return incoming;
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
  if ((domain === "audit" || domain === "config") && table === "audit_events") {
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

export function registerDataRoutes({ route, id, deps: { store, vault } }: RouteContext): void {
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

  route("POST", "/data/backups/:id/restore", dataBackupRestoreResultSchema, (request) => {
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
  });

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
      const includeSecrets = input.includeSecrets === true;
      const portablePlaintext = includeSecrets && Boolean(vault);
      const raw = store.data.exportDomainData(input.domains, {
        ...(input.startDate ? { startDate: input.startDate } : {}),
        ...(input.endDate ? { endDate: input.endDate } : {}),
        ...(input.includeCold ? { includeCold: input.includeCold } : {}),
      });
      const domains: Record<string, Record<string, Array<Record<string, unknown>>>> = {};
      const checksums: Record<string, string> = {};
      for (const [domain, tables] of Object.entries(raw.domains)) {
        const exportedTables: Record<string, Array<Record<string, unknown>>> = {};
        for (const [table, rows] of Object.entries(tables)) {
          const outRows = includeSecrets
            ? portablePlaintext
              ? transformSettingsRows(domain, table, rows, (val) => vault!.decrypt(val))
              : rows
            : sanitizeExportedRows(domain, table, rows);
          exportedTables[table] = outRows;
          checksums[`${domain}/${table}`] = sha256Json(outRows);
        }
        domains[domain] = exportedTables;
      }
      const secretEncoding = !includeSecrets
        ? ("redacted" as const)
        : portablePlaintext
          ? ("plain" as const)
          : ("vault" as const);
      const notes = [
        !includeSecrets
          ? "导出模式为 sanitized：所有 API Key、Token、凭据与加密密文字段已替换为 [REDACTED]。"
          : portablePlaintext
            ? "导出模式为 portable plaintext（含明文密钥，不加密）：可直接一键导入任意机器并自动用目标机 master.key 重新加密，请务必妥善保管该文件。"
            : "导出模式为 vault（保留原始密文字段）：迁移到另一台机器时需匹配 .data/master.key。",
      ];
      if (input.domains.includes("memory") && !input.domains.includes("chat")) {
        notes.push(
          "已导出记忆域但未包含聊天域：memory_evidence 中的 message_id 仅作历史引用保留。",
        );
      }
      if (input.domains.includes("knowledge")) {
        notes.push(
          "研究库磁盘文件（.data/research/）不包含在 JSON 导出内，如需完整备份请使用快照功能。",
        );
      }
      return {
        format: "agent-platform-bundle/v1" as const,
        exportedAt: new Date().toISOString(),
        schemaVersion: raw.schemaVersion,
        sanitized: !includeSecrets,
        secretEncoding,
        domainVersions: raw.domainVersions,
        checksums,
        domains,
        notes,
      };
    },
    dataExportRequestSchema,
  );

  route(
    "POST",
    "/data/import",
    dataImportResultSchema,
    (request) => {
      const input = dataImportRequestSchema.parse(request.body);
      const { bundle, mode, createBackup, confirmProtected } = input;
      const requestedDomains = input.domains ?? (Object.keys(bundle.domains) as DataDomain[]);
      const domains = requestedDomains.filter((d) => VALID_DOMAINS.has(d) && bundle.domains[d]);
      if (!domains.length) {
        throw new HttpError(400, "INVALID_BUNDLE", "数据包中没有可导入的有效数据域");
      }
      for (const domain of domains) {
        const tables = bundle.domains[domain] ?? {};
        for (const [table, rows] of Object.entries(tables)) {
          const checksumKey = `${domain}/${table}`;
          const expected = bundle.checksums[checksumKey];
          if (expected && sha256Json(rows) !== expected) {
            throw new HttpError(
              400,
              "CHECKSUM_MISMATCH",
              `数据包校验失败：${checksumKey} 内容与 checksums 不一致`,
            );
          }
        }
      }

      const existingSettings = new Map<string, string>();
      if (domains.includes("config")) {
        const current = store.data.exportDomainData(["config"]).domains.config?.settings ?? [];
        for (const row of current) {
          if (typeof row.key === "string" && typeof row.data === "string") {
            existingSettings.set(row.key, row.data);
          }
        }
      }

      const warnings: string[] = [];
      let preservedSecretCount = 0;
      let missingSecretCount = 0;
      let reencryptedCount = 0;
      if (domains.includes("config") && bundle.sanitized) {
        warnings.push(
          "导入的配置包为脱敏包（含 [REDACTED]）：已自动保留本机已存在的真实密钥，缺失的凭据请在「供应商与模型」中补充填写。",
        );
      } else if (domains.includes("config") && bundle.secretEncoding === "plain" && vault) {
        warnings.push(
          "已使用本机 master.key 自动重新加密导入的明文密钥，无需手动拷贝源机 master.key。",
        );
      }
      if (domains.includes("memory") && !domains.includes("chat")) {
        warnings.push(
          "已导入记忆域但未包含聊天域：memory_evidence 中的 message_id 仅作历史引用保留。",
        );
      }
      if (domains.includes("knowledge")) {
        warnings.push("JSON 数据包不包含研究库磁盘文件（.data/research/）。");
      }

      try {
        const result = store.data.importDomainData(domains, bundle.domains, {
          mode,
          createBackup,
          confirmProtected,
          sourceSchemaVersion: bundle.schemaVersion,
          extraWarnings: warnings,
          transformRow: (domain, table, row) => {
            if (domain !== "config" || table !== "settings" || typeof row.key !== "string") {
              return row;
            }
            if (typeof row.data !== "string") return row;
            if (bundle.secretEncoding === "plain" && vault) {
              try {
                const incomingJson = JSON.parse(row.data);
                const reencrypted = transformVaultFields(incomingJson, (val) => {
                  reencryptedCount += 1;
                  return vault.encrypt(val);
                });
                return { ...row, data: JSON.stringify(reencrypted) };
              } catch {
                return row;
              }
            }
            if (!row.data.includes(REDACTED_MARKER)) return row;
            const prevRaw = existingSettings.get(row.key);
            if (!prevRaw) {
              missingSecretCount += 1;
              return row;
            }
            try {
              const incomingJson = JSON.parse(row.data);
              const existingJson = JSON.parse(prevRaw);
              const merged = restoreRedactedSecrets(incomingJson, existingJson);
              preservedSecretCount += 1;
              return { ...row, data: JSON.stringify(merged) };
            } catch {
              return row;
            }
          },
        });
        if (reencryptedCount > 0) {
          result.warnings.push(`已重新加密 ${reencryptedCount} 个密钥/凭据字段。`);
        }
        if (preservedSecretCount > 0) {
          result.warnings.push(`已为 ${preservedSecretCount} 项配置保留本机现有密钥/凭据。`);
        }
        if (missingSecretCount > 0) {
          result.warnings.push(
            `有 ${missingSecretCount} 项配置包含 [REDACTED] 且本机无对应旧值，请手动补齐密钥。`,
          );
        }
        store.data.recordAudit("data.import.applied", {
          domains: result.domains,
          mode: result.mode,
          importedRecords: result.importedRecords,
          backupId: result.backup?.id ?? null,
        });
        return result;
      } catch (error) {
        throw new HttpError(
          400,
          "IMPORT_REJECTED",
          error instanceof Error ? error.message : String(error),
        );
      }
    },
    dataImportRequestSchema,
  );

  route(
    "POST",
    "/data/optimize",
    dataOptimizeResultSchema,
    (request) => {
      const input = dataOptimizeRequestSchema.parse(request.body);
      const dryRun = input.dryRun !== false;
      if (input.action === "compact_executions") {
        const res = store.executions.compactOldNodes({
          olderThanDays: input.olderThanDays ?? 3,
          mode: input.executionMode ?? "slim_tool_output",
          dryRun,
        });
        if (!dryRun) {
          store.data.invalidateStatusCache();
          store.data.recordAudit("data.optimize.executions", {
            mode: res.mode,
            olderThanDays: res.olderThanDays,
            affectedNodes: res.affectedNodes,
            savedBytes: res.savedBytes,
          });
        }
        return {
          action: input.action,
          dryRun,
          affectedRecords: dryRun ? res.matchedNodes : res.affectedNodes,
          estimatedReclaimBytes: res.estimatedSavedBytes,
          reclaimedBytes: res.savedBytes,
          summary: dryRun
            ? `预计可瘦身 ${res.matchedNodes} 个执行节点，释放约 ${(res.estimatedSavedBytes / 1048576).toFixed(2)} MiB。`
            : `已瘦身 ${res.affectedNodes} 个执行节点，逻辑释放 ${(res.savedBytes / 1048576).toFixed(2)} MiB（可配合 VACUUM 回收文件空间）。`,
        };
      }
      if (input.action === "prune_audit") {
        const olderThanDays = input.olderThanDays ?? 14;
        const ev = store.audit.pruneAuditEvents({
          olderThanDays,
          ...(input.auditKinds ? { kinds: input.auditKinds } : {}),
          dryRun,
        });
        const req = store.audit.pruneApiRequests({ olderThanDays, dryRun });
        if (!dryRun) {
          store.data.invalidateStatusCache();
          store.data.recordAudit("data.optimize.audit", {
            olderThanDays,
            deletedEvents: ev.deleted,
            deletedRequests: req.deleted,
          });
        }
        const totalEst = ev.estimatedBytes + req.estimatedBytes;
        return {
          action: input.action,
          dryRun,
          affectedRecords: dryRun ? ev.matched + req.matched : ev.deleted + req.deleted,
          estimatedReclaimBytes: totalEst,
          reclaimedBytes: dryRun ? 0 : totalEst,
          summary: dryRun
            ? `预计可清理 ${ev.matched} 条审计事件和 ${req.matched} 条请求日志。`
            : `已清理 ${ev.deleted} 条审计事件和 ${req.deleted} 条请求日志。`,
        };
      }
      if (input.action === "archive_chat") {
        const beforeDate =
          input.beforeDate ??
          new Date(Date.now() - (input.olderThanDays ?? 30) * 24 * 3600_000)
            .toISOString()
            .slice(0, 10);
        if (dryRun) {
          const preview = store.coldChat.previewArchive(beforeDate);
          const estReclaim = Math.max(0, preview.totalRawBytes - preview.estimatedCompressedBytes);
          return {
            action: input.action,
            dryRun: true,
            affectedRecords: preview.totalRows,
            estimatedReclaimBytes: estReclaim,
            reclaimedBytes: 0,
            summary: `预计将 ${preview.days.length} 天共 ${preview.totalRows} 条消息无损压缩至冷盘（预计压缩后 ${(preview.estimatedCompressedBytes / 1024).toFixed(1)} KiB）。`,
          };
        }
        const result = store.coldChat.archiveBefore(beforeDate);
        store.data.invalidateStatusCache();
        store.data.recordAudit("data.optimize.archive_chat", {
          beforeDate,
          days: result.archivedDays.length,
          rows: result.archivedRows,
          rawBytes: result.rawBytes,
          compressedBytes: result.compressedBytes,
        });
        return {
          action: input.action,
          dryRun: false,
          affectedRecords: result.archivedRows,
          estimatedReclaimBytes: Math.max(0, result.rawBytes - result.compressedBytes),
          reclaimedBytes: Math.max(0, result.rawBytes - result.compressedBytes),
          summary: `已将 ${result.archivedDays.length} 天共 ${result.archivedRows} 条消息无损归档至冷盘（${(result.rawBytes / 1024).toFixed(1)} KiB → ${(result.compressedBytes / 1024).toFixed(1)} KiB）。`,
        };
      }
      if (input.action === "clean_inbound_events") {
        const res = store.data.cleanInboundEvents(input.olderThanDays ?? 7, dryRun);
        if (!dryRun) {
          store.data.recordAudit("data.optimize.events", {
            deleted: res.deleted,
            estimatedBytes: res.estimatedBytes,
          });
        }
        return {
          action: input.action,
          dryRun,
          affectedRecords: dryRun ? res.matched : res.deleted,
          estimatedReclaimBytes: res.estimatedBytes,
          reclaimedBytes: dryRun ? 0 : res.estimatedBytes,
          summary: dryRun
            ? `预计可清理 ${res.matched} 条过期入站原始帧（约 ${(res.estimatedBytes / 1024).toFixed(1)} KiB）。`
            : `已清理 ${res.deleted} 条过期入站原始帧（不影响 connectors.ack 水位）。`,
        };
      }
      if (dryRun) {
        const st = store.data.status();
        return {
          action: input.action,
          dryRun: true,
          affectedRecords: 0,
          estimatedReclaimBytes: st.freelistBytes,
          reclaimedBytes: 0,
          summary: `当前数据库空闲页约 ${(st.freelistBytes / 1048576).toFixed(2)} MiB，确认后将执行 VACUUM 收缩文件。`,
        };
      }
      const vac = store.data.vacuum();
      store.data.recordAudit("data.optimize.vacuum", vac);
      return {
        action: input.action,
        dryRun: false,
        affectedRecords: 0,
        estimatedReclaimBytes: vac.reclaimedBytes,
        reclaimedBytes: vac.reclaimedBytes,
        summary: `VACUUM 完成：${(vac.beforeBytes / 1048576).toFixed(2)} MiB → ${(vac.afterBytes / 1048576).toFixed(2)} MiB（回收 ${(vac.reclaimedBytes / 1048576).toFixed(2)} MiB）。`,
      };
    },
    dataOptimizeRequestSchema,
  );

  route(
    "POST",
    "/data/tables/clear",
    dataTableClearResultSchema,
    (request) => {
      const input = dataTableClearRequestSchema.parse(request.body);
      const dryRun = input.dryRun !== false;
      const res = store.data.clearTable(input.table, {
        dryRun,
        createBackup: input.createBackup,
      });
      if (!dryRun) {
        store.data.recordAudit("data.table.cleared", {
          table: input.table,
          deleted: res.affectedRecords,
          estimatedBytes: res.estimatedBytes,
          backupId: res.backup?.id ?? null,
        });
      }
      return {
        table: input.table,
        dryRun,
        affectedRecords: res.affectedRecords,
        estimatedBytes: res.estimatedBytes,
        warnings: res.warnings,
        backup: res.backup,
        summary: dryRun
          ? `预计清空表 ${input.table} 中的 ${res.affectedRecords.toLocaleString("zh-CN")} 条记录（约 ${(res.estimatedBytes / 1048576).toFixed(2)} MiB）。`
          : `已清空表 ${input.table}，共删除 ${res.affectedRecords.toLocaleString("zh-CN")} 条记录（可配合 VACUUM 回收文件空间）。`,
      };
    },
    dataTableClearRequestSchema,
  );
}
