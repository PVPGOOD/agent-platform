import { useCallback, useState } from "react";
import type { ApiClient, IdentityView } from "@agent-platform/api-contracts";
import { ActionFeedback, PageHeader, Section } from "../components/Layout.js";
import { Button } from "../components/ui/Button.js";
import { Dialog } from "../components/ui/Dialog.js";
import { LoadError, Skeleton } from "../components/ui/Feedback.js";
import { Input } from "../components/ui/Fields.js";
import { useAction } from "../hooks/useAction.js";
import { useResource } from "../hooks/useResource.js";

const roles = {
  member: "成员",
  admin: "管理员",
  owner: "所有者",
} satisfies Record<IdentityView["role"], string>;
const shortenedGroupId = (id: string) =>
  id.length > 22 ? `${id.slice(0, 15)}…${id.slice(-5)}` : id;

export function Identities({ api }: { api: ApiClient }) {
  const resource = useResource(useCallback(() => api.identities(), [api]));
  const action = useAction();
  const dialogAction = useAction();
  const [filter, setFilter] = useState("");
  const [platform, setPlatform] = useState("");
  const [groupKey, setGroupKey] = useState("");
  const [saved, setSaved] = useState<Record<string, IdentityView>>({});
  const [editing, setEditing] = useState<{ id: string; mode: "link" | "remove" } | null>(null);
  const [linkedTo, setLinkedTo] = useState("");
  const allUsers = (resource.data ?? []).map((user) => {
    const updated = saved[user.id];
    return updated && updated.revision > user.revision ? { ...user, ...updated } : user;
  });
  const platforms = new Map<string, number>();
  for (const user of allUsers)
    platforms.set(user.platform, (platforms.get(user.platform) ?? 0) + 1);
  const activePlatform = platforms.has(platform) ? platform : "";
  const platformUsers = activePlatform
    ? allUsers.filter((user) => user.platform === activePlatform)
    : allUsers;
  const groups = new Map<string, NonNullable<IdentityView["groups"]>[number] & { count: number }>();
  for (const user of platformUsers) {
    for (const group of user.groups ?? []) {
      const existing = groups.get(group.key);
      if (existing) existing.count++;
      else groups.set(group.key, { ...group, count: 1 });
    }
  }
  const activeGroup = groups.get(groupKey);
  const groupUsers = activeGroup
    ? platformUsers.filter((user) => user.groups?.some((group) => group.key === activeGroup.key))
    : platformUsers;
  const query = filter.trim().toLowerCase();
  const users = groupUsers.filter((user) =>
    [
      user.nickname,
      `${user.platform}:${user.userId}`,
      ...(user.groups ?? []).flatMap(({ id, name }) => [id, name]),
    ].some((value) => value.toLowerCase().includes(query)),
  );
  const selected = allUsers.find((user) => user.id === editing?.id);
  const linkOptions = selected
    ? allUsers.filter(
        (user) => user.platform === selected.platform && user.id !== selected.id && !user.linkedTo,
      )
    : [];
  const closeEditor = () => {
    setEditing(null);
    dialogAction.reset();
  };

  return (
    <>
      <PageHeader
        title="连接器用户与身份"
        description="查看历史消息中识别的连接器用户与当前平台角色。角色切换后立即保存。"
      />
      <Section
        title="身份映射"
        description="平台、用户 ID 和群名来自连接器。可在此修改平台角色或关联同一个人的不同 ID。"
        action={
          <Button
            disabled={action.pending || resource.loading}
            onClick={() => {
              action.reset();
              setSaved({});
              resource.refresh();
            }}
          >
            刷新列表
          </Button>
        }
      >
        <div className="identity-layout">
          <nav className="identity-filter model-group-nav" aria-label="按平台和群筛选">
            <p className="caption">连接器平台</p>
            <Button
              variant="ghost"
              shape="rounded"
              aria-pressed={!activePlatform}
              onClick={() => {
                setPlatform("");
                setGroupKey("");
              }}
            >
              <span>全部平台</span>
              <span className="caption numeric">{allUsers.length}</span>
            </Button>
            {[...platforms].map(([name, count]) => (
              <Button
                key={name}
                variant="ghost"
                shape="rounded"
                aria-pressed={name === activePlatform}
                onClick={() => {
                  setPlatform(name);
                  setGroupKey("");
                }}
              >
                <span>{name}</span>
                <span className="caption numeric">{count}</span>
              </Button>
            ))}
            {groups.size > 0 && (
              <>
                <p className="caption identity-filter__heading">按群 ID</p>
                <Button
                  variant="ghost"
                  shape="rounded"
                  aria-pressed={!activeGroup}
                  onClick={() => setGroupKey("")}
                >
                  所有会话
                </Button>
                {[...groups.values()].map(({ key, name, id, connectorId, count }) => (
                  <Button
                    key={key}
                    variant="ghost"
                    shape="rounded"
                    title={`${id} · ${connectorId}`}
                    aria-label={`${name === id ? "" : `${name} · `}${id} · ${count} 位用户`}
                    aria-pressed={key === activeGroup?.key}
                    onClick={() => setGroupKey(key)}
                  >
                    <span className="identity-filter__group">
                      <span>{name === id ? shortenedGroupId(id) : name}</span>
                      {name !== id && (
                        <span className="caption numeric">{shortenedGroupId(id)}</span>
                      )}
                    </span>
                    <span className="caption numeric">{count}</span>
                  </Button>
                ))}
              </>
            )}
          </nav>
          <div className="surface-body compact-stack">
            {resource.error && <LoadError message={resource.error} retry={resource.refresh} />}
            {resource.loading && <Skeleton rows={3} />}
            {!resource.loading && !resource.error && allUsers.length === 0 && (
              <p className="caption">暂无已识别的用户。连接器收到用户消息后会自动加入列表。</p>
            )}
            {allUsers.length > 0 && (
              <Input
                label="筛选用户"
                value={filter}
                onChange={(event) => setFilter(event.target.value)}
                placeholder="昵称、用户 ID、群名或群 ID"
              />
            )}
            {allUsers.length > 0 && (
              <p className="caption">
                {users.length
                  ? `${activeGroup ? `${activeGroup.name} · ${activeGroup.id} · ` : ""}显示 ${users.length} / ${groupUsers.length} 位用户`
                  : "没有匹配的用户。"}
              </p>
            )}
            <ActionFeedback error={action.error} success={action.success} />
            {users.length > 0 && (
              <ul className="identity-list">
                {users.map((identity) => {
                  const primary = allUsers.find((user) => user.id === identity.linkedTo);
                  return (
                    <li key={identity.id}>
                      <div className="identity-list__user">
                        <strong>{identity.nickname}</strong>
                        <span className="caption">{`${identity.platform}:${identity.userId}`}</span>
                        {!activeGroup && identity.groups?.length ? (
                          <span className="caption">
                            群聊：
                            {identity.groups
                              .map(({ name, id }) => (name === id ? id : `${name}（${id}）`))
                              .join("、")}
                          </span>
                        ) : null}
                        {primary && (
                          <span className="caption">
                            已关联：{primary.nickname} · {primary.userId}
                          </span>
                        )}
                      </div>
                      <label className="ui-field identity-list__role">
                        <span>平台角色</span>
                        <select
                          className="ui-input"
                          aria-label={`${identity.nickname}（${identity.platform}:${identity.userId}）的平台角色`}
                          value={identity.role}
                          disabled={action.pending || !!resource.error}
                          onChange={async (event) => {
                            const role = event.target.value as IdentityView["role"];
                            const result = await action.execute(
                              () =>
                                api.updateIdentity(identity.id, {
                                  revision: identity.revision,
                                  role,
                                }),
                              `${identity.nickname}的平台角色已设为${roles[role]}。`,
                            );
                            if (result.ok)
                              setSaved((previous) => ({
                                ...previous,
                                [identity.id]: result.value,
                              }));
                            resource.refresh();
                          }}
                        >
                          {Object.entries(roles).map(([value, label]) => (
                            <option value={value} key={value}>
                              {label}
                            </option>
                          ))}
                        </select>
                      </label>
                      <div className="identity-list__actions row">
                        <Button
                          variant="ghost"
                          disabled={
                            action.pending ||
                            !!resource.error ||
                            allUsers.some((user) => user.linkedTo === identity.id)
                          }
                          onClick={() => {
                            setLinkedTo(identity.linkedTo ?? "");
                            setEditing({ id: identity.id, mode: "link" });
                          }}
                        >
                          {primary ? "编辑关联" : "关联身份"}
                        </Button>
                        <Button
                          variant="ghost"
                          disabled={action.pending || !!resource.error}
                          aria-label={`移除用户：${identity.nickname}（${identity.userId}）`}
                          onClick={() => setEditing({ id: identity.id, mode: "remove" })}
                        >
                          移除
                        </Button>
                      </div>
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
        </div>
      </Section>
      {selected && editing && (
        <Dialog
          open
          title={
            editing.mode === "remove"
              ? `移除 ${selected.nickname}？`
              : `关联 ${selected.nickname} 的身份`
          }
          description={
            editing.mode === "remove"
              ? "移除平台身份和权限映射，保留聊天记录。收到该用户的新消息后会重新以成员身份列出。"
              : "仅在确认两个 ID 属于同一个人时关联。关联后使用所选身份的平台角色。"
          }
          busy={dialogAction.pending}
          onClose={closeEditor}
        >
          <form
            className="compact-stack"
            onSubmit={async (event) => {
              event.preventDefault();
              const result = await dialogAction.execute(async () => {
                if (editing.mode === "remove") await api.deleteIdentity(selected.id);
                else
                  await api.updateIdentity(selected.id, {
                    revision: selected.revision,
                    linkedTo: linkedTo || null,
                  });
              }, "");
              if (result.ok) {
                setSaved({});
                closeEditor();
              }
              resource.refresh();
            }}
          >
            {editing.mode === "link" && (
              <label className="ui-field">
                <span>同平台的已有身份</span>
                <select
                  className="ui-input"
                  value={linkedTo}
                  onChange={(event) => setLinkedTo(event.target.value)}
                >
                  <option value="">不关联</option>
                  {linkOptions.map((user) => (
                    <option key={user.id} value={user.id}>
                      {user.nickname} · {user.groups?.[0]?.name ?? user.platform} · {user.userId}（
                      {roles[user.role]}）
                    </option>
                  ))}
                </select>
              </label>
            )}
            <ActionFeedback error={dialogAction.error} success={null} />
            <div className="form-actions">
              <Button
                onClick={closeEditor}
                disabled={dialogAction.pending}
                data-dialog-initial-focus
              >
                取消
              </Button>
              <Button
                type="submit"
                variant={editing.mode === "remove" ? "danger" : "primary"}
                loading={dialogAction.pending}
                disabled={editing.mode === "link" && linkedTo === (selected.linkedTo ?? "")}
              >
                {editing.mode === "remove" ? "确认移除" : "保存关联"}
              </Button>
            </div>
          </form>
        </Dialog>
      )}
    </>
  );
}
