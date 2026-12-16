import { useCallback, useId, useState } from "react";
import type { ApiClient, IdentityView } from "@agent-platform/api-contracts";
import { ActionFeedback } from "../../components/Layout.js";
import { Button } from "../../components/ui/Button.js";
import { Dialog } from "../../components/ui/Dialog.js";
import { LoadError, Skeleton } from "../../components/ui/Feedback.js";
import { Input } from "../../components/ui/Fields.js";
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
  const [filter, setFilter] = useState("");
  const [adding, setAdding] = useState(false);
  const [newPlatform, setNewPlatform] = useState("qq");
  const [newUserId, setNewUserId] = useState("");
  const [newNickname, setNewNickname] = useState("");
  const [newRole, setNewRole] = useState<IdentityView["role"]>("member");

  const allUsers = resource.data ?? [];
  const query = filter.trim().toLowerCase();
  const users = query
    ? allUsers.filter(
        (item) =>
          item.nickname.toLowerCase().includes(query) ||
          item.userId.toLowerCase().includes(query) ||
          item.platform.toLowerCase().includes(query),
      )
    : allUsers;
  const identity =
    users.find((item) => item.id === selected) ??
    users.find((item) => item.platform === "mock" && item.userId === mockUserId) ??
    users[0];
  const [draft, setDraft] = useState<{
    id: string;
    role: IdentityView["role"];
    nickname: string;
  } | null>(null);
  const action = useAction();
  const userField = useId();
  const roleField = useId();
  const newRoleField = useId();

  const role = draft && draft.id === identity?.id ? draft.role : identity?.role;
  const nickname = draft && draft.id === identity?.id ? draft.nickname : identity?.nickname;
  const changed =
    Boolean(identity) &&
    role !== undefined &&
    nickname !== undefined &&
    (role !== identity!.role || nickname.trim() !== identity!.nickname) &&
    nickname.trim().length > 0;

  return (
    <Dialog
      open
      onClose={onClose}
      busy={action.pending}
      title="连接器用户与身份管理"
      description="管理所有连接器接入用户的显示昵称与平台角色，支持手动预置用户；修改后立即影响后续执行权限。"
    >
      <div className="compact-stack">
        {resource.error && <LoadError message={resource.error} retry={resource.refresh} />}
        {resource.loading && <Skeleton rows={2} />}
        <div className="form-actions" style={{ justifyContent: "space-between" }}>
          <Button
            disabled={action.pending}
            onClick={() => {
              setAdding((prev) => !prev);
              action.reset();
            }}
          >
            {adding ? "返回列表" : "手动添加用户"}
          </Button>
          {allUsers.length > 0 && !adding && (
            <span className="caption">共 {allUsers.length} 位用户</span>
          )}
        </div>
        {adding ? (
          <form
            className="compact-stack"
            onSubmit={async (event) => {
              event.preventDefault();
              if (!newPlatform.trim() || !newUserId.trim()) return;
              const result = await action.execute(
                () =>
                  api.upsertIdentity({
                    platform: newPlatform.trim(),
                    userId: newUserId.trim(),
                    ...(newNickname.trim() ? { nickname: newNickname.trim() } : {}),
                    role: newRole,
                  }),
                "连接器用户已保存。",
              );
              if (result.ok) {
                setSelected(result.value.id);
                setDraft(null);
                setAdding(false);
                setNewUserId("");
                setNewNickname("");
                resource.refresh();
              }
            }}
          >
            <Input
              label="平台标识"
              value={newPlatform}
              onChange={(event) => setNewPlatform(event.target.value)}
              placeholder="例如 qq、telegram、mock"
              maxLength={64}
              required
            />
            <Input
              label="用户 ID"
              value={newUserId}
              onChange={(event) => setNewUserId(event.target.value)}
              placeholder="连接器平台上的用户 ID"
              maxLength={128}
              required
            />
            <Input
              label="显示昵称（可选）"
              value={newNickname}
              onChange={(event) => setNewNickname(event.target.value)}
              placeholder="留空默认使用用户 ID"
              maxLength={100}
            />
            <div className="ui-field">
              <label htmlFor={newRoleField}>平台角色</label>
              <select
                id={newRoleField}
                className="ui-input"
                disabled={action.pending}
                value={newRole}
                onChange={(event) => setNewRole(event.target.value as IdentityView["role"])}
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
                type="submit"
                variant="primary"
                loading={action.pending}
                disabled={!newPlatform.trim() || !newUserId.trim()}
              >
                添加并保存
              </Button>
            </div>
          </form>
        ) : (
          <>
            {allUsers.length > 4 && (
              <Input
                label="筛选用户"
                value={filter}
                onChange={(event) => {
                  setFilter(event.target.value);
                  setDraft(null);
                }}
                placeholder="输入昵称、平台或用户 ID"
                maxLength={100}
              />
            )}
            {!users.length && !resource.loading && !resource.error && (
              <p className="caption">
                {allUsers.length
                  ? "没有匹配筛选条件的用户。"
                  : "尚无已上报的发言人，可点击上方“手动添加用户”或等待连接器消息入站。"}
              </p>
            )}
            {identity && role && nickname !== undefined && (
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
                        {item.nickname} · {item.platform}:{item.userId}（{labels[item.role]}）
                      </option>
                    ))}
                  </select>
                </div>
                <Input
                  label="显示昵称 / 备注"
                  value={nickname}
                  onChange={(event) => {
                    setDraft({ id: identity.id, role, nickname: event.target.value });
                    action.reset();
                  }}
                  maxLength={100}
                  required
                  description="修改后将锁定自定义昵称，不会被连接器后续消息覆盖。"
                />
                <div className="ui-field">
                  <label htmlFor={roleField}>平台角色</label>
                  <select
                    id={roleField}
                    className="ui-input"
                    disabled={action.pending}
                    value={role}
                    onChange={(event) => {
                      const value = event.target.value as IdentityView["role"];
                      setDraft({ id: identity.id, role: value, nickname });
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
                    variant="danger"
                    disabled={action.pending}
                    onClick={async () => {
                      const result = await action.execute(
                        () => api.deleteIdentity(identity.id),
                        "身份记录已删除。",
                      );
                      if (result.ok) {
                        setDraft(null);
                        setSelected("");
                        resource.refresh();
                      }
                    }}
                  >
                    删除记录
                  </Button>
                  <Button
                    variant="primary"
                    loading={action.pending}
                    disabled={!changed}
                    onClick={async () => {
                      const result = await action.execute(
                        () =>
                          api.updateIdentity(identity.id, {
                            revision: identity.revision,
                            role,
                            nickname: nickname.trim(),
                          }),
                        "用户身份信息已保存。",
                      );
                      if (result.ok) {
                        setDraft(null);
                        resource.refresh();
                      }
                    }}
                  >
                    保存修改
                  </Button>
                </div>
              </>
            )}
          </>
        )}
        <ActionFeedback error={action.error} success={action.success} />
      </div>
    </Dialog>
  );
}
