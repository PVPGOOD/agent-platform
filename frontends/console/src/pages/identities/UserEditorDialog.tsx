import { useState } from "react";
import type { ApiClient, PlatformUserView } from "@agent-platform/api-contracts";
import { ActionFeedback } from "../../components/Layout.js";
import { Button } from "../../components/ui/Button.js";
import { Dialog } from "../../components/ui/Dialog.js";
import { Input, Textarea } from "../../components/ui/Fields.js";
import { Select } from "../../components/ui/Select.js";
import { useAction } from "../../hooks/useAction.js";
import { roleOptions, type RoleKey } from "./identity-model.js";

export function UserEditorDialog({
  api,
  user,
  promoteMode = false,
  onClose,
  onSaved,
}: {
  api: ApiClient;
  user?: PlatformUserView;
  promoteMode?: boolean;
  onClose(): void;
  onSaved(msg: string): void;
}) {
  const [displayName, setDisplayName] = useState(
    promoteMode && user ? `${user.displayName} (2)` : (user?.displayName ?? ""),
  );
  const [role, setRole] = useState<RoleKey>(user?.role ?? "member");
  const [notes, setNotes] = useState(user?.notes ?? "");
  const action = useAction();

  return (
    <Dialog
      open
      busy={action.pending}
      onClose={onClose}
      title={
        promoteMode
          ? "设为独立唯一平台身份"
          : user
            ? `编辑平台用户「${user.displayName}」`
            : "新建平台用户"
      }
      description={
        promoteMode
          ? "若该账号属于另一位同名用户，请为其设置唯一的平台展示名以解除冲突。"
          : "平台展示名在平台内必须唯一，身份组将统一作用于对话、记忆与权限。"
      }
    >
      <form
        className="compact-stack"
        onSubmit={async (e) => {
          e.preventDefault();
          const res = await action.execute(
            () =>
              user
                ? api.updateUser(user.id, {
                    revision: user.revision,
                    displayName,
                    role,
                    notes,
                  })
                : api.createUser({ displayName, role, notes }),
            "用户已保存",
          );
          if (res.ok)
            onSaved(
              promoteMode
                ? `已设为独立平台身份「${displayName}」`
                : user
                  ? `已更新平台用户「${displayName}」`
                  : `已新建平台用户「${displayName}」`,
            );
        }}
      >
        <Input
          label="平台展示名（唯一）"
          data-dialog-initial-focus
          value={displayName}
          onChange={(e) => setDisplayName(e.target.value)}
          required
          maxLength={120}
        />
        <Select
          label="身份组"
          value={role}
          onValueChange={(v) => setRole(v as RoleKey)}
          options={roleOptions}
        />
        <Textarea
          label="备注（可选）"
          value={notes}
          onChange={(e) => setNotes(e.target.value)}
          maxLength={500}
        />
        <ActionFeedback error={action.error} success={null} />
        <div className="form-actions">
          <Button variant="secondary" onClick={onClose} disabled={action.pending}>
            取消
          </Button>
          <Button
            type="submit"
            variant="primary"
            loading={action.pending}
            disabled={!displayName.trim()}
          >
            保存
          </Button>
        </div>
      </form>
    </Dialog>
  );
}
