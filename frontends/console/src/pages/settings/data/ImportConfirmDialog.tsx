import type { DataDomain, DataImportMode } from "@agent-platform/api-contracts";
import { ShieldAlert } from "lucide-react";
import { Button } from "../../../components/ui/Button.js";
import { Dialog } from "../../../components/ui/Dialog.js";
import {
  CHUNK_DOMAIN_THRESHOLD_BYTES,
  CLOUDFLARE_TUNNEL_BODY_LIMIT_BYTES,
  countBundleDomain,
  estimateBundleBytes,
  formatBytes,
  memoryBreakdownSummary,
  type ImportDraft,
} from "./transfer-helpers.js";

export function ImportConfirmDialog({
  draft,
  importMode,
  importBackup,
  importConfirmProtected,
  labelForDomain,
  onToggleDomain,
  onModeChange,
  onBackupChange,
  onConfirmProtectedChange,
  onCancel,
  onConfirm,
}: {
  draft: ImportDraft | null;
  importMode: DataImportMode;
  importBackup: boolean;
  importConfirmProtected: boolean;
  labelForDomain: (domain: DataDomain) => string;
  onToggleDomain: (domain: DataDomain) => void;
  onModeChange: (mode: DataImportMode) => void;
  onBackupChange: (checked: boolean) => void;
  onConfirmProtectedChange: (checked: boolean) => void;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const requiresProtected = Boolean(
    draft?.selected.some((d) => d === "config" || d === "identities"),
  );
  const memoryWithoutIdentities = Boolean(
    draft?.selected.includes("memory") && !draft.selected.includes("identities"),
  );
  const selectedRawBytes = draft ? estimateBundleBytes(draft.bundle, draft.selected) : 0;
  const willChunkUpload = Boolean(
    draft && draft.selected.length > 1 && selectedRawBytes > CHUNK_DOMAIN_THRESHOLD_BYTES,
  );
  const nearCloudflareLimit = selectedRawBytes > CLOUDFLARE_TUNNEL_BODY_LIMIT_BYTES * 0.8;

  return (
    <Dialog
      open={draft !== null}
      title="确认导入数据包"
      description={
        draft
          ? `${draft.fileName}（${formatBytes(draft.fileBytes)}${draft.compressedInput ? " · gzip 已解压" : ""}）· Schema v${draft.bundle.schemaVersion} · 导出于 ${new Date(draft.bundle.exportedAt).toLocaleString("zh-CN")}`
          : ""
      }
      onClose={onCancel}
    >
      {draft && (
        <div className="compact-stack">
          <ul className="data-domain-list" aria-label="可导入数据域">
            {draft.domains.map((domain) => {
              const checked = draft.selected.includes(domain);
              const isProtected = domain === "config" || domain === "identities";
              const memDetail = domain === "memory" ? memoryBreakdownSummary(draft.bundle) : null;
              return (
                <li
                  key={domain}
                  className={`data-domain-row ${checked ? "data-domain-row--selected" : ""}`}
                >
                  <label className="data-domain-check">
                    <input
                      type="checkbox"
                      checked={checked}
                      onChange={() => onToggleDomain(domain)}
                    />
                    <span className="data-domain-meta">
                      <span className="data-domain-title">
                        <span>{labelForDomain(domain)}</span>
                        {isProtected && (
                          <span className="data-tag data-tag--protected">受保护</span>
                        )}
                      </span>
                      <span className="caption numeric">
                        {countBundleDomain(draft.bundle, domain).toLocaleString("zh-CN")} 条记录
                        {memDetail ? ` · ${memDetail}` : ""}
                      </span>
                    </span>
                  </label>
                </li>
              );
            })}
          </ul>

          <div className="data-selection-summary numeric">
            待上传原始载荷约 <strong>{formatBytes(selectedRawBytes)}</strong>（上传自动启用 gzip
            压缩，Cloudflare Tunnel 单次请求硬上限约 100 MB / 100 秒）
            {willChunkUpload ? " · 将自动按数据域分批上传避免触发限制" : ""}
          </div>

          {nearCloudflareLimit && (
            <div className="data-warning-box" role="note">
              <ShieldAlert size={16} strokeWidth={1.75} aria-hidden="true" />
              <ul>
                <li>
                  所选数据原始体积较大，经 Cloudflare Tunnel 上传时若压缩后仍超过约 95 MiB
                  会被前置拦截；建议取消勾选低价值的「聊天执行记录」或先在源端瘦身后再导出。
                </li>
              </ul>
            </div>
          )}

          {memoryWithoutIdentities && (
            <div className="data-warning-box" role="note">
              <ShieldAlert size={16} strokeWidth={1.75} aria-hidden="true" />
              <ul>
                <li>
                  未勾选「用户、账号与群组（identities）」：导入的记忆会暂归类为「未关联用户」，建议同时勾选
                  identities。
                </li>
              </ul>
            </div>
          )}

          <div className="data-toolbar">
            <label className="data-inline-check">
              <input
                type="radio"
                name="import-mode"
                checked={importMode === "merge"}
                onChange={() => onModeChange("merge")}
              />
              <span>合并（保留现有数据，按主键覆盖）</span>
            </label>
            <label className="data-inline-check">
              <input
                type="radio"
                name="import-mode"
                checked={importMode === "replace"}
                onChange={() => onModeChange("replace")}
              />
              <span>替换（清空所选域后写入）</span>
            </label>
          </div>

          {draft.selected.includes("config") && (
            <div className="data-warning-box" role="note">
              <ShieldAlert size={16} strokeWidth={1.75} aria-hidden="true" />
              <ul>
                <li>
                  {draft.bundle.sanitized
                    ? "脱敏配置包中的 [REDACTED] 字段会自动保留本机已有密钥；若本机无旧值，请在导入后于「供应商与模型」中补齐 API Key。"
                    : draft.bundle.secretEncoding === "plain"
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
              onChange={(event) => onBackupChange(event.target.checked)}
            />
            <span>导入前自动创建快照备份（推荐，支持一键撤销）</span>
          </label>
          {requiresProtected && (
            <label className="data-inline-check data-inline-check--danger">
              <input
                type="checkbox"
                checked={importConfirmProtected}
                onChange={(event) => onConfirmProtectedChange(event.target.checked)}
              />
              <span>我已确认导入受保护域（配置或用户/群组身份）</span>
            </label>
          )}
          <div className="form-actions">
            <Button data-dialog-initial-focus onClick={onCancel}>
              取消
            </Button>
            <Button
              variant="primary"
              disabled={
                draft.selected.length === 0 || (requiresProtected && !importConfirmProtected)
              }
              onClick={onConfirm}
            >
              确认导入（{draft.selected.length}）
            </Button>
          </div>
        </div>
      )}
    </Dialog>
  );
}
