import type { DataDomain } from "@agent-platform/api-contracts";
import { CheckCircle2, Download, RotateCcw, Upload, XCircle } from "lucide-react";
import { Button } from "../../../components/ui/Button.js";
import { Badge } from "../../../components/ui/Feedback.js";
import { formatBytes, type ExportState, type ImportState } from "./transfer-helpers.js";

export function TransferStatusCards({
  exportState,
  importState,
  labelForDomain,
  onUndoImport,
}: {
  exportState: ExportState;
  importState: ImportState;
  labelForDomain: (domain: DataDomain) => string;
  onUndoImport: () => void;
}) {
  return (
    <>
      {exportState.phase !== "idle" && (
        <div
          className={`data-transfer-card ${exportState.phase === "done" ? "data-transfer-card--success" : exportState.phase === "failed" ? "data-transfer-card--danger" : ""}`}
          role="status"
        >
          <div className="data-transfer-header">
            <span className="data-transfer-title">
              {exportState.phase === "done" ? (
                <CheckCircle2 size={15} strokeWidth={1.75} aria-hidden="true" />
              ) : exportState.phase === "failed" ? (
                <XCircle size={15} strokeWidth={1.75} aria-hidden="true" />
              ) : (
                <Download size={15} strokeWidth={1.75} aria-hidden="true" />
              )}
              <span>
                {exportState.phase === "exporting" && "正在导出数据"}
                {exportState.phase === "compressing" && "正在执行 gzip 压缩"}
                {exportState.phase === "done" && "导出完成"}
                {exportState.phase === "failed" && "导出失败"}
              </span>
            </span>
            <Badge
              tone={
                exportState.phase === "done"
                  ? "success"
                  : exportState.phase === "failed"
                    ? "danger"
                    : "neutral"
              }
            >
              {exportState.phase === "exporting" &&
                (exportState.totalBytes
                  ? `${Math.min(100, Math.round((exportState.receivedBytes / exportState.totalBytes) * 100))}%`
                  : formatBytes(exportState.receivedBytes))}
              {exportState.phase === "compressing" && formatBytes(exportState.rawBytes)}
              {exportState.phase === "done" && exportState.fileName}
              {exportState.phase === "failed" && "失败"}
            </Badge>
          </div>
          {exportState.phase === "exporting" && (
            <>
              <div className="data-progress-track">
                <div
                  className={`data-progress-fill ${exportState.totalBytes ? "" : "data-progress-fill--indeterminate"}`}
                  style={
                    exportState.totalBytes
                      ? {
                          width: `${Math.min(100, Math.round((exportState.receivedBytes / exportState.totalBytes) * 100))}%`,
                        }
                      : undefined
                  }
                />
              </div>
              <span className="caption numeric">
                已下载 {formatBytes(exportState.receivedBytes)}
                {exportState.totalBytes ? ` / ${formatBytes(exportState.totalBytes)}` : ""}
              </span>
            </>
          )}
          {exportState.phase === "done" && (
            <span className="caption numeric">
              {exportState.domainCount} 个数据域 · 原始 {formatBytes(exportState.rawBytes)} →{" "}
              {exportState.compressed
                ? `压缩后 ${formatBytes(exportState.finalBytes)}（节省 ${Math.max(0, (1 - exportState.finalBytes / exportState.rawBytes) * 100).toFixed(1)}%）`
                : `未压缩 ${formatBytes(exportState.finalBytes)}`}{" "}
              · {new Date(exportState.finishedAt).toLocaleTimeString("zh-CN")}
            </span>
          )}
          {exportState.phase === "failed" && <span className="caption">{exportState.error}</span>}
        </div>
      )}

      {importState.phase !== "idle" && importState.phase !== "preview_ready" && (
        <div
          className={`data-transfer-card ${importState.phase === "applied" || importState.phase === "rolled_back" ? "data-transfer-card--success" : importState.phase === "failed" ? "data-transfer-card--danger" : ""}`}
          role="status"
        >
          <div className="data-transfer-header">
            <span className="data-transfer-title">
              {importState.phase === "applied" || importState.phase === "rolled_back" ? (
                <CheckCircle2 size={15} strokeWidth={1.75} aria-hidden="true" />
              ) : importState.phase === "failed" ? (
                <XCircle size={15} strokeWidth={1.75} aria-hidden="true" />
              ) : (
                <Upload size={15} strokeWidth={1.75} aria-hidden="true" />
              )}
              <span>
                {importState.phase === "reading" && "正在读取与解压数据包"}
                {importState.phase === "compressing" && "正在压缩上传载荷"}
                {importState.phase === "uploading" && "正在上传数据包"}
                {importState.phase === "applying" && "服务端正在事务写入与校验"}
                {importState.phase === "applied" && "导入已应用"}
                {importState.phase === "rolled_back" && "已撤销本次导入"}
                {importState.phase === "failed" && "导入失败"}
              </span>
            </span>
            <Badge
              tone={
                importState.phase === "applied" || importState.phase === "rolled_back"
                  ? "success"
                  : importState.phase === "failed"
                    ? "danger"
                    : "neutral"
              }
            >
              {importState.phase === "uploading" &&
                `${importState.total > 0 ? Math.min(100, Math.round((importState.loaded / importState.total) * 100)) : 0}%`}
              {importState.phase === "applying" && "写入中"}
              {importState.phase === "reading" && "读取中"}
              {importState.phase === "compressing" && "压缩中"}
              {importState.phase === "applied" &&
                `写入 ${importState.result.importedRecords.toLocaleString("zh-CN")} 条`}
              {importState.phase === "rolled_back" && "已回滚"}
              {importState.phase === "failed" && "未生效"}
            </Badge>
          </div>
          {(importState.phase === "uploading" || importState.phase === "applying") && (
            <>
              <div className="data-progress-track">
                <div
                  className={`data-progress-fill ${importState.phase === "applying" ? "data-progress-fill--indeterminate" : ""}`}
                  style={
                    importState.phase === "uploading" && importState.total > 0
                      ? {
                          width: `${Math.min(100, Math.round((importState.loaded / importState.total) * 100))}%`,
                        }
                      : undefined
                  }
                />
              </div>
              <span className="caption numeric">
                {importState.batchTotal && importState.batchTotal > 1
                  ? `分批 ${importState.batchIndex}/${importState.batchTotal}（${importState.batchLabel ?? ""}） · `
                  : ""}
                {importState.fileName} · 已传 {formatBytes(importState.loaded)} /{" "}
                {formatBytes(importState.total)}
                {importState.wireBytes < importState.rawBytes
                  ? `（原始 ${formatBytes(importState.rawBytes)}，gzip 传输）`
                  : ""}
              </span>
            </>
          )}
          {importState.phase === "applied" && (
            <>
              <span className="caption numeric">
                {importState.fileName} ·{" "}
                {Object.entries(importState.result.byDomain)
                  .map(([d, count]) => `${labelForDomain(d as DataDomain)} ${count} 条`)
                  .join(" / ")}{" "}
                · {new Date(importState.finishedAt).toLocaleTimeString("zh-CN")}
              </span>
              {importState.result.warnings.length > 0 && (
                <ul className="data-transfer-list">
                  {importState.result.warnings.map((w) => (
                    <li key={w}>{w}</li>
                  ))}
                </ul>
              )}
              {importState.result.backup && (
                <div className="data-transfer-header">
                  <span className="caption numeric">
                    回滚点：{importState.result.backup.fileName}
                  </span>
                  <Button variant="danger" onClick={onUndoImport}>
                    <RotateCcw size={14} strokeWidth={1.75} aria-hidden="true" />
                    撤销本次导入
                  </Button>
                </div>
              )}
            </>
          )}
          {importState.phase === "rolled_back" && (
            <span className="caption">
              已从快照 {importState.backupFileName} 恢复，本次导入（{importState.fileName}
              ）已回滚。
            </span>
          )}
          {importState.phase === "failed" && (
            <span className="caption">
              {importState.fileName ? `${importState.fileName}：` : ""}
              {importState.error}
            </span>
          )}
        </div>
      )}
    </>
  );
}
