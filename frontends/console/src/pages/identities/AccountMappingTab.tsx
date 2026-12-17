import { useMemo, useRef, useState, type DragEvent } from "react";
import type {
  ApiClient,
  PlatformUserAccountView,
  PlatformUserView,
  UserMergeRecordView,
} from "@agent-platform/api-contracts";
import {
  AlertTriangle,
  CheckCircle2,
  GripVertical,
  Link2,
  Plug,
  RotateCcw,
  Search,
  Unlink,
  UserPlus,
  Users,
} from "lucide-react";
import { ActionFeedback, Section } from "../../components/Layout.js";
import { Button } from "../../components/ui/Button.js";
import { Badge, EmptyState, LoadError, Skeleton } from "../../components/ui/Feedback.js";
import { Checkbox } from "../../components/ui/Fields.js";
import { useAction } from "../../hooks/useAction.js";
import type { useResource } from "../../hooks/useResource.js";
import { dateTime, number } from "../../lib/format.js";
import { roleLabels, roleTones } from "./identity-model.js";
import {
  AssignAccountToUserDialog,
  ConfirmMergeDialog,
  type PendingMergeConfirmation,
} from "./GroupDialogs.js";
import { UserEditorDialog } from "./UserEditorDialog.js";

type DragPayload = {
  kind: "account";
  accountId: string;
  fromUserId: string;
  label: string;
  sourceActiveMemories: number;
  sourceRetiredMemories: number;
};

const DRAG_MIME = "application/x-agent-platform-user-map";

function shorten(value: string, max = 16): string {
  return value.length <= max ? value : `${value.slice(0, max - 4)}…${value.slice(-3)}`;
}

export function AccountMappingTab({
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
