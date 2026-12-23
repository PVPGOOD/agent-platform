import { useCallback, useState } from "react";
import type {
  ApiClient,
  DataBackupInfo,
  DataDomain,
  DataResetPreview,
} from "@agent-platform/api-contracts";
import { Download, HardDriveDownload, RotateCcw, ShieldAlert, Trash2 } from "lucide-react";
import { Button } from "../../components/ui/Button.js";
import { Dialog } from "../../components/ui/Dialog.js";
import { Input } from "../../components/ui/Fields.js";
import { ActionFeedback, Section } from "../../components/Layout.js";
import { useResource } from "../../hooks/useResource.js";
import { useAction } from "../../hooks/useAction.js";

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const unit = bytes < 1024 ** 2 ? "KiB" : "MiB";
  return `${(bytes / (unit === "KiB" ? 1024 : 1024 ** 2)).toLocaleString("zh-CN", { maximumFractionDigits: 1 })} ${unit}`;
}

function downloadJson(fileName: string, payload: unknown): void {
  const blob = new Blob([JSON.stringify(payload, null, 2)], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = fileName;
  document.body.appendChild(link);
  link.click();
  link.remove();
  URL.revokeObjectURL(url);
}

const DEFAULT_SELECTED: readonly DataDomain[] = ["config", "identities", "memory", "knowledge"];

export function DataManagement({ api }: { api: ApiClient }) {
  const status = useResource(
    useCallback(() => api.dataStatus(), [api]),
    10000,
  );
  const [selected, setSelected] = useState<DataDomain[]>([...DEFAULT_SELECTED]);
  const [backupLabel, setBackupLabel] = useState("");
  const [preview, setPreview] = useState<DataResetPreview | null>(null);
  const [autoBackup, setAutoBackup] = useState(true);
  const [confirmProtected, setConfirmProtected] = useState(false);
  const [restoreTarget, setRestoreTarget] = useState<DataBackupInfo | null>(null);
  const mainAction = useAction();
  const backupAction = useAction();

  const data = status.data;
  const domains = data?.domains ?? [];
  const backups = data?.backups ?? [];
  const selectedSet = new Set(selected);

  const toggleDomain = (domain: DataDomain) => {
    setSelected((prev) =>
      prev.includes(domain) ? prev.filter((item) => item !== domain) : [...prev, domain],
    );
    mainAction.reset();
  };

  const handleExport = async () => {
    if (selected.length === 0) return;
    await mainAction.execute(async () => {
      const bundle = await api.exportDataBundle({ domains: selected });
      const stamp = new Date().toISOString().replace(/[-:]/g, "").slice(0, 15) + "Z";
      downloadJson(`agent-platform-bundle-${stamp}.json`, bundle);
    }, `已导出 ${selected.length} 个数据域（密钥已脱敏）。`);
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

  return (
    <div className="stack">
      <Section
        title="数据域、导出与按需清理"
        description={
          data
            ? `数据库 Schema v${data.schemaVersion} · 主库体积 ${formatBytes(data.databaseBytes)} · 导出默认脱敏所有 API Key / Token / 密文`
            : "统一查看各数据域规模，按需导出脱敏数据包或清理指定数据。"
        }
      >
        <div className="surface-body compact-stack">
          <div className="data-toolbar">
            <Button
              onClick={() => setSelected(["config", "identities", "memory"])}
            >
              仅选配置与记忆
            </Button>
            <Button
              onClick={() => setSelected(["chat", "usage", "knowledge"])}
            >
              仅选可清理缓存
            </Button>
            <Button onClick={() => setSelected([])}>
              清空选择
            </Button>
          </div>

          {status.loading && !data ? (
            <p className="caption">正在读取数据域状态…</p>
          ) : status.error ? (
            <ActionFeedback error={status.error} success={null} />
          ) : (
            <ul className="data-domain-list" aria-label="数据域列表">
              {domains.map((item) => {
                const checked = selectedSet.has(item.domain);
                return (
                  <li
                    key={item.domain}
                    className={`data-domain-row ${checked ? "data-domain-row--selected" : ""}`}
                  >
                    <label className="data-domain-check">
                      <input
                        type="checkbox"
                        checked={checked}
                        onChange={() => toggleDomain(item.domain)}
                      />
                      <span className="data-domain-meta">
                        <span className="data-domain-title">
                          <span>{item.label}</span>
                          <span className="data-tag numeric">v{item.version}</span>
                          {item.protected && (
                            <span className="data-tag data-tag--protected">受保护</span>
                          )}
                        </span>
                        <span className="caption numeric">
                          {item.records.toLocaleString("zh-CN")} 条记录
                          {item.files !== undefined
                            ? ` · ${item.files} 个本地文件（${formatBytes(item.fileBytes ?? 0)}）`
                            : ""}
                        </span>
                      </span>
                    </label>
                  </li>
                );
              })}
            </ul>
          )}

          <ActionFeedback error={mainAction.error} success={mainAction.success} />

          <div className="form-actions data-actions">
            <Button
              variant="primary"
              disabled={selected.length === 0 || mainAction.pending}
              loading={mainAction.pending}
              onClick={() => void handleExport()}
            >
              <Download size={15} strokeWidth={1.75} aria-hidden="true" />
              导出脱敏数据（{selected.length}）
            </Button>
            <Button
              variant="danger"
              disabled={selected.length === 0 || mainAction.pending}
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
            <Button
              type="submit"
              variant="primary"
              loading={backupAction.pending}
            >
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
                  <Button
                    disabled={backupAction.pending}
                    onClick={() => setRestoreTarget(backup)}
                  >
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
