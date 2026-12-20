import { ActionFeedback } from "../../components/Layout.js";
import { Button } from "../../components/ui/Button.js";
import { Dialog } from "../../components/ui/Dialog.js";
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
