import { useMemo, useState } from "react";
import type { ApiClient, PlatformGroupView, PlatformUserView } from "@agent-platform/api-contracts";
import { Bell, BellOff, MessageSquare, Pencil, Search } from "lucide-react";
import { ActionFeedback, Section } from "../../components/Layout.js";
import { Button } from "../../components/ui/Button.js";
import { Badge, EmptyState, LoadError, Skeleton } from "../../components/ui/Feedback.js";
import { useAction } from "../../hooks/useAction.js";
import type { useResource } from "../../hooks/useResource.js";
import { dateTime, number } from "../../lib/format.js";
import {
  AssignAccountToUserDialog,
  ConfirmMergeDialog,
  GroupEditorDialog,
  type PendingMergeConfirmation,
} from "./GroupDialogs.js";

export function GroupsTab({
  api,
  resource,
  users,
  allUsers,
  onChanged,
}: {
  api: ApiClient;
  resource: ReturnType<typeof useResource<PlatformGroupView[]>>;
  users: readonly PlatformUserView[];
  allUsers: readonly PlatformUserView[];
  onChanged(msg: string): void;
}) {
  const [kindFilter, setKindFilter] = useState<"all" | "group" | "private">("all");
  const [query, setQuery] = useState("");
  const [editing, setEditing] = useState<PlatformGroupView | null>(null);
  const [mergingAccount, setMergingAccount] = useState<{
    accountId: string;
    label: string;
    currentUserId: string | null;
    sourceActiveMemories: number;
    sourceRetiredMemories: number;
  } | null>(null);
  const [pendingConfirm, setPendingConfirm] = useState<PendingMergeConfirmation | null>(null);
  const toggleNoticeAction = useAction();
  const bindAction = useAction();

  const groups = resource.data ?? [];
  const userById = useMemo(() => new Map(allUsers.map((u) => [u.id, u] as const)), [allUsers]);
  const term = query.trim().toLowerCase();
  const visible = useMemo(
    () =>
      groups.filter((g) => {
        if (kindFilter !== "all" && g.kind !== kindFilter) return false;
        if (!term) return true;
        return [
          g.name,
          g.externalGroupId,
          g.platform,
          g.notes,
          ...g.members.flatMap((m) => [m.displayName, m.accountNickname, m.externalUserId]),
        ].some((s) => s.toLowerCase().includes(term));
      }),
    [groups, kindFilter, term],
  );

  async function toggleGroupNotice(group: PlatformGroupView) {
    const next = !group.updateNotices;
    const res = await toggleNoticeAction.execute(
      () =>
        api.updateGroup(group.conversationKey, {
          revision: group.revision,
          updateNotices: next,
        }),
      next ? "已开启更新通知" : "已关闭更新通知",
    );
    if (!res.ok) return;
    onChanged(`已${next ? "开启" : "关闭"}群「${group.name}」的平台更新通知`);
  }

  async function executeGroupBind(
    targetUser: PlatformUserView,
    accountId: string,
    consolidate: boolean,
  ) {
    const res = await bindAction.execute(
      () => api.bindUserAccount(targetUser.id, accountId, consolidate),
      "成员映射已更新",
    );
    if (!res.ok) return;
    onChanged(
      `已映射到平台身份「${targetUser.displayName}」，迁移 ${number(res.value.migratedMemoryCount)} 条记忆`,
    );
  }

  return (
    <Section
      title="群聊与会话"
      description="统一管理平台群聊名称、更新通知订阅与成员映射，Agent 与更新通知直接消费此处配置。"
    >
      <div className="memory-toolbar">
        <div className="memory-filter-group" role="group" aria-label="按会话类型筛选">
          {(
            [
              ["all", "全部", groups.length],
              ["group", "群聊", groups.filter((g) => g.kind === "group").length],
              ["private", "私聊", groups.filter((g) => g.kind === "private").length],
            ] as const
          ).map(([key, label, count]) => (
            <button
              key={key}
              type="button"
              className="memory-member-pill"
              aria-pressed={kindFilter === key}
              onClick={() => setKindFilter(key)}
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
              aria-label="搜索群聊名称或成员"
              placeholder="搜索群名、成员、备注"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
          </div>
        </div>
      </div>

      <ActionFeedback error={toggleNoticeAction.error ?? bindAction.error} success={null} />
      {resource.error && <LoadError message={resource.error} retry={resource.refresh} />}
      {!resource.data && resource.loading ? (
        <div className="surface-body">
          <Skeleton rows={4} />
        </div>
      ) : visible.length === 0 ? (
        <EmptyState
          icon={MessageSquare}
          title={groups.length === 0 ? "还没有群聊或会话" : "没有匹配的群聊"}
          description="连接器收到群消息后会自动同步到这里。"
        />
      ) : (
        <div className="surface-body">
          <div className="mapping-group-list">
            {visible.map((group) => (
              <article key={group.conversationKey} className="mapping-group-card">
                <div className="mapping-user-head">
                  <div className="mapping-user-identity">
                    <strong className="word-wrap">{group.name}</strong>
                    <Badge tone={group.kind === "group" ? "accent" : "neutral"}>
                      {group.kind === "group" ? "群聊" : "私聊"}
                    </Badge>
                    <Badge tone="neutral">{group.platform}</Badge>
                    {group.nameLocked && <Badge tone="neutral">已锁别名</Badge>}
                    {group.kind === "group" && group.updateNotices && (
                      <Badge tone="accent">更新通知</Badge>
                    )}
                  </div>
                  <div className="inline-actions">
                    {group.kind === "group" && (
                      <Button
                        variant="ghost"
                        disabled={toggleNoticeAction.pending}
                        onClick={() => void toggleGroupNotice(group)}
                      >
                        {group.updateNotices ? (
                          <BellOff size={14} strokeWidth={1.75} aria-hidden="true" />
                        ) : (
                          <Bell size={14} strokeWidth={1.75} aria-hidden="true" />
                        )}
                        {group.updateNotices ? "关闭通知" : "开启通知"}
                      </Button>
                    )}
                    <Button variant="ghost" onClick={() => setEditing(group)}>
                      <Pencil size={14} strokeWidth={1.75} aria-hidden="true" />
                      编辑
                    </Button>
                  </div>
                </div>
                <div className="inline-heading caption" style={{ flexWrap: "wrap" }}>
                  <span className="numeric">成员 {number(group.memberCount)}</span>
                  <span>·</span>
                  <span className="numeric">活跃记忆 {number(group.activeMemoryCount)}</span>
                  <span>·</span>
                  <span>最近活跃 {dateTime(group.lastActiveAt)}</span>
                  {group.notes && (
                    <>
                      <span>·</span>
                      <span className="word-wrap">{group.notes}</span>
                    </>
                  )}
                </div>
                {group.members.length > 0 && (
                  <div className="mapping-group-members">
                    {group.members.map((m) => {
                      const owner = m.platformUserId ? userById.get(m.platformUserId) : undefined;
                      return (
                        <div className="mapping-member-chip" key={m.accountId}>
                          <span className="word-wrap">{m.displayName}</span>
                          {m.groupRole && <span className="caption">({m.groupRole})</span>}
                          <Button
                            variant="ghost"
                            onClick={() =>
                              setMergingAccount({
                                accountId: m.accountId,
                                label: `${m.displayName} (${m.platform})`,
                                currentUserId: m.platformUserId,
                                sourceActiveMemories: owner?.activeMemoryCount ?? 0,
                                sourceRetiredMemories: owner?.retiredMemoryCount ?? 0,
                              })
                            }
                          >
                            调整映射
                          </Button>
                        </div>
                      );
                    })}
                  </div>
                )}
              </article>
            ))}
          </div>
        </div>
      )}

      {editing && (
        <GroupEditorDialog
          api={api}
          group={editing}
          onClose={() => setEditing(null)}
          onSaved={(msg) => {
            setEditing(null);
            onChanged(msg);
          }}
        />
      )}
      {mergingAccount && (
        <AssignAccountToUserDialog
          api={api}
          account={mergingAccount}
          users={users}
          defaultConsolidate
          onClose={() => setMergingAccount(null)}
          onSelectTarget={(targetUser, consolidate) => {
            const src = mergingAccount;
            setMergingAccount(null);
            if (src.sourceActiveMemories + src.sourceRetiredMemories > 0) {
              setPendingConfirm({
                accountId: src.accountId,
                sourceLabel: src.label,
                sourceActiveMemories: src.sourceActiveMemories,
                sourceRetiredMemories: src.sourceRetiredMemories,
                targetUser,
              });
            } else {
              void executeGroupBind(targetUser, src.accountId, consolidate);
            }
          }}
        />
      )}
      {pendingConfirm && (
        <ConfirmMergeDialog
          pending={pendingConfirm}
          defaultConsolidate
          busy={bindAction.pending}
          error={bindAction.error}
          onClose={() => setPendingConfirm(null)}
          onConfirm={async (consolidate) => {
            const current = pendingConfirm;
            setPendingConfirm(null);
            await executeGroupBind(current.targetUser, current.accountId, consolidate);
          }}
        />
      )}
    </Section>
  );
}
