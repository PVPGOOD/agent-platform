import { z } from "zod";
import type { ToolContext } from "@agent-platform/tools";
import type { ControlRuntime } from "./types.js";

export const dataBreakdownInput = z.strictObject({
  scope: z.enum(["executions", "audit", "settings", "chat_days"]),
  limit: z.number().int().min(1).max(60).optional().default(20),
});

export const compactExecutionsInput = z.strictObject({
  olderThanDays: z.number().int().min(0).max(3650).optional().default(3),
  mode: z
    .enum(["drop_llm_request", "slim_tool_output", "prune_all"])
    .optional()
    .default("slim_tool_output"),
  dryRun: z.boolean().optional().default(true),
});

export const pruneAuditInput = z.strictObject({
  olderThanDays: z.number().int().min(0).max(3650).optional().default(14),
  kinds: z.array(z.string().trim().min(1).max(64)).max(24).optional(),
  includeApiRequests: z.boolean().optional().default(true),
  dryRun: z.boolean().optional().default(true),
});

export const archiveChatInput = z.strictObject({
  beforeDate: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/)
    .describe("归档此日期之前的消息（YYYY-MM-DD，Asia/Shanghai）"),
  conversationKey: z.string().trim().min(1).max(256).optional(),
  dryRun: z.boolean().optional().default(true),
});

export const backupCreateInput = z.strictObject({
  label: z
    .string()
    .trim()
    .min(1)
    .max(48)
    .regex(/^[a-zA-Z0-9._-]+$/)
    .optional(),
});

function formatMiB(bytes: number): string {
  return `${(bytes / 1048576).toFixed(2)} MiB`;
}

export function dataOverview(rt: ControlRuntime) {
  const status = rt.store.data.status({ bypassCache: true });
  return {
    schemaVersion: status.schemaVersion,
    databaseBytes: status.databaseBytes,
    databaseMiB: formatMiB(status.databaseBytes),
    walBytes: status.walBytes,
    freelistBytes: status.freelistBytes,
    totalPayloadBytes: status.totalPayloadBytes,
    filesBreakdown: status.filesBreakdown,
    coldArchive: status.coldArchive,
    domains: status.domains.map((d) => ({
      domain: d.domain,
      label: d.label,
      protected: d.protected,
      records: d.records,
      bytes: d.bytes,
      sharePercent:
        status.totalPayloadBytes > 0
          ? Number(((d.bytes / status.totalPayloadBytes) * 100).toFixed(1))
          : 0,
      tables: d.tables,
      tableBytes: d.tableBytes,
      ...(d.files !== undefined ? { files: d.files, fileBytes: d.fileBytes } : {}),
    })),
    recommendations: status.recommendations,
    dataMigrations: status.dataMigrations,
    backupsCount: status.backups.length,
    latestBackup: status.backups[0] ?? null,
  };
}

export function dataBreakdown(rt: ControlRuntime, input: z.infer<typeof dataBreakdownInput>) {
  if (input.scope === "executions") {
    return { scope: input.scope, ...rt.store.executions.breakdown() };
  }
  if (input.scope === "audit") {
    return {
      scope: input.scope,
      eventsByKind: rt.store.audit.auditEventsBreakdown().slice(0, input.limit),
    };
  }
  if (input.scope === "settings") {
    // Strictly returns key names, categories, and byte sizes — never config values or secrets.
    return {
      scope: input.scope,
      keys: rt.store.data.settingsBreakdown().slice(0, input.limit),
    };
  }
  return {
    scope: input.scope,
    days: rt.store.data.chatDaysBreakdown(input.limit),
  };
}

export function dataCompactExecutions(
  rt: ControlRuntime,
  input: z.infer<typeof compactExecutionsInput>,
  ctx: ToolContext,
) {
  const preview = rt.store.executions.compactOldNodes({
    olderThanDays: input.olderThanDays,
    mode: input.mode,
    dryRun: true,
  });
  if (input.dryRun || preview.matchedNodes === 0) {
    return {
      dryRun: true,
      ...preview,
      message:
        preview.matchedNodes === 0
          ? "没有符合条件的旧执行节点可瘦身。"
          : `预计可瘦身 ${preview.matchedNodes} 个执行节点，释放约 ${formatMiB(preview.estimatedSavedBytes)}（传 dryRun=false 发起确认）。`,
    };
  }
  return rt.propose(
    ctx,
    `要瘦身 ${input.olderThanDays} 天前的执行记录吗？（模式：${input.mode}，共 ${preview.matchedNodes} 个节点，预计逻辑释放 ${formatMiB(preview.estimatedSavedBytes)}；聊天记录与记忆完全不受影响）`,
    () => {
      const done = rt.store.executions.compactOldNodes({
        olderThanDays: input.olderThanDays,
        mode: input.mode,
        dryRun: false,
      });
      rt.store.data.invalidateStatusCache();
      rt.store.data.recordAudit("data.agent.compact_executions", {
        mode: done.mode,
        olderThanDays: done.olderThanDays,
        affectedNodes: done.affectedNodes,
        savedBytes: done.savedBytes,
      });
      return `已瘦身 ${done.affectedNodes} 个执行节点，逻辑释放 ${formatMiB(done.savedBytes)}。如需立即缩小主库文件，可再执行 platform_data_vacuum。`;
    },
    "owner",
  );
}

export function dataPruneAudit(
  rt: ControlRuntime,
  input: z.infer<typeof pruneAuditInput>,
  ctx: ToolContext,
) {
  const evPreview = rt.store.audit.pruneAuditEvents({
    olderThanDays: input.olderThanDays,
    ...(input.kinds ? { kinds: input.kinds } : {}),
    dryRun: true,
  });
  const reqPreview = input.includeApiRequests
    ? rt.store.audit.pruneApiRequests({ olderThanDays: input.olderThanDays, dryRun: true })
    : { matched: 0, deleted: 0, estimatedBytes: 0, cutoffIso: evPreview.cutoffIso };
  const totalMatched = evPreview.matched + reqPreview.matched;
  const totalBytes = evPreview.estimatedBytes + reqPreview.estimatedBytes;
  if (input.dryRun || totalMatched === 0) {
    return {
      dryRun: true,
      olderThanDays: input.olderThanDays,
      auditEventsMatched: evPreview.matched,
      apiRequestsMatched: reqPreview.matched,
      estimatedReclaimBytes: totalBytes,
      message:
        totalMatched === 0
          ? "没有符合条件的旧审计/请求日志可清理。"
          : `预计清理 ${evPreview.matched} 条审计事件和 ${reqPreview.matched} 条接口请求日志（约 ${formatMiB(totalBytes)}）。`,
    };
  }
  return rt.propose(
    ctx,
    `要清理 ${input.olderThanDays} 天前的 ${evPreview.matched} 条审计事件和 ${reqPreview.matched} 条接口请求日志吗？（预计释放 ${formatMiB(totalBytes)}）`,
    () => {
      const evDone = rt.store.audit.pruneAuditEvents({
        olderThanDays: input.olderThanDays,
        ...(input.kinds ? { kinds: input.kinds } : {}),
        dryRun: false,
      });
      const reqDone = input.includeApiRequests
        ? rt.store.audit.pruneApiRequests({ olderThanDays: input.olderThanDays, dryRun: false })
        : { deleted: 0 };
      rt.store.data.invalidateStatusCache();
      rt.store.data.recordAudit("data.agent.prune_audit", {
        olderThanDays: input.olderThanDays,
        deletedEvents: evDone.deleted,
        deletedRequests: reqDone.deleted,
      });
      return `已清理 ${evDone.deleted} 条审计事件和 ${reqDone.deleted} 条接口请求日志。`;
    },
    "owner",
  );
}

export function dataArchiveChat(
  rt: ControlRuntime,
  input: z.infer<typeof archiveChatInput>,
  ctx: ToolContext,
) {
  const preview = rt.store.coldChat.previewArchive(input.beforeDate, input.conversationKey);
  if (input.dryRun || preview.totalRows === 0) {
    return {
      dryRun: true,
      ...preview,
      message:
        preview.totalRows === 0
          ? `${input.beforeDate} 之前没有待归档的热消息。`
          : `预计将 ${preview.days.length} 天共 ${preview.totalRows} 条消息无损压缩至冷盘（${(preview.totalRawBytes / 1024).toFixed(1)} KiB → 约 ${(preview.estimatedCompressedBytes / 1024).toFixed(1)} KiB，外键不断裂）。`,
    };
  }
  return rt.propose(
    ctx,
    `要将 ${input.beforeDate} 之前的 ${preview.totalRows} 条消息（${preview.days.length} 天）无损压缩至冷盘吗？原主键与记忆证据引用将完整保留，查询时自动回读。`,
    () => {
      const result = rt.store.coldChat.archiveBefore(input.beforeDate, input.conversationKey);
      rt.store.data.invalidateStatusCache();
      rt.store.data.recordAudit("data.agent.archive_chat", {
        beforeDate: input.beforeDate,
        days: result.archivedDays.length,
        rows: result.archivedRows,
        rawBytes: result.rawBytes,
        compressedBytes: result.compressedBytes,
      });
      return `已将 ${result.archivedDays.length} 天共 ${result.archivedRows} 条消息无损归档至冷盘（${(result.rawBytes / 1024).toFixed(1)} KiB → ${(result.compressedBytes / 1024).toFixed(1)} KiB）。`;
    },
    "owner",
  );
}

export function dataBackupCreate(
  rt: ControlRuntime,
  input: z.infer<typeof backupCreateInput>,
  ctx: ToolContext,
) {
  const label = input.label ?? "agent-snapshot";
  return rt.propose(
    ctx,
    `要立即创建一份在线一致性数据库快照吗？（标签：${label}）`,
    () => {
      const backup = rt.store.data.createBackup(label);
      rt.store.data.recordAudit("data.backup.created", {
        id: backup.id,
        bytes: backup.bytes,
        label: backup.label ?? null,
        via: "agent",
      });
      return `已创建快照 ${backup.fileName}（${formatMiB(backup.bytes)}）。`;
    },
    "owner",
  );
}

export function dataVacuum(rt: ControlRuntime, ctx: ToolContext) {
  const status = rt.store.data.status({ bypassCache: true });
  return rt.propose(
    ctx,
    `要执行 SQLite VACUUM 回收磁盘空闲页吗？（当前主库 ${formatMiB(status.databaseBytes)}，空闲页 ${formatMiB(status.freelistBytes)}）`,
    () => {
      const res = rt.store.data.vacuum();
      rt.store.data.recordAudit("data.agent.vacuum", res);
      return `VACUUM 完成：${formatMiB(res.beforeBytes)} → ${formatMiB(res.afterBytes)}（回收 ${formatMiB(res.reclaimedBytes)}）。`;
    },
    "owner",
  );
}
