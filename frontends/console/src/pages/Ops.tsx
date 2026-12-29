import { useCallback, useState } from "react";
import type {
  ApiClient,
  ClearableTable,
  DataOptimizeRequest,
  DataOptimizeResult,
  DataRecommendation,
  DataTableClearResult,
} from "@agent-platform/api-contracts";
import {
  ChevronDown,
  ChevronRight,
  HardDriveDownload,
  RefreshCw,
  ShieldAlert,
  Sparkles,
  Trash2,
} from "lucide-react";
import { Button } from "../components/ui/Button.js";
import { Dialog } from "../components/ui/Dialog.js";
import { ActionFeedback, PageHeader, Section } from "../components/Layout.js";
import { useResource } from "../hooks/useResource.js";
import { useAction } from "../hooks/useAction.js";

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 ** 2) {
    return `${(bytes / 1024).toLocaleString("zh-CN", { maximumFractionDigits: 1 })} KiB`;
  }
  if (bytes < 1024 ** 3) {
    return `${(bytes / 1024 ** 2).toLocaleString("zh-CN", { maximumFractionDigits: 2 })} MiB`;
  }
  return `${(bytes / 1024 ** 3).toLocaleString("zh-CN", { maximumFractionDigits: 2 })} GiB`;
}

const CLEARABLE_TABLES = new Set<string>([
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

export function Ops({ api }: { api: ApiClient }) {
  const status = useResource(
    useCallback(() => api.dataStatus(), [api]),
    15000,
  );
  const optimizeAction = useAction();
  const backupAction = useAction();
  const [expandedDomains, setExpandedDomains] = useState<Record<string, boolean>>({});
  const [tableDraft, setTableDraft] = useState<{
    table: ClearableTable;
    preview: DataTableClearResult;
  } | null>(null);
  const [tableBackup, setTableBackup] = useState(true);
  const [optimizeDraft, setOptimizeDraft] = useState<{
    title: string;
    request: Omit<DataOptimizeRequest, "dryRun">;
    preview: DataOptimizeResult;
  } | null>(null);

  const data = status.data;
  const files = data?.filesBreakdown;
  const cold = data?.coldArchive;
  const domains = data?.domains ?? [];
  const totalPayloadBytes = data?.totalPayloadBytes ?? 0;
  const totalDiskBytes =
    (data?.databaseBytes ?? 0) +
    (data?.walBytes ?? 0) +
    (files?.researchBytes ?? 0) +
    (files?.workspaceBytes ?? 0) +
    (files?.coldBytes ?? 0) +
    (files?.backupsBytes ?? 0);
  const recommendations = data?.recommendations ?? [];
  const dataMigrations = data?.dataMigrations ?? [];

  const diskParts = data
    ? [
        {
          id: "db",
          label: "SQLite 主库",
          bytes: data.databaseBytes,
          hint: `空闲页 ${formatBytes(data.freelistBytes ?? 0)}`,
        },
        {
          id: "wal",
          label: "WAL 日志",
          bytes: data.walBytes ?? 0,
          hint: "退出或 checkpoint 自动收缩",
        },
        {
          id: "workspace",
          label: "沙箱工作区",
          bytes: files?.workspaceBytes ?? 0,
          hint: ".data/workspace",
        },
        {
          id: "backups",
          label: "快照备份",
          bytes: files?.backupsBytes ?? 0,
          hint: `${data.backups.length} 份快照`,
        },
        {
          id: "research",
          label: "研究资料",
          bytes: files?.researchBytes ?? 0,
          hint: `${(files?.researchFiles ?? 0).toLocaleString("zh-CN")} 个本地文件`,
        },
        {
          id: "cold",
          label: "冷盘聊天归档",
          bytes: cold?.compressedBytes ?? files?.coldBytes ?? 0,
          hint:
            cold && cold.chunks > 0
              ? `${cold.chunks} 天 · ${cold.totalRows.toLocaleString("zh-CN")} 条${cold.compressionRatio ? ` · ${cold.compressionRatio}×` : ""}`
              : "暂无冷盘分片",
        },
      ]
    : [];

  const sortedDomains = [...domains].sort((a, b) => (b.bytes ?? 0) - (a.bytes ?? 0));

  const toggleDomainDetail = (domain: string) => {
    setExpandedDomains((prev) => ({ ...prev, [domain]: !prev[domain] }));
  };

  const openOptimizePreview = async (
    title: string,
    request: Omit<DataOptimizeRequest, "dryRun">,
  ) => {
    optimizeAction.reset();
    const res = await optimizeAction.execute(
      () => api.optimizeData({ ...request, dryRun: true }),
      "",
    );
    if (res.ok) setOptimizeDraft({ title, request, preview: res.value });
  };

  const handlePreviewOptimize = async (rec: DataRecommendation) => {
    await openOptimizePreview(rec.title, { action: rec.action });
  };

  const handleApplyOptimize = async () => {
    if (!optimizeDraft) return;
    const { title, request } = optimizeDraft;
    const res = await optimizeAction.execute(
      () => api.optimizeData({ ...request, dryRun: false }),
      `${title} 已完成。`,
    );
    if (res.ok) {
      setOptimizeDraft(null);
      status.refresh();
    }
  };

  const handleQuickBackup = async () => {
    backupAction.reset();
    const res = await backupAction.execute(
      () => api.createDataBackup({ label: "ops-manual" }),
      "已创建在线一致性快照。",
    );
    if (res.ok) status.refresh();
  };

  const handlePreviewClearTable = async (table: ClearableTable) => {
    optimizeAction.reset();
    setTableBackup(true);
    const res = await optimizeAction.execute(
      () => api.clearTableData({ table, dryRun: true, createBackup: false }),
      "",
    );
    if (res.ok) setTableDraft({ table, preview: res.value });
  };

  const handleApplyClearTable = async () => {
    if (!tableDraft) return;
    const { table } = tableDraft;
    const res = await optimizeAction.execute(
      () => api.clearTableData({ table, dryRun: false, createBackup: tableBackup }),
      `已清空表 ${table}。`,
    );
    if (res.ok) {
      setTableDraft(null);
      status.refresh();
    }
  };

  return (
    <div className="stack">
      <PageHeader
        title="运维"
        description="查看数据库、WAL、冷盘归档与本地目录的真实磁盘占用，并按细明执行瘦身、归档、清理与备份。"
        action={
          <div className="row">
            <Button
              disabled={backupAction.pending}
              loading={backupAction.pending}
              onClick={() => void handleQuickBackup()}
            >
              <HardDriveDownload size={14} strokeWidth={1.75} aria-hidden="true" />
              创建快照
            </Button>
            <Button onClick={() => status.refresh()}>
              <RefreshCw size={14} strokeWidth={1.75} aria-hidden="true" />
              刷新
            </Button>
          </div>
        }
      />

      <ActionFeedback error={backupAction.error} success={backupAction.success} />

      {status.loading && !data ? (
        <Section title="真实磁盘占用">
          <div className="surface-body">
            <p className="caption">正在读取磁盘与表体积…</p>
          </div>
        </Section>
      ) : status.error ? (
        <ActionFeedback error={status.error} success={null} />
      ) : data ? (
        <>
          <Section
            title="真实磁盘占用总览"
            description={`Schema v${data.schemaVersion} · 合计磁盘 ${formatBytes(totalDiskBytes)} · 主库逻辑负载 ${formatBytes(totalPayloadBytes)}`}
          >
            <div className="surface-body compact-stack">
              <div className="data-disk-grid">
                {diskParts.map((part) => {
                  const share = totalDiskBytes > 0 ? (part.bytes / totalDiskBytes) * 100 : 0;
                  return (
                    <div key={part.id} className="data-disk-card">
                      <span className="caption">{part.label}</span>
                      <span className="data-disk-value numeric">{formatBytes(part.bytes)}</span>
                      <div className="data-bar-track" aria-hidden="true">
                        <div
                          className="data-bar-fill"
                          style={{ width: `${Math.min(100, share)}%` }}
                        />
                      </div>
                      <span className="caption numeric">
                        {totalDiskBytes > 0 ? `${share.toFixed(1)}% · ` : ""}
                        {part.hint}
                      </span>
                    </div>
                  );
                })}
              </div>

              <div className="data-toolbar">
                <Button
                  disabled={optimizeAction.pending}
                  onClick={() =>
                    void openOptimizePreview("瘦身旧执行记录（3 天前）", {
                      action: "compact_executions",
                      olderThanDays: 3,
                      executionMode: "slim_tool_output",
                    })
                  }
                >
                  <Sparkles size={14} strokeWidth={1.75} aria-hidden="true" />
                  瘦身执行记录
                </Button>
                <Button
                  disabled={optimizeAction.pending}
                  onClick={() =>
                    void openOptimizePreview("清理历史审计与请求日志（14 天前）", {
                      action: "prune_audit",
                      olderThanDays: 14,
                    })
                  }
                >
                  清理旧审计日志
                </Button>
                <Button
                  disabled={optimizeAction.pending}
                  onClick={() =>
                    void openOptimizePreview("归档较早聊天记录至冷盘（30 天前）", {
                      action: "archive_chat",
                      olderThanDays: 30,
                    })
                  }
                >
                  归档聊天到冷盘
                </Button>
                <Button
                  disabled={optimizeAction.pending}
                  onClick={() =>
                    void openOptimizePreview("清理冗余入站事件（7 天前）", {
                      action: "clean_inbound_events",
                      olderThanDays: 7,
                    })
                  }
                >
                  清理旧 events
                </Button>
                <Button
                  disabled={optimizeAction.pending}
                  onClick={() =>
                    void openOptimizePreview("VACUUM 回收空闲页", {
                      action: "vacuum",
                    })
                  }
                >
                  VACUUM 回收
                </Button>
              </div>

              {dataMigrations.length > 0 && (
                <p className="caption numeric">
                  后台迁移任务：
                  {dataMigrations
                    .map((m) => `${m.id}（${m.status} ${m.processedRows}/${m.totalRows}）`)
                    .join(" · ")}
                </p>
              )}
            </div>
          </Section>

          <Section
            title="数据库分域与表细明"
            description="点击任意数据域展开查看单表记录数、字节数与占比；可前往「控制台设置 → 数据与备份」执行按域导出、导入与恢复。"
          >
            <div className="surface-body compact-stack">
              <ul className="data-domain-list" aria-label="数据库分域占比">
                {sortedDomains.map((item) => {
                  const bytes = item.bytes ?? 0;
                  const share =
                    totalPayloadBytes > 0 ? Math.min(100, (bytes / totalPayloadBytes) * 100) : 0;
                  const isExpanded = Boolean(expandedDomains[item.domain]);
                  const tables = Object.entries(item.tableBytes ?? {})
                    .sort((a, b) => b[1] - a[1])
                    .map(([name, tableByte]) => ({
                      name,
                      bytes: tableByte,
                      rows: item.tables[name] ?? 0,
                      tableShare: bytes > 0 ? (tableByte / bytes) * 100 : 0,
                    }));
                  return (
                    <li key={item.domain} className="data-domain-row">
                      <button
                        type="button"
                        className="data-domain-toggle"
                        aria-expanded={isExpanded}
                        onClick={() => toggleDomainDetail(item.domain)}
                      >
                        {isExpanded ? (
                          <ChevronDown size={15} strokeWidth={1.75} aria-hidden="true" />
                        ) : (
                          <ChevronRight size={15} strokeWidth={1.75} aria-hidden="true" />
                        )}
                        <span className="data-domain-meta" style={{ flex: 1 }}>
                          <span className="data-domain-header">
                            <span className="data-domain-title">
                              <span>{item.label}</span>
                              <span className="data-tag numeric">v{item.version}</span>
                              {item.protected && (
                                <span className="data-tag data-tag--protected">受保护</span>
                              )}
                            </span>
                            <span className="data-domain-size numeric">
                              {formatBytes(bytes)}
                              {totalPayloadBytes > 0 ? `（${share.toFixed(1)}%）` : ""}
                            </span>
                          </span>
                          <div className="data-bar-track" aria-hidden="true">
                            <div className="data-bar-fill" style={{ width: `${share}%` }} />
                          </div>
                          <span className="caption numeric">
                            {item.records.toLocaleString("zh-CN")} 条记录 · {tables.length} 张表
                            {item.files !== undefined
                              ? ` · ${item.files} 个本地文件（${formatBytes(item.fileBytes ?? 0)}）`
                              : ""}
                          </span>
                        </span>
                      </button>

                      {isExpanded && (
                        <div className="data-table-detail">
                          {tables.map((t) => {
                            const canClear = CLEARABLE_TABLES.has(t.name);
                            return (
                              <div key={t.name} className="data-table-detail-row">
                                <span className="audit-mono">{t.name}</span>
                                <span className="row" style={{ gap: "var(--space-2)" }}>
                                  <span className="caption numeric">
                                    {t.rows.toLocaleString("zh-CN")} 条 · {formatBytes(t.bytes)}（
                                    {t.tableShare.toFixed(1)}%）
                                  </span>
                                  {canClear ? (
                                    <Button
                                      variant="ghost"
                                      disabled={optimizeAction.pending || t.rows === 0}
                                      onClick={() =>
                                        void handlePreviewClearTable(t.name as ClearableTable)
                                      }
                                    >
                                      <Trash2 size={13} strokeWidth={1.75} aria-hidden="true" />
                                      清空
                                    </Button>
                                  ) : (
                                    <span className="data-tag data-tag--protected">受保护</span>
                                  )}
                                </span>
                              </div>
                            );
                          })}
                        </div>
                      )}
                    </li>
                  );
                })}
              </ul>
            </div>
          </Section>

          <Section
            title="建议清理与瘦身"
            description="基于真实表体积自动生成；执行前会预览影响范围并要求二次确认，不删除聊天与记忆本体。"
          >
            <div className="surface-body compact-stack">
              {recommendations.length === 0 ? (
                <p className="caption">当前磁盘状态健康，暂无需要优先清理的冗余数据。</p>
              ) : (
                <ul className="data-rec-list" aria-label="清理建议列表">
                  {recommendations.map((rec) => (
                    <li key={rec.id} className="data-rec-row">
                      <div className="data-rec-meta">
                        <span className="data-domain-title">
                          <span>{rec.title}</span>
                          <span
                            className={`data-tag ${
                              rec.severity === "high"
                                ? "data-tag--high"
                                : rec.severity === "warning"
                                  ? "data-tag--warning"
                                  : ""
                            }`}
                          >
                            约释放 {formatBytes(rec.estimatedReclaimBytes)}
                          </span>
                        </span>
                        <span className="caption">{rec.reason}</span>
                      </div>
                      <Button
                        disabled={optimizeAction.pending}
                        onClick={() => void handlePreviewOptimize(rec)}
                      >
                        预览
                      </Button>
                    </li>
                  ))}
                </ul>
              )}
              <ActionFeedback error={optimizeAction.error} success={optimizeAction.success} />
            </div>
          </Section>
        </>
      ) : null}

      <Dialog
        open={tableDraft !== null}
        title={tableDraft ? `清空表 ${tableDraft.table}？` : "清空单表"}
        description={tableDraft?.preview.summary ?? ""}
        onClose={() => setTableDraft(null)}
      >
        {tableDraft && (
          <div className="compact-stack">
            {tableDraft.preview.warnings.length > 0 && (
              <div className="data-warning-box" role="note">
                <ShieldAlert size={16} strokeWidth={1.75} aria-hidden="true" />
                <ul>
                  {tableDraft.preview.warnings.map((w) => (
                    <li key={w}>{w}</li>
                  ))}
                </ul>
              </div>
            )}
            <label className="data-inline-check">
              <input
                type="checkbox"
                checked={tableBackup}
                onChange={(event) => setTableBackup(event.target.checked)}
              />
              <span>清空前自动创建一致性快照备份（推荐）</span>
            </label>
            <div className="form-actions">
              <Button data-dialog-initial-focus onClick={() => setTableDraft(null)}>
                取消
              </Button>
              <Button
                variant="danger"
                loading={optimizeAction.pending}
                onClick={() => void handleApplyClearTable()}
              >
                确认清空
              </Button>
            </div>
          </div>
        )}
      </Dialog>

      <Dialog
        open={optimizeDraft !== null}
        title={optimizeDraft?.title ?? "确认执行优化"}
        description={optimizeDraft?.preview.summary ?? ""}
        onClose={() => setOptimizeDraft(null)}
      >
        {optimizeDraft && (
          <div className="compact-stack">
            <p className="caption numeric">
              涉及记录：{optimizeDraft.preview.affectedRecords.toLocaleString("zh-CN")} 条 ·
              预计释放：
              {formatBytes(optimizeDraft.preview.estimatedReclaimBytes)}
            </p>
            <div className="form-actions">
              <Button data-dialog-initial-focus onClick={() => setOptimizeDraft(null)}>
                取消
              </Button>
              <Button
                variant="primary"
                loading={optimizeAction.pending}
                onClick={() => void handleApplyOptimize()}
              >
                确认执行
              </Button>
            </div>
          </div>
        )}
      </Dialog>
    </div>
  );
}
