import { useCallback, useRef, useState, type ChangeEvent } from "react";
import {
  ApiError,
  dataExportBundleSchema,
  type ApiClient,
  type DataBackupInfo,
  type DataDomain,
  type DataImportMode,
  type DataImportResult,
  type DataResetPreview,
} from "@agent-platform/api-contracts";
import {
  ChevronDown,
  ChevronRight,
  Download,
  HardDriveDownload,
  RotateCcw,
  ShieldAlert,
  Trash2,
  Upload,
} from "lucide-react";
import { Button } from "../../components/ui/Button.js";
import { Dialog } from "../../components/ui/Dialog.js";
import { Input } from "../../components/ui/Fields.js";
import { ActionFeedback, Section } from "../../components/Layout.js";
import { useResource } from "../../hooks/useResource.js";
import { useAction } from "../../hooks/useAction.js";
import { ImportConfirmDialog } from "./data/ImportConfirmDialog.js";
import { TransferStatusCards } from "./data/TransferStatusCards.js";
import {
  CHUNK_DOMAIN_THRESHOLD_BYTES,
  DEFAULT_SELECTED,
  DOMAIN_ORDER,
  HIGH_VALUE_DOMAINS,
  IMPORT_DOMAIN_ORDER,
  LOW_VALUE_DOMAINS,
  estimateBundleBytes,
  formatBytes,
  gzipCompress,
  readMaybeGzipText,
  triggerDownload,
  type ExportState,
  type ImportDraft,
  type ImportState,
} from "./data/transfer-helpers.js";

export function DataManagement({ api }: { api: ApiClient }) {
  const status = useResource(
    useCallback(() => api.dataStatus(), [api]),
    10000,
  );
  const [selected, setSelected] = useState<DataDomain[]>([...DEFAULT_SELECTED]);
  const [showLowValue, setShowLowValue] = useState(false);
  const [backupLabel, setBackupLabel] = useState("");
  const [preview, setPreview] = useState<DataResetPreview | null>(null);
  const [autoBackup, setAutoBackup] = useState(true);
  const [confirmProtected, setConfirmProtected] = useState(false);
  const [includeSecrets, setIncludeSecrets] = useState(true);
  const [compressExport, setCompressExport] = useState(true);
  const [exportStartDate, setExportStartDate] = useState("");
  const [exportEndDate, setExportEndDate] = useState("");
  const [exportIncludeCold, setExportIncludeCold] = useState(true);
  const [restoreTarget, setRestoreTarget] = useState<DataBackupInfo | null>(null);
  const [exportState, setExportState] = useState<ExportState>({ phase: "idle" });
  const [importState, setImportState] = useState<ImportState>({ phase: "idle" });
  const [importDraft, setImportDraft] = useState<ImportDraft | null>(null);
  const [importMode, setImportMode] = useState<DataImportMode>("merge");
  const [importBackup, setImportBackup] = useState(true);
  const [importConfirmProtected, setImportConfirmProtected] = useState(false);
  const [undoOpen, setUndoOpen] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const mainAction = useAction();
  const backupAction = useAction();

  const data = status.data;
  const domains = data?.domains ?? [];
  const backups = data?.backups ?? [];
  const selectedSet = new Set(selected);
  const transferBusy =
    exportState.phase === "exporting" ||
    exportState.phase === "compressing" ||
    importState.phase === "reading" ||
    importState.phase === "compressing" ||
    importState.phase === "uploading" ||
    importState.phase === "applying";

  const labelForDomain = (domain: DataDomain) =>
    domains.find((item) => item.domain === domain)?.label ?? domain;

  const toggleDomain = (domain: DataDomain) => {
    setSelected((prev) =>
      prev.includes(domain) ? prev.filter((item) => item !== domain) : [...prev, domain],
    );
    mainAction.reset();
  };

  const handleExport = async () => {
    if (selected.length === 0 || transferBusy) return;
    mainAction.reset();
    setExportState({ phase: "exporting", receivedBytes: 0, totalBytes: null });
    try {
      const bundle = await api.exportDataBundleWithProgress(
        {
          domains: selected,
          includeSecrets,
          ...(exportStartDate.trim() ? { startDate: exportStartDate.trim() } : {}),
          ...(exportEndDate.trim() ? { endDate: exportEndDate.trim() } : {}),
          includeCold: exportIncludeCold,
        },
        ({ receivedBytes, totalBytes }) => {
          setExportState({ phase: "exporting", receivedBytes, totalBytes });
        },
      );
      const rawBytes = new TextEncoder().encode(JSON.stringify(bundle));
      const stamp = new Date().toISOString().replace(/[-:]/g, "").slice(0, 15) + "Z";
      let fileName = `agent-platform-bundle-${stamp}.json`;
      let finalBlob = new Blob([rawBytes as unknown as BlobPart], { type: "application/json" });
      let compressed = false;

      if (compressExport) {
        setExportState({ phase: "compressing", rawBytes: rawBytes.byteLength });
        const gz = await gzipCompress(rawBytes);
        if (gz && gz.byteLength < rawBytes.byteLength) {
          fileName = `agent-platform-bundle-${stamp}.json.gz`;
          finalBlob = new Blob([gz as unknown as BlobPart], { type: "application/gzip" });
          compressed = true;
        }
      }

      triggerDownload(fileName, finalBlob);
      setExportState({
        phase: "done",
        fileName,
        rawBytes: rawBytes.byteLength,
        finalBytes: finalBlob.size,
        compressed,
        domainCount: selected.length,
        finishedAt: new Date().toISOString(),
      });
    } catch (error) {
      setExportState({
        phase: "failed",
        error: error instanceof Error ? error.message : String(error),
      });
    }
  };

  const handleImportFile = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;
    mainAction.reset();
    setImportState({ phase: "reading", fileName: file.name });
    try {
      const { text, compressed } = await readMaybeGzipText(file);
      const parsedJson: unknown = JSON.parse(text);
      const parsed = dataExportBundleSchema.safeParse(parsedJson);
      if (!parsed.success) {
        setImportState({
          phase: "failed",
          fileName: file.name,
          error: "无效的数据包格式，请选择 agent-platform-bundle/v1 的 .json 或 .json.gz 文件。",
        });
        return;
      }
      const validDomains = (
        ["config", "identities", "memory", "knowledge", "chat", "usage", "audit"] as const
      ).filter((d) => Boolean(parsed.data.domains[d]));
      if (!validDomains.length) {
        setImportState({
          phase: "failed",
          fileName: file.name,
          error: "数据包内不包含任何可导入的数据域。",
        });
        return;
      }
      setImportMode("merge");
      setImportBackup(true);
      setImportConfirmProtected(false);
      setImportDraft({
        fileName: file.name,
        fileBytes: file.size,
        compressedInput: compressed,
        bundle: parsed.data,
        domains: validDomains,
        selected: [...validDomains],
      });
      setImportState({ phase: "preview_ready", fileName: file.name });
    } catch (error) {
      setImportState({
        phase: "failed",
        fileName: file.name,
        error:
          error instanceof Error ? `文件读取或解压失败：${error.message}` : "无法解析数据包文件。",
      });
    }
  };

  const toggleImportDomain = (domain: DataDomain) => {
    setImportDraft((prev) => {
      if (!prev) return null;
      const next = prev.selected.includes(domain)
        ? prev.selected.filter((item) => item !== domain)
        : [...prev.selected, domain];
      return { ...prev, selected: next };
    });
  };

  const handleApplyImport = async () => {
    if (!importDraft || !importDraft.selected.length) return;
    const target = importDraft;
    setImportDraft(null);
    const orderedSelected = IMPORT_DOMAIN_ORDER.filter((domain) =>
      target.selected.includes(domain),
    );
    const totalRawBytes = estimateBundleBytes(target.bundle, orderedSelected);
    const batches: DataDomain[][] =
      orderedSelected.length > 1 && totalRawBytes > CHUNK_DOMAIN_THRESHOLD_BYTES
        ? orderedSelected.map((domain) => [domain])
        : [orderedSelected];

    const aggregate: DataImportResult = {
      domains: [],
      mode: importMode,
      importedRecords: 0,
      byDomain: {},
      backup: null,
      warnings: [],
    };
    const seenWarnings = new Set<string>();

    try {
      for (let i = 0; i < batches.length; i++) {
        const batchDomains = batches[i]!;
        const batchLabel = batchDomains.map(labelForDomain).join("、");
        const subsetDomains: Record<string, Record<string, Array<Record<string, unknown>>>> = {};
        const subsetChecksums: Record<string, string> = {};
        for (const domain of batchDomains) {
          const tables = target.bundle.domains[domain];
          if (tables) subsetDomains[domain] = tables;
          for (const [k, v] of Object.entries(target.bundle.checksums)) {
            if (k.startsWith(`${domain}/`)) subsetChecksums[k] = v;
          }
        }
        const batchBundle = {
          ...target.bundle,
          domains: subsetDomains,
          checksums: subsetChecksums,
        };
        const res = await api.importDataBundleWithProgress(
          {
            bundle: batchBundle,
            domains: batchDomains,
            mode: importMode,
            createBackup: i === 0 ? importBackup : false,
            confirmProtected: importConfirmProtected,
          },
          {
            gzip: true,
            onProgress: (info) => {
              setImportState({
                phase: info.phase,
                fileName: target.fileName,
                loaded: info.loaded,
                total: info.total,
                rawBytes: info.rawBytes,
                wireBytes: info.wireBytes,
                batchIndex: i + 1,
                batchTotal: batches.length,
                batchLabel,
              });
            },
          },
        );
        aggregate.domains.push(...res.domains);
        aggregate.importedRecords += res.importedRecords;
        Object.assign(aggregate.byDomain, res.byDomain);
        if (i === 0 && res.backup) aggregate.backup = res.backup;
        for (const w of res.warnings) {
          if (!seenWarnings.has(w)) {
            seenWarnings.add(w);
            aggregate.warnings.push(w);
          }
        }
      }
      setImportState({
        phase: "applied",
        fileName: target.fileName,
        result: aggregate,
        finishedAt: new Date().toISOString(),
      });
      status.refresh();
    } catch (error) {
      const message =
        error instanceof ApiError
          ? error.message
          : error instanceof Error
            ? error.message
            : String(error);
      const partialNote =
        aggregate.importedRecords > 0
          ? `（前序批次已写入 ${aggregate.importedRecords} 条${aggregate.backup ? `，可从快照 ${aggregate.backup.fileName} 恢复` : ""}）`
          : "";
      setImportState({
        phase: "failed",
        fileName: target.fileName,
        error: `${message}${partialNote}`,
      });
    }
  };

  const handleUndoLastImport = async () => {
    if (importState.phase !== "applied" || !importState.result.backup) return;
    const backup = importState.result.backup;
    const fileName = importState.fileName;
    const res = await backupAction.execute(
      () => api.restoreDataBackup(backup.id),
      `已撤销本次导入并恢复至 ${backup.fileName}。`,
    );
    if (res.ok) {
      setUndoOpen(false);
      setImportState({
        phase: "rolled_back",
        fileName,
        backupFileName: backup.fileName,
        finishedAt: new Date().toISOString(),
      });
      status.refresh();
    }
  };

  const handleOpenResetPreview = async () => {
    if (selected.length === 0) return;
    setConfirmProtected(false);
    setAutoBackup(true);
    const result = await mainAction.execute(() => api.previewDataReset({ domains: selected }), "");
    if (result.ok) setPreview(result.value);
  };

  const handleApplyReset = async () => {
    if (!preview) return;
    const result = await mainAction.execute(
      () =>
        api.applyDataReset({
          domains: preview.domains,
          createBackup: autoBackup,
          confirmProtected,
        }),
      "已按所选范围完成清理。",
    );
    if (result.ok) {
      setPreview(null);
      status.refresh();
    }
  };

  const handleCreateBackup = async () => {
    const label = backupLabel.trim() || undefined;
    const result = await backupAction.execute(
      () => api.createDataBackup(label ? { label } : {}),
      "已创建热备份快照。",
    );
    if (result.ok) {
      setBackupLabel("");
      status.refresh();
    }
  };

  const handleRestore = async () => {
    if (!restoreTarget) return;
    const result = await backupAction.execute(
      () => api.restoreDataBackup(restoreTarget.id),
      `已恢复快照 ${restoreTarget.fileName}（恢复前已自动备份）。`,
    );
    if (result.ok) {
      setRestoreTarget(null);
      status.refresh();
    }
  };

  const totalPayloadBytes = data?.totalPayloadBytes ?? 0;
  const orderIndex = new Map(DOMAIN_ORDER.map((domain, idx) => [domain, idx]));
  const orderedDomains = [...domains].sort(
    (a, b) => (orderIndex.get(a.domain) ?? 99) - (orderIndex.get(b.domain) ?? 99),
  );
  const highValueList = orderedDomains.filter((d) => HIGH_VALUE_DOMAINS.includes(d.domain));
  const lowValueList = orderedDomains.filter((d) => !HIGH_VALUE_DOMAINS.includes(d.domain));
  const selectedDomains = orderedDomains.filter((d) => selectedSet.has(d.domain));
  const selectedRecords = selectedDomains.reduce((sum, d) => sum + d.records, 0);
  const selectedBytes = selectedDomains.reduce((sum, d) => sum + (d.bytes ?? 0), 0);
  const lowValueBytes = lowValueList.reduce((sum, d) => sum + (d.bytes ?? 0), 0);
  const lowValueSelectedCount = lowValueList.filter((d) => selectedSet.has(d.domain)).length;

  const renderDomainRow = (item: (typeof domains)[number]) => {
    const checked = selectedSet.has(item.domain);
    const bytes = item.bytes ?? 0;
    const share = totalPayloadBytes > 0 ? Math.min(100, (bytes / totalPayloadBytes) * 100) : 0;
    const topTables = Object.entries(item.tableBytes ?? {})
      .filter(([, b]) => b > 0)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 3);
    return (
      <li
        key={item.domain}
        className={`data-domain-row ${checked ? "data-domain-row--selected" : ""}`}
      >
        <label className="data-domain-check">
          <input type="checkbox" checked={checked} onChange={() => toggleDomain(item.domain)} />
          <span className="data-domain-meta" style={{ flex: 1 }}>
            <span className="data-domain-header">
              <span className="data-domain-title">
                <span>{item.label}</span>
                <span className="data-tag numeric">v{item.version}</span>
                {item.protected && <span className="data-tag data-tag--protected">受保护</span>}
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
              {item.records.toLocaleString("zh-CN")} 条记录
              {topTables.length > 0
                ? ` · ${topTables.map(([t, b]) => `${t} ${formatBytes(b)}`).join(" / ")}`
                : ""}
              {item.files !== undefined
                ? ` · ${item.files} 个本地文件（${formatBytes(item.fileBytes ?? 0)}）`
                : ""}
            </span>
          </span>
        </label>
      </li>
    );
  };

  return (
    <div className="stack">
      <Section
        title="数据域、导出与按需清理"
        description={
          data
            ? `数据库 Schema v${data.schemaVersion} · 主库体积 ${formatBytes(data.databaseBytes)} · 默认勾选高价值迁移项（配置/密钥、身份、记忆、聊天记录）`
            : "统一查看各数据域规模，支持 gzip 压缩导出、分批上传与一键撤销导入。"
        }
      >
        <div className="surface-body compact-stack">
          <div className="data-toolbar">
            <Button onClick={() => setSelected([...DEFAULT_SELECTED])}>高价值迁移</Button>
            <Button
              onClick={() => {
                setShowLowValue(true);
                setSelected([...LOW_VALUE_DOMAINS]);
              }}
            >
              低价值/可清理项
            </Button>
            <Button onClick={() => setSelected([])}>清空选择</Button>
            <a href="#ops" className="ui-button ui-button--ghost">
              前往「运维」查看磁盘占比
            </a>
          </div>

          {status.loading && !data ? (
            <p className="caption">正在读取数据域状态…</p>
          ) : status.error ? (
            <ActionFeedback error={status.error} success={null} />
          ) : (
            <div className="compact-stack">
              <ul className="data-domain-list" aria-label="高价值数据域">
                {highValueList.map(renderDomainRow)}
              </ul>

              {lowValueList.length > 0 && (
                <div className="data-collapsible">
                  <button
                    type="button"
                    className="data-collapsible-toggle"
                    aria-expanded={showLowValue}
                    onClick={() => setShowLowValue((prev) => !prev)}
                  >
                    {showLowValue ? (
                      <ChevronDown size={15} strokeWidth={1.75} aria-hidden="true" />
                    ) : (
                      <ChevronRight size={15} strokeWidth={1.75} aria-hidden="true" />
                    )}
                    <span>
                      低价值 / 可选数据域（{lowValueList.length} 项 ·{" "}
                      <span className="numeric">{formatBytes(lowValueBytes)}</span>
                      {lowValueSelectedCount > 0 ? ` · 已选 ${lowValueSelectedCount} 项` : ""}）
                    </span>
                  </button>
                  {showLowValue && (
                    <ul
                      className="data-domain-list"
                      aria-label="低价值数据域"
                      style={{ borderTopLeftRadius: 0, borderTopRightRadius: 0, borderTop: 0 }}
                    >
                      {lowValueList.map(renderDomainRow)}
                    </ul>
                  )}
                </div>
              )}

              <div className="data-selection-summary numeric">
                已选 <strong>{selected.length}</strong> 项 ·{" "}
                <strong>{selectedRecords.toLocaleString("zh-CN")}</strong> 条记录 · 预计原始大小约{" "}
                <strong>{formatBytes(selectedBytes)}</strong>
                {compressExport ? "（开启 gzip 后通常会缩小 3–5 倍）" : ""}
              </div>
            </div>
          )}

          <div className="data-date-row">
            <Input
              label="按天导出起始日（可选）"
              value={exportStartDate}
              onChange={(event) => setExportStartDate(event.target.value)}
              placeholder="YYYY-MM-DD"
            />
            <Input
              label="按天导出结束日（可选）"
              value={exportEndDate}
              onChange={(event) => setExportEndDate(event.target.value)}
              placeholder="YYYY-MM-DD"
            />
          </div>

          <label className="data-inline-check">
            <input
              type="checkbox"
              checked={exportIncludeCold}
              onChange={(event) => setExportIncludeCold(event.target.checked)}
            />
            <span>导出聊天域时自动回填冷盘原文（无损）</span>
          </label>
          <label className="data-inline-check">
            <input
              type="checkbox"
              checked={compressExport}
              onChange={(event) => setCompressExport(event.target.checked)}
            />
            <span>使用 gzip 压缩导出（.json.gz，推荐；适配 Cloudflare Tunnel 100 MB 限制）</span>
          </label>
          <label className="data-inline-check">
            <input
              type="checkbox"
              checked={includeSecrets}
              onChange={(event) => setIncludeSecrets(event.target.checked)}
            />
            <span>导出时包含密钥与凭据（不脱敏/不加密，请妥善保管导出文件）</span>
          </label>

          <TransferStatusCards
            exportState={exportState}
            importState={importState}
            labelForDomain={labelForDomain}
            onUndoImport={() => setUndoOpen(true)}
          />

          <ActionFeedback error={mainAction.error} success={mainAction.success} />

          <div className="form-actions data-actions">
            <input
              ref={fileInputRef}
              type="file"
              accept=".json,.gz,application/json,application/gzip"
              hidden
              onChange={(event) => void handleImportFile(event)}
            />
            <Button
              variant="primary"
              disabled={selected.length === 0 || transferBusy || mainAction.pending}
              loading={exportState.phase === "exporting" || exportState.phase === "compressing"}
              onClick={() => void handleExport()}
            >
              <Download size={15} strokeWidth={1.75} aria-hidden="true" />
              {includeSecrets
                ? `导出含密钥${compressExport ? "（gz）" : ""}（${selected.length}）`
                : `导出脱敏${compressExport ? "（gz）" : ""}（${selected.length}）`}
            </Button>
            <Button
              disabled={transferBusy || mainAction.pending}
              onClick={() => fileInputRef.current?.click()}
            >
              <Upload size={15} strokeWidth={1.75} aria-hidden="true" />
              导入数据包（.json / .gz）
            </Button>
            <Button
              variant="danger"
              disabled={selected.length === 0 || transferBusy || mainAction.pending}
              onClick={() => void handleOpenResetPreview()}
            >
              <Trash2 size={15} strokeWidth={1.75} aria-hidden="true" />
              按需清理（{selected.length}）
            </Button>
          </div>
        </div>
      </Section>

      <Section
        title="快照备份与恢复"
        description="使用 SQLite VACUUM INTO 在线生成一致性快照；恢复或清理前会自动保存安全备份。"
      >
        <div className="surface-body compact-stack">
          <form
            className="data-backup-form"
            onSubmit={(event) => {
              event.preventDefault();
              void handleCreateBackup();
            }}
          >
            <Input
              label="快照标签（可选）"
              value={backupLabel}
              onChange={(event) => {
                setBackupLabel(event.target.value);
                backupAction.reset();
              }}
              placeholder="例如 before-upgrade"
            />
            <Button type="submit" variant="primary" loading={backupAction.pending}>
              <HardDriveDownload size={15} strokeWidth={1.75} aria-hidden="true" />
              创建快照
            </Button>
          </form>

          <ActionFeedback error={backupAction.error} success={backupAction.success} />

          {backups.length === 0 ? (
            <p className="caption">暂无快照。点击「创建快照」或执行按需清理时会自动生成。</p>
          ) : (
            <ul className="data-backup-list" aria-label="快照列表">
              {backups.map((backup) => (
                <li key={backup.id} className="data-backup-row">
                  <div className="data-backup-meta">
                    <span className="data-backup-name">{backup.fileName}</span>
                    <span className="caption numeric">
                      {formatBytes(backup.bytes)} ·{" "}
                      {new Date(backup.createdAt).toLocaleString("zh-CN")}
                      {backup.label ? ` · ${backup.label}` : ""}
                    </span>
                  </div>
                  <Button disabled={backupAction.pending} onClick={() => setRestoreTarget(backup)}>
                    <RotateCcw size={14} strokeWidth={1.75} aria-hidden="true" />
                    恢复
                  </Button>
                </li>
              ))}
            </ul>
          )}
        </div>
      </Section>

      <Dialog
        open={preview !== null}
        title="确认按需清理"
        description="将仅删除下方已勾选的数据域；未勾选的域（如供应商配置、模型与 API Key）将完整保留。"
        onClose={() => setPreview(null)}
      >
        {preview && (
          <div className="compact-stack">
            <p className="numeric">
              预计删除 <strong>{preview.estimatedRecords.toLocaleString("zh-CN")}</strong> 条记录
              {preview.estimatedFileBytes > 0
                ? `，并释放约 ${formatBytes(preview.estimatedFileBytes)} 本地研究文件。`
                : "。"}
            </p>
            {preview.warnings.length > 0 && (
              <div className="data-warning-box" role="note">
                <ShieldAlert size={16} strokeWidth={1.75} aria-hidden="true" />
                <ul>
                  {preview.warnings.map((warning) => (
                    <li key={warning}>{warning}</li>
                  ))}
                </ul>
              </div>
            )}
            <label className="data-inline-check">
              <input
                type="checkbox"
                checked={autoBackup}
                onChange={(event) => setAutoBackup(event.target.checked)}
              />
              <span>清理前自动创建快照备份（推荐）</span>
            </label>
            {preview.requiresProtectedConfirm && (
              <label className="data-inline-check data-inline-check--danger">
                <input
                  type="checkbox"
                  checked={confirmProtected}
                  onChange={(event) => setConfirmProtected(event.target.checked)}
                />
                <span>我已确认清理受保护域（配置或用户/群组身份）</span>
              </label>
            )}
            <div className="form-actions">
              <Button data-dialog-initial-focus onClick={() => setPreview(null)}>
                取消
              </Button>
              <Button
                variant="danger"
                loading={mainAction.pending}
                disabled={preview.requiresProtectedConfirm && !confirmProtected}
                onClick={() => void handleApplyReset()}
              >
                确认清理
              </Button>
            </div>
          </div>
        )}
      </Dialog>

      <ImportConfirmDialog
        draft={importDraft}
        importMode={importMode}
        importBackup={importBackup}
        importConfirmProtected={importConfirmProtected}
        labelForDomain={labelForDomain}
        onToggleDomain={toggleImportDomain}
        onModeChange={setImportMode}
        onBackupChange={setImportBackup}
        onConfirmProtectedChange={setImportConfirmProtected}
        onCancel={() => {
          setImportDraft(null);
          if (importState.phase === "preview_ready") setImportState({ phase: "idle" });
        }}
        onConfirm={() => void handleApplyImport()}
      />

      <Dialog
        open={undoOpen}
        title="撤销本次导入？"
        description={
          importState.phase === "applied" && importState.result.backup
            ? `将立即恢复到导入前自动创建的快照 ${importState.result.backup.fileName}。`
            : ""
        }
        onClose={() => setUndoOpen(false)}
      >
        <div className="form-actions">
          <Button data-dialog-initial-focus onClick={() => setUndoOpen(false)}>
            取消
          </Button>
          <Button
            variant="danger"
            loading={backupAction.pending}
            onClick={() => void handleUndoLastImport()}
          >
            确认撤销
          </Button>
        </div>
      </Dialog>

      <Dialog
        open={restoreTarget !== null}
        title="恢复数据库快照？"
        description={
          restoreTarget
            ? `将用 ${restoreTarget.fileName} 覆盖当前数据库表内容。恢复前会自动创建一份 pre-restore 安全备份。`
            : ""
        }
        onClose={() => setRestoreTarget(null)}
      >
        <div className="form-actions">
          <Button data-dialog-initial-focus onClick={() => setRestoreTarget(null)}>
            取消
          </Button>
          <Button
            variant="danger"
            loading={backupAction.pending}
            onClick={() => void handleRestore()}
          >
            确认恢复
          </Button>
        </div>
      </Dialog>
    </div>
  );
}
