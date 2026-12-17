import { useCallback, useMemo, useRef, useState, type DragEvent } from "react";
import type {
  ApiClient,
  PlatformGroupView,
  PlatformUserAccountView,
  PlatformUserView,
  UserMergeRecordView,
} from "@agent-platform/api-contracts";
import {
  AlertTriangle,
  Bell,
  BellOff,
  CheckCircle2,
  GripVertical,
  Link2,
  MessageSquare,
  Pencil,
  Plug,
  Plus,
  RefreshCw,
  RotateCcw,
  Search,
  Shield,
  Sparkles,
  Trash2,
  Unlink,
  UserPlus,
  Users,
} from "lucide-react";
import { ActionFeedback, PageHeader, Section } from "../components/Layout.js";
import { Button } from "../components/ui/Button.js";
import { Dialog } from "../components/ui/Dialog.js";
import { Badge, EmptyState, LoadError, Skeleton } from "../components/ui/Feedback.js";
import { Checkbox, Input, Textarea } from "../components/ui/Fields.js";
import { Select } from "../components/ui/Select.js";
import { useAction } from "../hooks/useAction.js";
import { useResource } from "../hooks/useResource.js";
import { dateTime, number } from "../lib/format.js";

type RoleKey = PlatformUserView["role"];
type IdentitiesTab = "mapping" | "users" | "groups";

type DragPayload = {
  kind: "account";
  accountId: string;
  fromUserId: string;
  label: string;
  sourceActiveMemories: number;
  sourceRetiredMemories: number;
};

type PendingMergeConfirmation = {
  accountId: string;
  sourceLabel: string;
  sourceActiveMemories: number;
  sourceRetiredMemories: number;
  targetUser: PlatformUserView;
};

const roleLabels: Record<RoleKey, string> = {
  owner: "所有者",
  admin: "管理员",
  member: "成员",
};

const rolePriority: Record<RoleKey, number> = {
  owner: 3,
  admin: 2,
  member: 1,
};

const roleTones: Record<RoleKey, "accent" | "warning" | "neutral"> = {
  owner: "accent",
  admin: "warning",
  member: "neutral",
};

const roleOptions = [
  { value: "member", label: "成员（member）" },
  { value: "admin", label: "管理员（admin）" },
  { value: "owner", label: "所有者（owner）" },
];

const DRAG_MIME = "application/x-agent-platform-user-map";

function shorten(value: string, max = 16): string {
  return value.length <= max ? value : `${value.slice(0, max - 4)}…${value.slice(-3)}`;
}

function comparePrimaryPriority(a: PlatformUserView, b: PlatformUserView): number {
  return (
    rolePriority[b.role] - rolePriority[a.role] ||
    b.activeMemoryCount + b.retiredMemoryCount - (a.activeMemoryCount + a.retiredMemoryCount) ||
    b.accounts.length - a.accounts.length ||
    a.createdAt.localeCompare(b.createdAt)
  );
}

function partitionUsersByUniqueness(users: readonly PlatformUserView[]) {
  const groups = new Map<string, PlatformUserView[]>();
  for (const u of users) {
    const key = u.displayName.trim().toLowerCase() || u.id;
    const list = groups.get(key) ?? [];
    list.push(u);
    groups.set(key, list);
  }
  const primaryUsers: PlatformUserView[] = [];
  const secondaryUsers: PlatformUserView[] = [];
  const primaryByName = new Map<string, PlatformUserView>();
  for (const [key, list] of groups.entries()) {
    const sorted = [...list].sort(comparePrimaryPriority);
    const head = sorted[0]!;
    primaryUsers.push(head);
    primaryByName.set(key, head);
    for (const extra of sorted.slice(1)) {
      secondaryUsers.push(extra);
    }
  }
  primaryUsers.sort(
    (a, b) =>
      rolePriority[b.role] - rolePriority[a.role] ||
      b.activeMemoryCount - a.activeMemoryCount ||
      a.displayName.localeCompare(b.displayName),
  );
  return { primaryUsers, secondaryUsers, primaryByName };
}

export function Identities({ api }: { api: ApiClient }) {
  const [tab, setTab] = useState<IdentitiesTab>("mapping");
  const usersRes = useResource(
    useCallback(() => api.users(), [api]),
    undefined,
    { scope: api, key: "platform:users" },
  );
  const mergesRes = useResource(
    useCallback(() => api.userMerges(), [api]),
    undefined,
    { scope: api, key: "platform:user-merges" },
  );
  const groupsRes = useResource(
    useCallback(() => api.groups(), [api]),
    undefined,
    { scope: api, key: "platform:groups" },
  );
  const [notice, setNotice] = useState("");

  const users = usersRes.data ?? [];
  const { primaryUsers, secondaryUsers, primaryByName } = useMemo(
    () => partitionUsersByUniqueness(users),
    [users],
  );
  const conflictCount = useMemo(
    () => secondaryUsers.reduce((sum, u) => sum + u.accounts.length, 0),
    [secondaryUsers],
  );

  const refreshAll = () => {
    usersRes.refresh();
    mergesRes.refresh();
    groupsRes.refresh();
  };

  return (
    <>
      <PageHeader
        title="用户与群管理"
        description="分离外部账号冲突映射、平台用户身份组权限与群聊管理，确保平台消费唯一规范身份。"
        action={
          <Button variant="ghost" onClick={refreshAll}>
            <RefreshCw size={16} strokeWidth={1.75} aria-hidden="true" />
            刷新
          </Button>
        }
      />
      <div className="stack">
        <ActionFeedback error={null} success={notice || null} />
        <div className="memory-tabs" role="tablist" aria-label="用户与群管理分区">
          <button
            type="button"
            role="tab"
            className="memory-tab"
            aria-selected={tab === "mapping"}
            onClick={() => {
              setTab("mapping");
              setNotice("");
            }}
          >
            <Link2 size={15} strokeWidth={1.75} aria-hidden="true" />
            <span>用户映射</span>
            {conflictCount > 0 ? (
              <Badge tone="warning">
                <span className="numeric">{number(conflictCount)}</span>
              </Badge>
            ) : (
              <span className="caption numeric">0</span>
            )}
          </button>
          <button
            type="button"
            role="tab"
            className="memory-tab"
            aria-selected={tab === "users"}
            onClick={() => {
              setTab("users");
              setNotice("");
            }}
          >
            <Shield size={15} strokeWidth={1.75} aria-hidden="true" />
            <span>平台用户管理</span>
            <span className="caption numeric">{number(primaryUsers.length)}</span>
          </button>
          <button
            type="button"
            role="tab"
            className="memory-tab"
            aria-selected={tab === "groups"}
            onClick={() => {
              setTab("groups");
              setNotice("");
            }}
          >
            <MessageSquare size={15} strokeWidth={1.75} aria-hidden="true" />
            <span>群聊与会话</span>
            <span className="caption numeric">{number(groupsRes.data?.length ?? 0)}</span>
          </button>
        </div>

        {tab === "mapping" ? (
          <AccountMappingTab
            api={api}
            resource={usersRes}
            primaryUsers={primaryUsers}
            secondaryUsers={secondaryUsers}
            primaryByName={primaryByName}
            merges={mergesRes.data ?? []}
            onChanged={(msg) => {
              setNotice(msg);
              refreshAll();
            }}
          />
        ) : tab === "users" ? (
          <PlatformUsersTab
            api={api}
            resource={usersRes}
            primaryUsers={primaryUsers}
            conflictCount={conflictCount}
            onGoMapping={() => setTab("mapping")}
            onChanged={(msg) => {
              setNotice(msg);
              refreshAll();
            }}
          />
        ) : (
          <GroupsTab
            api={api}
            resource={groupsRes}
            users={primaryUsers}
            allUsers={users}
            onChanged={(msg) => {
              setNotice(msg);
              refreshAll();
            }}
          />
        )}
      </div>
    </>
  );
}

/**
 * Tab 1: Account Mapping Workbench
 * Left: Unresolved conflicts (or all external accounts on toggle), grouped by connector.
 * Right: Unique canonical Platform Identities as clean drag-and-drop targets + bound account unbind.
 */
function AccountMappingTab({
  api,
  resource,
  primaryUsers,
  secondaryUsers,
  primaryByName,
  merges,
  onChanged,
}: {
  api: ApiClient;
  resource: ReturnType<typeof useResource<PlatformUserView[]>>;
  primaryUsers: readonly PlatformUserView[];
  secondaryUsers: readonly PlatformUserView[];
  primaryByName: ReadonlyMap<string, PlatformUserView>;
  merges: readonly UserMergeRecordView[];
  onChanged(msg: string): void;
}) {
  const [query, setQuery] = useState("");
  const [connectorFilter, setConnectorFilter] = useState("");
  const [showAllAccounts, setShowAllAccounts] = useState(false);
  const [autoConsolidate, setAutoConsolidate] = useState(true);
  const [promotingConflict, setPromotingConflict] = useState<PlatformUserView | null>(null);
  const [bindingAccount, setBindingAccount] = useState<{
    accountId: string;
    label: string;
    currentUserId: string;
    sourceActiveMemories: number;
    sourceRetiredMemories: number;
  } | null>(null);
  const [pendingConfirm, setPendingConfirm] = useState<PendingMergeConfirmation | null>(null);
  const [undoingMergeId, setUndoingMergeId] = useState<string | null>(null);

  const dragRef = useRef<DragPayload | null>(null);
  const [dragging, setDragging] = useState<DragPayload | null>(null);
  const [dropTargetId, setDropTargetId] = useState<string | null>(null);
  const action = useAction();

  const users = resource.data ?? [];
  const secondaryIds = useMemo(() => new Set(secondaryUsers.map((u) => u.id)), [secondaryUsers]);

  type EnrichedAccount = PlatformUserAccountView & {
    ownerUser: PlatformUserView;
    isConflict: boolean;
    matchingPrimary: PlatformUserView | null;
  };

  const allAccounts = useMemo<EnrichedAccount[]>(() => {
    const list: EnrichedAccount[] = [];
    for (const u of users) {
      const isConflict = secondaryIds.has(u.id);
      const matchingPrimary = isConflict
        ? (primaryByName.get(u.displayName.trim().toLowerCase()) ?? null)
        : null;
      for (const acc of u.accounts) {
        list.push({ ...acc, ownerUser: u, isConflict, matchingPrimary });
      }
    }
    return list;
  }, [users, secondaryIds, primaryByName]);

  const conflictAccounts = useMemo(() => allAccounts.filter((a) => a.isConflict), [allAccounts]);

  const connectors = useMemo(() => {
    const map = new Map<string, number>();
    for (const acc of allAccounts) {
      map.set(acc.platform, (map.get(acc.platform) ?? 0) + 1);
    }
    return [...map.entries()].sort((a, b) => b[1] - a[1]);
  }, [allAccounts]);

  const term = query.trim().toLowerCase();

  const leftGroupedAccounts = useMemo(() => {
    const sourceList = showAllAccounts ? allAccounts : conflictAccounts;
    const byPlatform = new Map<string, EnrichedAccount[]>();
    for (const acc of sourceList) {
      if (connectorFilter && acc.platform !== connectorFilter) continue;
      if (term) {
        const hay = [
          acc.nickname,
          acc.externalUserId,
          acc.platform,
          acc.ownerUser.displayName,
          ...acc.groups.map((g) => g.name),
        ]
          .join(" ")
          .toLowerCase();
        if (!hay.includes(term)) continue;
      }
      const list = byPlatform.get(acc.platform) ?? [];
      list.push(acc);
      byPlatform.set(acc.platform, list);
    }
    for (const list of byPlatform.values()) {
      list.sort(
        (a, b) =>
          Number(b.isConflict) - Number(a.isConflict) ||
          a.ownerUser.displayName.localeCompare(b.ownerUser.displayName) ||
          b.ownerUser.activeMemoryCount - a.ownerUser.activeMemoryCount,
      );
    }
    return [...byPlatform.entries()].sort((a, b) => b[1].length - a[1].length);
  }, [allAccounts, conflictAccounts, showAllAccounts, connectorFilter, term]);

  const visiblePrimaryUsers = useMemo(() => {
    return primaryUsers.filter((u) => {
      if (connectorFilter && !u.accounts.some((a) => a.platform === connectorFilter)) return false;
      if (!term) return true;
      const hay = [
        u.displayName,
        ...u.accounts.flatMap((a) => [
          a.platform,
          a.externalUserId,
          a.nickname,
          ...a.groups.map((g) => g.name),
        ]),
      ]
        .join(" ")
        .toLowerCase();
      return hay.includes(term);
    });
  }, [primaryUsers, connectorFilter, term]);

  async function executeBindAccount(
    targetUser: PlatformUserView,
    accountId: string,
    consolidate: boolean,
  ) {
    const res = await action.execute(
      () => api.bindUserAccount(targetUser.id, accountId, consolidate),
      "账号已合并",
    );
    if (!res.ok) return;
    const { migratedMemoryCount, consolidation } = res.value;
    const summary = consolidation?.consolidated
      ? `，并按时间归并记忆（更新 ${consolidation.updated} / 退役 ${consolidation.retired}）`
      : "";
    onChanged(
      `已合并到平台身份「${targetUser.displayName}」，迁移 ${number(migratedMemoryCount)} 条记忆${summary}（可在上方一键撤回）`,
    );
  }

  function requestMergeAccount(
    targetUser: PlatformUserView,
    payload: {
      accountId: string;
      label: string;
      sourceActiveMemories: number;
      sourceRetiredMemories: number;
    },
  ) {
    const hasMemories = payload.sourceActiveMemories > 0 || payload.sourceRetiredMemories > 0;
    if (hasMemories) {
      setPendingConfirm({
        accountId: payload.accountId,
        sourceLabel: payload.label,
        sourceActiveMemories: payload.sourceActiveMemories,
        sourceRetiredMemories: payload.sourceRetiredMemories,
        targetUser,
      });
      return;
    }
    void executeBindAccount(targetUser, payload.accountId, autoConsolidate);
  }

  function startDrag(e: DragEvent, payload: DragPayload) {
    dragRef.current = payload;
    e.dataTransfer.effectAllowed = "move";
    try {
      e.dataTransfer.setData(DRAG_MIME, JSON.stringify(payload));
      e.dataTransfer.setData("text/plain", JSON.stringify(payload));
    } catch {
      // dragRef holds payload synchronously even if custom MIME is restricted.
    }
    requestAnimationFrame(() => {
      if (dragRef.current === payload) setDragging(payload);
    });
  }

  function endDrag() {
    dragRef.current = null;
    setDragging(null);
    setDropTargetId(null);
  }

  function readPayload(e: DragEvent): DragPayload | null {
    if (dragRef.current) return dragRef.current;
    try {
      const raw = e.dataTransfer.getData(DRAG_MIME) || e.dataTransfer.getData("text/plain");
      if (raw) {
        const parsed = JSON.parse(raw) as DragPayload;
        if (parsed && parsed.kind === "account" && parsed.accountId) return parsed;
      }
    } catch {
      // ignore non-app drops
    }
    return null;
  }

  function handleDragOver(e: DragEvent, targetUserId: string) {
    const active = dragRef.current ?? dragging;
    if (active && active.fromUserId === targetUserId) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = "move";
    if (dropTargetId !== targetUserId) setDropTargetId(targetUserId);
  }

  function handleDragLeave(e: DragEvent<HTMLElement>, targetUserId: string) {
    const next = e.relatedTarget as Node | null;
    if (next && e.currentTarget.contains(next)) return;
    if (dropTargetId === targetUserId) setDropTargetId(null);
  }

  function handleDrop(e: DragEvent, targetUser: PlatformUserView) {
    e.preventDefault();
    const payload = readPayload(e);
    endDrag();
    if (!payload || payload.fromUserId === targetUser.id) return;
    requestMergeAccount(targetUser, {
      accountId: payload.accountId,
      label: payload.label,
      sourceActiveMemories: payload.sourceActiveMemories,
      sourceRetiredMemories: payload.sourceRetiredMemories,
    });
  }

  async function handleUndoMerge(merge: UserMergeRecordView) {
    setUndoingMergeId(merge.id);
    try {
      const res = await action.execute(() => api.undoUserMerge(merge.id), "合并已撤回");
      if (!res.ok) return;
      onChanged(
        `已撤回「${merge.movedAccountLabel} → ${merge.targetName}」的合并，还原 ${number(res.value.restoredMemoryCount)} 条记忆`,
      );
    } finally {
      setUndoingMergeId(null);
    }
  }

  async function handleUnbind(accountId: string, label: string) {
    const res = await action.execute(() => api.unbindUserAccount(accountId), "已解绑账号");
    if (!res.ok) return;
    onChanged(`已将账号「${label}」拆分为独立账号记录`);
  }

  return (
    <Section
      title="外部账号冲突映射"
      description="将左侧待解决的冲突账号拖到右侧唯一平台身份上即可合并；含记忆时弹出二次确认，并支持随时撤回。"
    >
      <div className="memory-toolbar">
        <div className="memory-filter-group" role="group" aria-label="按连接器筛选">
          <button
            type="button"
            className="memory-member-pill"
            aria-pressed={!connectorFilter}
            onClick={() => setConnectorFilter("")}
          >
            <span>全部连接器</span>
            <span className="caption numeric">{number(allAccounts.length)}</span>
          </button>
          {connectors.map(([name, count]) => (
            <button
              key={name}
              type="button"
              className="memory-member-pill"
              aria-pressed={connectorFilter === name}
              onClick={() => setConnectorFilter(name)}
            >
              <Plug size={12} strokeWidth={1.75} aria-hidden="true" />
              <span>{name}</span>
              <span className="caption numeric">{number(count)}</span>
            </button>
          ))}
        </div>
        <div className="memory-toolbar-actions">
          <Checkbox
            label="合并时默认归并记忆"
            checked={autoConsolidate}
            onChange={(e) => setAutoConsolidate(e.target.checked)}
          />
          <div className="memory-search">
            <Search size={14} strokeWidth={1.75} aria-hidden="true" />
            <input
              type="search"
              className="ui-input"
              aria-label="搜索账号、平台身份或群名"
              placeholder="搜索用户名、账号、群名"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
          </div>
        </div>
      </div>

      <ActionFeedback error={action.error} success={null} />
      {resource.error && <LoadError message={resource.error} retry={resource.refresh} />}

      {merges.length > 0 && (
        <div className="surface-body" style={{ paddingBottom: 0 }}>
          <div className="mapping-undo-strip" role="region" aria-label="最近可撤回的合并记录">
            <div className="inline-heading" style={{ flexWrap: "wrap" }}>
              <RotateCcw size={15} strokeWidth={1.75} aria-hidden="true" />
              <span className="word-wrap">
                最近合并：<strong>{merges[0]!.movedAccountLabel}</strong> →{" "}
                <strong>{merges[0]!.targetName}</strong>
                {merges[0]!.migratedMemoryCount > 0
                  ? `（迁移 ${number(merges[0]!.migratedMemoryCount)} 条记忆${merges[0]!.consolidated ? " · 已归并" : ""}）`
                  : ""}
              </span>
              <span className="caption">{dateTime(merges[0]!.createdAt)}</span>
            </div>
            <Button
              variant="secondary"
              loading={undoingMergeId === merges[0]!.id}
              disabled={action.pending}
              onClick={() => void handleUndoMerge(merges[0]!)}
            >
              <RotateCcw size={14} strokeWidth={1.75} aria-hidden="true" />
              撤回本次合并
            </Button>
          </div>
        </div>
      )}

      {!resource.data && resource.loading ? (
        <div className="surface-body">
          <Skeleton rows={4} />
        </div>
      ) : visiblePrimaryUsers.length === 0 && leftGroupedAccounts.length === 0 ? (
        <EmptyState
          icon={Users}
          title={users.length === 0 ? "还没有外部账号记录" : "没有匹配的结果"}
          description="连接器收到消息后会自动同步账号到这里。"
        />
      ) : (
        <div className="surface-body">
          <div className="mapping-workbench">
            <div className="mapping-column" aria-label="待解决的冲突">
              <div className="mapping-column-header">
                <div className="inline-heading">
                  {conflictAccounts.length > 0 ? (
                    <AlertTriangle size={15} strokeWidth={1.75} aria-hidden="true" />
                  ) : (
                    <CheckCircle2 size={15} strokeWidth={1.75} aria-hidden="true" />
                  )}
                  <h3>
                    {showAllAccounts
                      ? `全部外部账号（${number(allAccounts.length)}）`
                      : `待解决的冲突（${number(conflictAccounts.length)}）`}
                  </h3>
                </div>
                <Button
                  variant="ghost"
                  onClick={() => setShowAllAccounts((v) => !v)}
                  title="切换仅看待解决冲突或显示全部外部账号"
                >
                  {showAllAccounts ? "仅看冲突" : "显示全部账号"}
                </Button>
              </div>

              {leftGroupedAccounts.length === 0 ? (
                <div className="mapping-conflict-empty">
                  <div className="inline-heading" style={{ justifyContent: "center" }}>
                    <CheckCircle2 size={16} strokeWidth={1.75} aria-hidden="true" />
                    <strong>
                      {showAllAccounts ? "没有匹配的外部账号" : "所有平台身份均已唯一，无冲突"}
                    </strong>
                  </div>
                  <p className="caption">
                    {showAllAccounts
                      ? "调整搜索关键词或连接器筛选。"
                      : "如需跨连接器手动合并非同名账号，可点击右上角「显示全部账号」。"}
                  </p>
                </div>
              ) : (
                leftGroupedAccounts.map(([platform, accounts]) => (
                  <div className="mapping-connector-group" key={platform}>
                    <div className="mapping-connector-title">
                      <span className="inline-heading">
                        <Plug size={13} strokeWidth={1.75} aria-hidden="true" />
                        <strong className="mono">{platform}</strong>
                      </span>
                      <span className="caption numeric">{number(accounts.length)} 个</span>
                    </div>
                    {accounts.map((acc) => {
                      const isDragging =
                        dragging?.kind === "account" && dragging.accountId === acc.accountId;
                      const sourceActive = acc.ownerUser.activeMemoryCount;
                      const sourceRetired = acc.ownerUser.retiredMemoryCount;
                      const accLabel = `${acc.nickname} (${shorten(acc.externalUserId, 12)})`;
                      return (
                        <div
                          key={acc.accountId}
                          draggable
                          data-account-id={acc.accountId}
                          onDragStart={(e) =>
                            startDrag(e, {
                              kind: "account",
                              accountId: acc.accountId,
                              fromUserId: acc.platformUserId,
                              label: accLabel,
                              sourceActiveMemories: sourceActive,
                              sourceRetiredMemories: sourceRetired,
                            })
                          }
                          onDragEnd={endDrag}
                          className={`mapping-account-card${isDragging ? " is-dragging" : ""}`}
                          title="拖到右侧目标平台身份上合并"
                        >
                          <GripVertical
                            size={15}
                            strokeWidth={1.75}
                            className="mapping-drag-handle"
                            aria-hidden="true"
                          />
                          <div className="compact-stack" style={{ minWidth: 0 }}>
                            <div className="inline-heading" style={{ flexWrap: "wrap" }}>
                              <strong className="word-wrap">{acc.nickname}</strong>
                              <span className="caption mono">
                                {shorten(acc.externalUserId, 14)}
                              </span>
                              {acc.isConflict && <Badge tone="warning">同名冲突</Badge>}
                            </div>
                            <div className="inline-heading" style={{ flexWrap: "wrap" }}>
                              <span className="caption numeric">
                                记忆 {number(sourceActive)}
                                {sourceRetired > 0 ? ` · 退役 ${number(sourceRetired)}` : ""}
                              </span>
                              {acc.groups.map((g) => (
                                <Badge key={g.conversationKey} tone="neutral">
                                  {g.name}
                                </Badge>
                              ))}
                            </div>
                          </div>
                          <div className="mapping-account-actions">
                            <Button
                              variant="ghost"
                              disabled={action.pending || primaryUsers.length === 0}
                              onClick={() => {
                                if (acc.matchingPrimary) {
                                  requestMergeAccount(acc.matchingPrimary, {
                                    accountId: acc.accountId,
                                    label: accLabel,
                                    sourceActiveMemories: sourceActive,
                                    sourceRetiredMemories: sourceRetired,
                                  });
                                } else {
                                  setBindingAccount({
                                    accountId: acc.accountId,
                                    label: `${acc.platform}:${acc.nickname}`,
                                    currentUserId: acc.platformUserId,
                                    sourceActiveMemories: sourceActive,
                                    sourceRetiredMemories: sourceRetired,
                                  });
                                }
                              }}
                              title={
                                acc.matchingPrimary
                                  ? `合并到右侧「${acc.matchingPrimary.displayName}」`
                                  : "选择目标平台身份"
                              }
                            >
                              <Link2 size={14} strokeWidth={1.75} aria-hidden="true" />
                              合并
                            </Button>
                            {acc.isConflict && (
                              <Button
                                variant="ghost"
                                disabled={action.pending}
                                onClick={() => setPromotingConflict(acc.ownerUser)}
                                title="若不是同一人，可重命名为独立唯一平台身份"
                              >
                                <UserPlus size={14} strokeWidth={1.75} aria-hidden="true" />
                                独立
                              </Button>
                            )}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                ))
              )}
            </div>

            <div className="mapping-column" aria-label="平台身份落点区">
              <div className="mapping-column-header">
                <h3>平台身份（{number(visiblePrimaryUsers.length)}）</h3>
                <span className="caption">拖拽账号到此处完成归并</span>
              </div>
              <div className="mapping-user-grid">
                {visiblePrimaryUsers.map((user) => {
                  const pendingConflictsForUser = conflictAccounts.filter(
                    (a) => a.matchingPrimary?.id === user.id,
                  ).length;
                  const canAccept = Boolean(dragging && dragging.fromUserId !== user.id);
                  const isDropTarget = dropTargetId === user.id && canAccept;
                  return (
                    <article
                      key={user.id}
                      data-user-id={user.id}
                      onDragOver={(e) => handleDragOver(e, user.id)}
                      onDragLeave={(e) => handleDragLeave(e, user.id)}
                      onDrop={(e) => handleDrop(e, user)}
                      className={`mapping-user-card${isDropTarget ? " is-drop-target" : canAccept ? " is-drop-ready" : ""}`}
                    >
                      {isDropTarget && dragging && (
                        <div className="mapping-drop-banner" role="status">
                          松开将「{dragging.label}」合并到平台身份「{user.displayName}」
                          {dragging.sourceActiveMemories + dragging.sourceRetiredMemories > 0
                            ? "（将弹出二次确认）"
                            : ""}
                        </div>
                      )}
                      <div className="mapping-user-head">
                        <div className="mapping-user-identity">
                          <strong className="word-wrap">{user.displayName}</strong>
                          <Badge tone={roleTones[user.role]}>{roleLabels[user.role]}</Badge>
                          {pendingConflictsForUser > 0 && (
                            <Badge tone="warning">
                              有 {number(pendingConflictsForUser)} 个待合并冲突
                            </Badge>
                          )}
                          <span className="caption numeric">
                            账号 {number(user.accounts.length)} · 记忆{" "}
                            {number(user.activeMemoryCount)}
                          </span>
                        </div>
                      </div>

                      {user.accounts.length === 0 ? (
                        <div className="mapping-drop-empty">从左侧拖拽外部账号到此卡片完成映射</div>
                      ) : (
                        <div className="mapping-bound-accounts">
                          {user.accounts.map((acc) => (
                            <div className="mapping-bound-chip" key={acc.accountId}>
                              <div className="inline-heading" style={{ flexWrap: "wrap" }}>
                                <Badge tone="neutral">{acc.platform}</Badge>
                                <span className="word-wrap">{acc.nickname}</span>
                                <span className="caption mono">
                                  {shorten(acc.externalUserId, 14)}
                                </span>
                                {acc.groups.map((g) => (
                                  <span key={g.conversationKey} className="caption">
                                    · {g.name}
                                  </span>
                                ))}
                              </div>
                              {user.accounts.length > 1 && (
                                <Button
                                  variant="ghost"
                                  disabled={action.pending}
                                  onClick={() =>
                                    void handleUnbind(
                                      acc.accountId,
                                      `${acc.platform}:${acc.nickname}`,
                                    )
                                  }
                                  title="拆分为独立账号记录"
                                >
                                  <Unlink size={13} strokeWidth={1.75} aria-hidden="true" />
                                  解绑
                                </Button>
                              )}
                            </div>
                          ))}
                        </div>
                      )}
                    </article>
                  );
                })}
              </div>
            </div>
          </div>
        </div>
      )}

      {pendingConfirm && (
        <ConfirmMergeDialog
          pending={pendingConfirm}
          defaultConsolidate={autoConsolidate}
          busy={action.pending}
          error={action.error}
          onClose={() => setPendingConfirm(null)}
          onConfirm={async (consolidate) => {
            const current = pendingConfirm;
            setPendingConfirm(null);
            await executeBindAccount(current.targetUser, current.accountId, consolidate);
          }}
        />
      )}
      {promotingConflict && (
        <UserEditorDialog
          api={api}
          user={promotingConflict}
          promoteMode
          onClose={() => setPromotingConflict(null)}
          onSaved={(msg) => {
            setPromotingConflict(null);
            onChanged(msg);
          }}
        />
      )}
      {bindingAccount && (
        <AssignAccountToUserDialog
          api={api}
          account={bindingAccount}
          users={primaryUsers}
          defaultConsolidate={autoConsolidate}
          onClose={() => setBindingAccount(null)}
          onSelectTarget={(targetUser, consolidate) => {
            const src = bindingAccount;
            setBindingAccount(null);
            const hasMemories = src.sourceActiveMemories > 0 || src.sourceRetiredMemories > 0;
            if (hasMemories) {
              setPendingConfirm({
                accountId: src.accountId,
                sourceLabel: src.label,
                sourceActiveMemories: src.sourceActiveMemories,
                sourceRetiredMemories: src.sourceRetiredMemories,
                targetUser,
              });
            } else {
              void executeBindAccount(targetUser, src.accountId, consolidate);
            }
          }}
        />
      )}
    </Section>
  );
}

/**
 * Tab 2: Platform User & Role Group Management
 * Purely manages canonical Platform Users: role assignment (identity group), displayName, notes,
 * memory consolidation, create & delete — completely decoupled from raw connector accounts.
 */
function PlatformUsersTab({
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

function ConfirmMergeDialog({
  pending,
  defaultConsolidate,
  busy,
  error,
  onClose,
  onConfirm,
}: {
  pending: PendingMergeConfirmation;
  defaultConsolidate: boolean;
  busy: boolean;
  error: string | null;
  onClose(): void;
  onConfirm(consolidate: boolean): Promise<void>;
}) {
  const [consolidate, setConsolidate] = useState(defaultConsolidate);
  const targetTotal = pending.targetUser.activeMemoryCount + pending.targetUser.retiredMemoryCount;
  return (
    <Dialog
      open
      busy={busy}
      onClose={onClose}
      title={`确认合并到平台身份「${pending.targetUser.displayName}」？`}
      description="该操作会迁移关联记忆；系统将自动保存完整快照，合并后如发现记忆归并异常可随时一键撤回。"
    >
      <div className="compact-stack">
        <div className="mapping-bound-chip">
          <div className="compact-stack">
            <span className="caption">待合并来源账号</span>
            <strong className="word-wrap">{pending.sourceLabel}</strong>
            <span className="caption numeric">
              活跃记忆 {number(pending.sourceActiveMemories)} 条
              {pending.sourceRetiredMemories > 0
                ? ` · 退役 ${number(pending.sourceRetiredMemories)} 条`
                : ""}
            </span>
          </div>
        </div>
        <div className="mapping-bound-chip">
          <div className="compact-stack">
            <span className="caption">目标唯一平台身份</span>
            <strong className="word-wrap">{pending.targetUser.displayName}</strong>
            <span className="caption numeric">
              当前活跃记忆 {number(pending.targetUser.activeMemoryCount)} 条
              {pending.targetUser.retiredMemoryCount > 0
                ? ` · 退役 ${number(pending.targetUser.retiredMemoryCount)} 条`
                : ""}
            </span>
          </div>
        </div>
        {targetTotal > 0 && (
          <Checkbox
            label="合并后调用 LLM 按时间权重归并冲突记忆（不勾选则仅原样迁移，稍后也可手动整理）"
            checked={consolidate}
            onChange={(e) => setConsolidate(e.target.checked)}
          />
        )}
        <ActionFeedback error={error} success={null} />
        <div className="form-actions">
          <Button data-dialog-initial-focus variant="secondary" disabled={busy} onClick={onClose}>
            取消
          </Button>
          <Button
            variant="primary"
            loading={busy}
            onClick={() => void onConfirm(targetTotal > 0 ? consolidate : false)}
          >
            确认合并
          </Button>
        </div>
      </div>
    </Dialog>
  );
}

function GroupsTab({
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

function UserEditorDialog({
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

function GroupEditorDialog({
  api,
  group,
  onClose,
  onSaved,
}: {
  api: ApiClient;
  group: PlatformGroupView;
  onClose(): void;
  onSaved(msg: string): void;
}) {
  const [name, setName] = useState(group.name);
  const [notes, setNotes] = useState(group.notes);
  const [updateNotices, setUpdateNotices] = useState(group.updateNotices);
  const action = useAction();

  return (
    <Dialog
      open
      busy={action.pending}
      onClose={onClose}
      title={`编辑群聊「${group.name}」`}
      description="修改群名后将锁定自定义别名，后续连接器上报同名事件不会覆盖。"
    >
      <form
        className="compact-stack"
        onSubmit={async (e) => {
          e.preventDefault();
          const res = await action.execute(
            () =>
              api.updateGroup(group.conversationKey, {
                revision: group.revision,
                name,
                notes,
                ...(group.kind === "group" ? { updateNotices } : {}),
              }),
            "群信息已保存",
          );
          if (res.ok) onSaved(`已更新群「${name}」`);
        }}
      >
        <Input
          label="平台群名称"
          data-dialog-initial-focus
          value={name}
          onChange={(e) => setName(e.target.value)}
          required
          maxLength={120}
        />
        {group.kind === "group" && (
          <Checkbox
            label="订阅平台更新通知（自动更新前预告离线、恢复后上线报到）"
            checked={updateNotices}
            onChange={(e) => setUpdateNotices(e.target.checked)}
          />
        )}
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
          <Button type="submit" variant="primary" loading={action.pending} disabled={!name.trim()}>
            保存
          </Button>
        </div>
      </form>
    </Dialog>
  );
}

function AssignAccountToUserDialog({
  account,
  users,
  defaultConsolidate,
  onClose,
  onSelectTarget,
}: {
  api: ApiClient;
  account: { accountId: string; label: string; currentUserId: string | null };
  users: readonly PlatformUserView[];
  defaultConsolidate: boolean;
  onClose(): void;
  onSelectTarget(targetUser: PlatformUserView, consolidate: boolean): void;
}) {
  const candidates = users.filter((u) => u.id !== account.currentUserId);
  const options = candidates.map((u) => ({
    value: u.id,
    label: `${u.displayName}（${roleLabels[u.role]} · ${u.accounts.length} 个账号 · 记忆 ${u.activeMemoryCount}）`,
  }));
  const [targetUserId, setTargetUserId] = useState(options[0]?.value ?? "");
  const [consolidate, setConsolidate] = useState(defaultConsolidate);

  return (
    <Dialog
      open
      onClose={onClose}
      title={`合并账号「${account.label}」`}
      description="选择目标平台身份；含记忆时将进入二次确认并支持撤回。"
    >
      <form
        className="compact-stack"
        onSubmit={(e) => {
          e.preventDefault();
          const target = candidates.find((u) => u.id === targetUserId);
          if (!target) return;
          onSelectTarget(target, consolidate);
        }}
      >
        {options.length === 0 ? (
          <p className="caption">暂无其他平台身份可合并，请先在「平台用户管理」新建用户。</p>
        ) : (
          <>
            <Select
              label="目标平台身份"
              value={targetUserId}
              onValueChange={setTargetUserId}
              options={options}
            />
            <Checkbox
              label="合并后自动调用 LLM 按时间权重归并记忆"
              checked={consolidate}
              onChange={(e) => setConsolidate(e.target.checked)}
            />
          </>
        )}
        <div className="form-actions">
          <Button variant="secondary" onClick={onClose}>
            取消
          </Button>
          <Button type="submit" variant="primary" disabled={!targetUserId}>
            下一步
          </Button>
        </div>
      </form>
    </Dialog>
  );
}
