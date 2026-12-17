import type { LegacyScanResult } from "@agent-platform/api-contracts";
import { ActionFeedback } from "../../components/Layout.js";
import { Button } from "../../components/ui/Button.js";
import { Dialog } from "../../components/ui/Dialog.js";
import { Badge, LoadError, Skeleton } from "../../components/ui/Feedback.js";
import { number } from "../../lib/format.js";
import type { DeleteConfirmTarget } from "./usage-helpers.js";

export function UsageDeleteDialog({
  target,
  busy,
  error,
  onClose,
  onConfirm,
}: {
  target: DeleteConfirmTarget | null;
  busy: boolean;
  error: string | null;
  onClose: () => void;
  onConfirm: () => void;
}) {
  return (
    <Dialog
      open={Boolean(target)}
      onClose={onClose}
      busy={busy}
      title={target?.title ?? "删除统计记录"}
      description={target?.description ?? ""}
    >
      <div className="compact-stack">
        <ActionFeedback error={error} success={null} />
        <div className="row wrap" style={{ justifyContent: "flex-end" }}>
          <Button disabled={busy} onClick={onClose} data-dialog-initial-focus>
            取消
          </Button>
          <Button variant="danger" disabled={busy} loading={busy} onClick={onConfirm}>
            {target?.confirmLabel ?? "确认删除"}
          </Button>
        </div>
      </div>
    </Dialog>
  );
}

export function LegacyCleanupDialog({
  open,
  legacy,
  loading,
  loadError,
  busy,
  actionError,
  onRetry,
  onClose,
  onCleanupAll,
}: {
  open: boolean;
  legacy: LegacyScanResult | null;
  loading: boolean;
  loadError: string | null;
  busy: boolean;
  actionError: string | null;
  onRetry: () => void;
  onClose: () => void;
  onCleanupAll: () => void;
}) {
  return (
    <Dialog
      open={open}
      onClose={onClose}
      busy={busy}
      title="遗留数据扫描与一键迁移清理"
      description="扫描数据库与本地回归报告中已移除的旧 Agent、旧 MCP/Skills 键、旧默认快照及失效模型引用，升级后只维护一套当前配置。"
    >
      <div className="compact-stack">
        {loadError && <LoadError message={loadError} retry={onRetry} />}
        {!legacy && loading && <Skeleton rows={3} />}
        {legacy && !legacy.items.length && (
          <p className="caption">当前未扫描到任何遗留数据或旧版配置，一切已是最新结构。</p>
        )}
        {legacy && legacy.items.length > 0 && (
          <div className="toolset-list">
            {legacy.items.map((item) => (
              <div className="toolset-card" key={item.id}>
                <div className="toolset-card-bar">
                  <div className="compact-stack" style={{ gap: "2px", minWidth: 0 }}>
                    <div className="row wrap">
                      <strong>{item.label}</strong>
                      <Badge tone={item.action === "migrate" ? "accent" : "warning"}>
                        {item.action === "migrate" ? "迁移" : "清理"} · {number(item.count)}
                      </Badge>
                    </div>
                    <span className="caption word-wrap">{item.detail}</span>
                  </div>
                </div>
              </div>
            ))}
          </div>
        )}
        <ActionFeedback error={actionError} success={null} />
        <div className="row wrap" style={{ justifyContent: "flex-end" }}>
          <Button disabled={busy} onClick={onClose} data-dialog-initial-focus>
            关闭
          </Button>
          <Button
            variant="primary"
            disabled={busy || !legacy?.items.length}
            loading={busy}
            onClick={onCleanupAll}
          >
            一键迁移并清理全部
          </Button>
        </div>
      </div>
    </Dialog>
  );
}
