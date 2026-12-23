import { useCallback, useRef, useState, type ChangeEvent } from "react";
import {
  dataExportBundleSchema,
  type ApiClient,
  type DataBackupInfo,
  type DataDomain,
  type DataExportBundle,
  type DataImportMode,
  type DataResetPreview,
} from "@agent-platform/api-contracts";
import { Download, HardDriveDownload, RotateCcw, ShieldAlert, Trash2, Upload } from "lucide-react";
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
  const [includeSecrets, setIncludeSecrets] = useState(false);
  const [restoreTarget, setRestoreTarget] = useState<DataBackupInfo | null>(null);
  const [importDraft, setImportDraft] = useState<{
    fileName: string;
    bundle: DataExportBundle;
    domains: DataDomain[];
    selected: DataDomain[];
  } | null>(null);
  const [importMode, setImportMode] = useState<DataImportMode>("merge");
  const [importBackup, setImportBackup] = useState(true);
  const [importConfirmProtected, setImportConfirmProtected] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);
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
      const bundle = await api.exportDataBundle({ domains: selected, includeSecrets });
      const stamp = new Date().toISOString().replace(/[-:]/g, "").slice(0, 15) + "Z";
      downloadJson(`agent-platform-bundle-${stamp}.json`, bundle);
    }, includeSecrets ? `已导出 ${selected.length} 个数据域（包含密钥与凭据，请妥善保管）。` : `已导出 ${selected.length} 个数据域（密钥已脱敏）。`);
  };

  const handleImportFile = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;
    mainAction.reset();
    try {
      const parsedJson: unknown = JSON.parse(await file.text());
      const parsed = dataExportBundleSchema.safeParse(parsedJson);
      if (!parsed.success) {
        await mainAction.execute(async () => {
          throw new Error("无效的数据包格式，请选择 agent-platform-bundle/v1 JSON 文件。");
        }, "");
        return;
      }
      const validDomains = (["config", "identities", "memory", "knowledge", "chat", "usage"] as const)
        .filter((d) => Boolean(parsed.data.domains[d]));
      if (!validDomains.length) {
        await mainAction.execute(async () => {
          throw new Error("数据包内不包含任何可导入的数据域。");
        }, "");
        return;
      }
      setImportMode("merge");
      setImportBackup(true);
      setImportConfirmProtected(false);
      setImportDraft({
        fileName: file.name,
        bundle: parsed.data,
        domains: validDomains,
        selected: [...validDomains],
      });
    } catch {
      await mainAction.execute(async () => {
        throw new Error("无法解析 JSON 文件，请确认文件未损坏。");
      }, "");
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
    const result = await mainAction.execute(
      () =>
        api.importDataBundle({
          bundle: target.bundle,
          domains: target.selected,
          mode: importMode,
          createBackup: importBackup,
          confirmProtected: importConfirmProtected,
        }),
      "数据导入完成。",
    );
    if (result.ok) {
      setImportDraft(null);
      status.refresh();
    }
  };

  const importRequiresProtected = Boolean(
    importDraft?.selected.some((d) => d === "config" || d === "identities"),
  );
  const countBundleDomain = (bundle: DataExportBundle, domain: DataDomain) =>
    Object.values(bundle.domains[domain] ?? {}).reduce((sum, rows) => sum + rows.length, 0);
  const labelForDomain = (domain: DataDomain) =>
    domains.find((item) => item.domain === domain)?.label ?? domain;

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

          <label className="data-inline-check">
            <input
              type="checkbox"
              checked={includeSecrets}
              onChange={(event) => setIncludeSecrets(event.target.checked)}
            />
            <span>导出时包含密钥与凭据（不脱敏/不加密，请妥善保管导出文件）</span>
          </label>

          <div className="form-actions data-actions">
            <input
              ref={fileInputRef}
              type="file"
              accept=".json,application/json"
              hidden
              onChange={(event) => void handleImportFile(event)}
            />
            <Button
              variant="primary"
              disabled={selected.length === 0 || mainAction.pending}
              loading={mainAction.pending}
              onClick={() => void handleExport()}
            >
              <Download size={15} strokeWidth={1.75} aria-hidden="true" />
              {includeSecrets ? `导出数据含密钥（${selected.length}）` : `导出脱敏数据（${selected.length}）`}
            </Button>
            <Button
              disabled={mainAction.pending}
              onClick={() => fileInputRef.current?.click()}
            >
              <Upload size={15} strokeWidth={1.75} aria-hidden="true" />
              导入数据包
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
        open={importDraft !== null}
        title="确认导入数据包"
        description={
          importDraft
            ? `${importDraft.fileName} · Schema v${importDraft.bundle.schemaVersion} · 导出于 ${new Date(importDraft.bundle.exportedAt).toLocaleString("zh-CN")}`
            : ""
        }
        onClose={() => setImportDraft(null)}
      >
        {importDraft && (
          <div className="compact-stack">
            <ul className="data-domain-list" aria-label="可导入数据域">
              {importDraft.domains.map((domain) => {
                const checked = importDraft.selected.includes(domain);
                const isProtected = domain === "config" || domain === "identities";
                return (
                  <li
                    key={domain}
                    className={`data-domain-row ${checked ? "data-domain-row--selected" : ""}`}
                  >
                    <label className="data-domain-check">
                      <input
                        type="checkbox"
                        checked={checked}
                        onChange={() => toggleImportDomain(domain)}
                      />
                      <span className="data-domain-meta">
                        <span className="data-domain-title">
                          <span>{labelForDomain(domain)}</span>
                          {isProtected && (
                            <span className="data-tag data-tag--protected">受保护</span>
                          )}
                        </span>
                        <span className="caption numeric">
                          {countBundleDomain(importDraft.bundle, domain).toLocaleString("zh-CN")} 条记录
                        </span>
                      </span>
                    </label>
                  </li>
                );
              })}
            </ul>
            <div className="data-toolbar">
              <label className="data-inline-check">
                <input
                  type="radio"
                  name="import-mode"
                  checked={importMode === "merge"}
                  onChange={() => setImportMode("merge")}
                />
                <span>合并（保留现有数据，按主键覆盖）</span>
              </label>
              <label className="data-inline-check">
                <input
                  type="radio"
                  name="import-mode"
                  checked={importMode === "replace"}
                  onChange={() => setImportMode("replace")}
                />
                <span>替换（清空所选域后写入）</span>
              </label>
            </div>
            {importDraft.selected.includes("config") && (
              <div className="data-warning-box" role="note">
                <ShieldAlert size={16} strokeWidth={1.75} aria-hidden="true" />
                <ul>
                  <li>
                    {importDraft.bundle.sanitized
                      ? "脱敏配置包中的 [REDACTED] 字段会自动保留本机已有密钥；若本机无旧值，请在导入后于「供应商与模型」中补齐 API Key。"
                      : importDraft.bundle.secretEncoding === "plain"
                        ? "该数据包为可迁移明文密钥包：导入时会自动使用本机 master.key 重新加密保存，无需拷贝源机 master.key。"
                        : "该数据包包含原始密文；若来自其他机器，请确保 .data/master.key 一致，否则需要重新填写 API Key。"}
                  </li>
                </ul>
              </div>
            )}
            <label className="data-inline-check">
              <input
                type="checkbox"
                checked={importBackup}
                onChange={(event) => setImportBackup(event.target.checked)}
              />
              <span>导入前自动创建快照备份（推荐）</span>
            </label>
            {importRequiresProtected && (
              <label className="data-inline-check data-inline-check--danger">
                <input
                  type="checkbox"
                  checked={importConfirmProtected}
                  onChange={(event) => setImportConfirmProtected(event.target.checked)}
                />
                <span>我已确认导入受保护域（配置或用户/群组身份）</span>
              </label>
            )}
            <div className="form-actions">
              <Button data-dialog-initial-focus onClick={() => setImportDraft(null)}>
                取消
              </Button>
              <Button
                variant="primary"
                loading={mainAction.pending}
                disabled={
                  importDraft.selected.length === 0 ||
                  (importRequiresProtected && !importConfirmProtected)
                }
                onClick={() => void handleApplyImport()}
              >
                确认导入（{importDraft.selected.length}）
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
