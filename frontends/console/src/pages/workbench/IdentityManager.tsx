import { useCallback, useId, useState } from "react";
import type { ApiClient, IdentityView } from "@agent-platform/api-contracts";
import { ActionFeedback } from "../../components/Layout.js";
import { Button } from "../../components/ui/Button.js";
import { Dialog } from "../../components/ui/Dialog.js";
import { LoadError, Skeleton } from "../../components/ui/Feedback.js";
import { useAction } from "../../hooks/useAction.js";
import { useResource } from "../../hooks/useResource.js";

const labels: Record<IdentityView["role"], string> = {
  member: "成员",
  admin: "管理员",
  owner: "所有者",
};

export function IdentityManager({
  api,
  mockUserId,
  onClose,
}: {
  api: ApiClient;
  mockUserId: string;
  onClose(): void;
}) {
  const resource = useResource(useCallback(() => api.identities(), [api]));
  const [selected, setSelected] = useState("");
  const users = resource.data ?? [];
  const identity =
    users.find((item) => item.id === selected) ??
    users.find((item) => item.platform === "mock" && item.userId === mockUserId) ??
    users[0];
  const [draft, setDraft] = useState<{ id: string; role: IdentityView["role"] } | null>(null);
  const action = useAction();
  const userField = useId();
  const roleField = useId();
  const role = draft && draft.id === identity?.id ? draft.role : identity?.role;
  return (
    <Dialog
      open
      onClose={onClose}
      busy={action.pending}
      title="管理平台角色"
      description="只管理连接器已上报的发言人。新测试身份需要先发送一条消息；修改角色影响此用户后续执行。"
    >
      <div className="compact-stack">
        {resource.error && <LoadError message={resource.error} retry={resource.refresh} />}
        {resource.loading && <Skeleton rows={2} />}
        {!users.length && !resource.loading && !resource.error && (
          <p className="caption">尚无已上报的发言人。</p>
        )}
        {identity && role && (
          <>
            <div className="ui-field">
              <label htmlFor={userField}>连接器用户</label>
              <select
                id={userField}
                className="ui-input"
                data-dialog-initial-focus
                disabled={action.pending}
                value={identity.id}
                onChange={(event) => {
                  setSelected(event.target.value);
                  setDraft(null);
                  action.reset();
                }}
              >
                {users.map((item) => (
                  <option key={item.id} value={item.id}>
                    {item.nickname} · {item.platform}:{item.userId}
                  </option>
                ))}
              </select>
            </div>
            <div className="ui-field">
              <label htmlFor={roleField}>平台角色</label>
              <select
                id={roleField}
                className="ui-input"
                disabled={action.pending}
                value={role}
                onChange={(event) => {
                  const value = event.target.value as IdentityView["role"];
                  setDraft({ id: identity.id, role: value });
                  action.reset();
                }}
              >
                {Object.entries(labels).map(([value, label]) => (
                  <option value={value} key={value}>
                    {label}
                  </option>
                ))}
              </select>
            </div>
            <div className="form-actions">
              <Button
                variant="primary"
                loading={action.pending}
                disabled={role === identity.role || action.success !== null}
                onClick={async () => {
                  const result = await action.execute(
                    () =>
                      api.updateIdentityRole(identity.id, { revision: identity.revision, role }),
                    "平台角色已保存。",
                  );
                  if (result.ok) resource.refresh();
                }}
              >
                保存平台角色
              </Button>
            </div>
          </>
        )}
        <ActionFeedback error={action.error} success={action.success} />
      </div>
    </Dialog>
  );
}
