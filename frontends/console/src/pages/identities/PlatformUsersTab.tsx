import { useMemo, useState } from "react";
import type { ApiClient, PlatformUserView } from "@agent-platform/api-contracts";
import { AlertTriangle, Pencil, Plus, Search, Sparkles, Trash2, Users } from "lucide-react";
import { ActionFeedback, Section } from "../../components/Layout.js";
import { Button } from "../../components/ui/Button.js";
import { Dialog } from "../../components/ui/Dialog.js";
import { Badge, EmptyState, LoadError, Skeleton } from "../../components/ui/Feedback.js";
import { Select } from "../../components/ui/Select.js";
import { useAction } from "../../hooks/useAction.js";
import type { useResource } from "../../hooks/useResource.js";
import { number } from "../../lib/format.js";
import { roleLabels, roleOptions, roleTones, type RoleKey } from "./identity-model.js";
import { UserEditorDialog } from "./UserEditorDialog.js";

export function PlatformUsersTab({
  api,
  resource,
  primaryUsers,
  conflictCount,
  onGoMapping,
  onChanged,
}: {
  api: ApiClient;
  resource: ReturnType<typeof useResource<PlatformUserView[]>>;
  primaryUsers: readonly PlatformUserView[];
  conflictCount: number;
  onGoMapping(): void;
  onChanged(msg: string): void;
}) {
  const [roleFilter, setRoleFilter] = useState<"all" | RoleKey>("all");
  const [query, setQuery] = useState("");
  const [creating, setCreating] = useState(false);
  const [editing, setEditing] = useState<PlatformUserView | null>(null);
  const [deleting, setDeleting] = useState<PlatformUserView | null>(null);
  const [updatingRoleUserId, setUpdatingRoleUserId] = useState<string | null>(null);
  const [consolidatingUserId, setConsolidatingUserId] = useState<string | null>(null);
  const action = useAction();

  const roleCounts = useMemo(
    () => ({
      owner: primaryUsers.filter((u) => u.role === "owner").length,
      admin: primaryUsers.filter((u) => u.role === "admin").length,
      member: primaryUsers.filter((u) => u.role === "member").length,
    }),
    [primaryUsers],
  );

  const term = query.trim().toLowerCase();
  const visibleUsers = useMemo(
    () =>
      primaryUsers.filter((u) => {
        if (roleFilter !== "all" && u.role !== roleFilter) return false;
        if (!term) return true;
        return [u.displayName, u.notes, roleLabels[u.role], u.role].some((s) =>
          s.toLowerCase().includes(term),
        );
      }),
    [primaryUsers, roleFilter, term],
  );

  async function handleRoleChange(user: PlatformUserView, nextRole: RoleKey) {
    if (nextRole === user.role) return;
    setUpdatingRoleUserId(user.id);
    try {
      const res = await action.execute(
        () =>
          api.updateUser(user.id, {
            revision: user.revision,
            role: nextRole,
          }),
        "身份组已更新",
      );
      if (!res.ok) return;
      onChanged(`已将「${user.displayName}」的身份组设为「${roleLabels[nextRole]}」`);
    } finally {
      setUpdatingRoleUserId(null);
    }
  }

  async function handleConsolidate(user: PlatformUserView) {
    setConsolidatingUserId(user.id);
    try {
      const res = await action.execute(
        () => api.consolidateUserMemories(user.id),
        "记忆归并已完成",
      );
      if (!res.ok) return;
      const { consolidated, updated, retired, usedModel } = res.value;
      if (!usedModel) {
        onChanged("尚未配置 system.memory 模型，未执行 LLM 记忆归并。");
        return;
      }
      onChanged(
        consolidated
          ? `已整理「${user.displayName}」的记忆：更新 ${updated} 条，退役 ${retired} 条`
          : `「${user.displayName}」的记忆当前无冲突或重复条目`,
      );
    } finally {
      setConsolidatingUserId(null);
    }
  }

  async function confirmDelete() {
    if (!deleting) return;
    const target = deleting;
    const res = await action.execute(() => api.deleteUser(target.id), "平台用户已删除");
    if (!res.ok) return;
    setDeleting(null);
    onChanged(`已删除平台用户「${target.displayName}」`);
  }

  return (
    <Section
      title="平台用户与身份组"
      description="统一为平台用户分配身份组（所有者 / 管理员 / 成员）、维护备注与整理个人记忆；权限将自动生效于该用户绑定的全部账号。"
      action={
        <Button variant="primary" onClick={() => setCreating(true)}>
          <Plus size={15} strokeWidth={1.75} aria-hidden="true" />
          新建平台用户
        </Button>
      }
    >
      <div className="memory-toolbar">
        <div className="memory-filter-group" role="group" aria-label="按身份组筛选">
          {(
            [
              ["all", "全部身份组", primaryUsers.length],
              ["owner", "所有者", roleCounts.owner],
              ["admin", "管理员", roleCounts.admin],
              ["member", "成员", roleCounts.member],
            ] as const
          ).map(([key, label, count]) => (
            <button
              key={key}
              type="button"
              className="memory-member-pill"
              aria-pressed={roleFilter === key}
              onClick={() => setRoleFilter(key)}
            >
              <span>{label}</span>
              <span className="caption numeric">{number(count)}</span>
            </button>
          ))}
        </div>
        <div className="memory-toolbar-actions">
          <div className="memory-search">
            <Search size={14} strokeWidth={1.75} aria-hidden="true" />
            <input
              type="search"
              className="ui-input"
              aria-label="搜索平台用户或备注"
              placeholder="搜索用户名或备注"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
          </div>
        </div>
      </div>

      <ActionFeedback error={action.error} success={null} />
      {resource.error && <LoadError message={resource.error} retry={resource.refresh} />}

      {conflictCount > 0 && (
        <div className="surface-body" style={{ paddingBottom: 0 }}>
          <div className="mapping-undo-strip" role="status">
            <div className="inline-heading">
              <AlertTriangle size={15} strokeWidth={1.75} aria-hidden="true" />
              <span>
                尚有 <strong className="numeric">{number(conflictCount)}</strong>{" "}
                个外部账号存在同名冲突，建议先在「用户映射」中归并。
              </span>
            </div>
            <Button variant="secondary" onClick={onGoMapping}>
              前往用户映射
            </Button>
          </div>
        </div>
      )}

      {!resource.data && resource.loading ? (
        <div className="surface-body">
          <Skeleton rows={4} />
        </div>
      ) : visibleUsers.length === 0 ? (
        <EmptyState
          icon={Users}
          title={primaryUsers.length === 0 ? "还没有平台用户" : "该身份组下暂无用户"}
          description={
            primaryUsers.length === 0
              ? "可点击右上角新建平台用户，或等待连接器同步。"
              : "换个身份组筛选或搜索关键词。"
          }
        />
      ) : (
        <div className="surface-body">
          <div className="mapping-user-grid">
            {visibleUsers.map((user) => (
              <article key={user.id} className="mapping-user-card">
                <div className="mapping-user-head">
                  <div className="compact-stack" style={{ minWidth: 0 }}>
                    <div className="mapping-user-identity">
                      <strong className="word-wrap">{user.displayName}</strong>
                      <Badge tone={roleTones[user.role]}>{roleLabels[user.role]}</Badge>
                      <span className="caption numeric">
                        已绑定 {number(user.accounts.length)} 个账号
                      </span>
                      <span className="caption numeric">
                        · 活跃记忆 {number(user.activeMemoryCount)}
                        {user.retiredMemoryCount > 0
                          ? ` / 退役 ${number(user.retiredMemoryCount)}`
                          : ""}
                      </span>
                    </div>
                    {user.notes && <p className="caption word-wrap">{user.notes}</p>}
                  </div>

                  <div className="inline-actions" style={{ flexWrap: "wrap" }}>
                    <div style={{ minWidth: "9.5rem" }}>
                      <Select
                        label="身份组"
                        value={user.role}
                        disabled={updatingRoleUserId === user.id || action.pending}
                        onValueChange={(v) => void handleRoleChange(user, v as RoleKey)}
                        options={roleOptions}
                      />
                    </div>
                    {user.activeMemoryCount > 0 && (
                      <Button
                        variant="ghost"
                        loading={consolidatingUserId === user.id}
                        disabled={action.pending}
                        onClick={() => void handleConsolidate(user)}
                        title="按时间权重整理并归并该用户的记忆"
                      >
                        <Sparkles size={14} strokeWidth={1.75} aria-hidden="true" />
                        整理记忆
                      </Button>
                    )}
                    <Button variant="ghost" onClick={() => setEditing(user)}>
                      <Pencil size={14} strokeWidth={1.75} aria-hidden="true" />
                      编辑
                    </Button>
                    <Button
                      variant="ghost"
                      aria-label={`删除 ${user.displayName}`}
                      onClick={() => setDeleting(user)}
                    >
                      <Trash2 size={14} strokeWidth={1.75} aria-hidden="true" />
                    </Button>
                  </div>
                </div>
              </article>
            ))}
          </div>
        </div>
      )}

      {creating && (
        <UserEditorDialog
          api={api}
          onClose={() => setCreating(false)}
          onSaved={(msg) => {
            setCreating(false);
            onChanged(msg);
          }}
        />
      )}
      {editing && (
        <UserEditorDialog
          api={api}
          user={editing}
          onClose={() => setEditing(null)}
          onSaved={(msg) => {
            setEditing(null);
            onChanged(msg);
          }}
        />
      )}
      {deleting && (
        <Dialog
          open
          busy={action.pending}
          onClose={() => setDeleting(null)}
          title={`删除平台用户「${deleting.displayName}」？`}
          description="将移除该平台用户及其账号映射记录（历史消息归档保留）。"
        >
          <div className="compact-stack">
            <ActionFeedback error={action.error} success={null} />
            <div className="form-actions">
              <Button data-dialog-initial-focus onClick={() => setDeleting(null)}>
                取消
              </Button>
              <Button
                variant="danger"
                loading={action.pending}
                onClick={() => void confirmDelete()}
              >
                确认删除
              </Button>
            </div>
          </div>
        </Dialog>
      )}
    </Section>
  );
}
