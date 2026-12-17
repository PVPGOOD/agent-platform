import { useMemo, useRef, useState } from "react";
import type {
  ApiClient,
  PlatformUserView,
  UserMergeRecordView,
} from "@agent-platform/api-contracts";
import {
  AlertTriangle,
  CheckCircle2,
  Link2,
  Plug,
  RotateCcw,
  Search,
  Unlink,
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
import { ResolveAccountMappingDialog, type MappingAccount } from "./ResolveAccountMappingDialog.js";
import { UserEditorDialog } from "./UserEditorDialog.js";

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
  const [bindingAccountId, setBindingAccountId] = useState<string | null>(null);
  const [undoingMergeId, setUndoingMergeId] = useState<string | null>(null);
  const accountsHeading = useRef<HTMLHeadingElement>(null);
  const action = useAction();

  const users = resource.data ?? [];
  const secondaryIds = useMemo(() => new Set(secondaryUsers.map((u) => u.id)), [secondaryUsers]);

  const allAccounts = useMemo<MappingAccount[]>(() => {
    const list: MappingAccount[] = [];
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

  const bindingAccount = allAccounts.find((account) => account.accountId === bindingAccountId);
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
    const byPlatform = new Map<string, MappingAccount[]>();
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
    setBindingAccountId(null);
    requestAnimationFrame(() => accountsHeading.current?.focus());
    const { migratedMemoryCount, consolidation } = res.value;
    const summary = consolidation?.consolidated
      ? `，并按时间归并记忆（更新 ${consolidation.updated} / 退役 ${consolidation.retired}）`
      : "";
    onChanged(
      `已合并到平台身份「${targetUser.displayName}」，迁移 ${number(migratedMemoryCount)} 条记忆${summary}（可在上方一键撤回）`,
    );
  }

  function openAccountMapping(account: MappingAccount) {
    action.reset();
    setBindingAccountId(account.accountId);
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
      description="优先处理同名账号，也可以搜索其他平台身份。合并后可撤回。"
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

      <ActionFeedback error={bindingAccount ? null : action.error} success={null} />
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
      ) : resource.data ? (
        <div className="surface-body">
          <div className="mapping-workbench">
            <section className="mapping-column" aria-labelledby="mapping-accounts-heading">
              <div className="mapping-column-header">
                <div className="inline-heading">
                  {conflictAccounts.length > 0 ? (
                    <AlertTriangle size={15} strokeWidth={1.75} aria-hidden="true" />
                  ) : (
                    <CheckCircle2 size={15} strokeWidth={1.75} aria-hidden="true" />
                  )}
                  <h3 id="mapping-accounts-heading" ref={accountsHeading} tabIndex={-1}>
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
                <EmptyState
                  icon={
                    allAccounts.length === 0
                      ? Users
                      : !showAllAccounts && conflictAccounts.length === 0
                        ? CheckCircle2
                        : Search
                  }
                  title={
                    allAccounts.length === 0
                      ? "还没有外部账号"
                      : !showAllAccounts && conflictAccounts.length === 0
                        ? "没有待处理的冲突"
                        : "没有符合筛选条件的账号"
                  }
                  description={
                    allAccounts.length === 0
                      ? "连接器收到消息后会自动同步账号。"
                      : !showAllAccounts && conflictAccounts.length === 0
                        ? "如需手动合并账号，可切换到「显示全部账号」。"
                        : "试试其他关键词或连接器。"
                  }
                />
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
                      const sourceActive = acc.ownerUser.activeMemoryCount;
                      const sourceRetired = acc.ownerUser.retiredMemoryCount;
                      const suggestion = acc.matchingPrimary;
                      const quickTarget =
                        suggestion?.role === "member" &&
                        acc.ownerUser.role === "member" &&
                        sourceActive === 0 &&
                        sourceRetired === 0
                          ? suggestion
                          : null;
                      return (
                        <div key={acc.accountId} className="mapping-account-card">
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
                            {suggestion && (
                              <span className="caption word-wrap">
                                建议合并到「{suggestion.displayName}」 ·{" "}
                                {roleLabels[suggestion.role]}
                              </span>
                            )}
                          </div>
                          <div className="mapping-account-actions">
                            {quickTarget && (
                              <Button
                                variant="secondary"
                                disabled={action.pending}
                                onClick={() =>
                                  void executeBindAccount(quickTarget, acc.accountId, false)
                                }
                              >
                                <Link2 size={14} strokeWidth={1.75} aria-hidden="true" />
                                一键合并
                              </Button>
                            )}
                            <Button
                              variant={quickTarget ? "ghost" : "secondary"}
                              disabled={
                                action.pending || (!acc.isConflict && primaryUsers.length < 2)
                              }
                              onClick={() => openAccountMapping(acc)}
                            >
                              {quickTarget ? "更换目标" : acc.isConflict ? "处理冲突" : "选择目标"}
                            </Button>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                ))
              )}
            </section>

            <section className="mapping-column" aria-labelledby="mapping-users-heading">
              <div className="mapping-column-header">
                <h3 id="mapping-users-heading">平台身份（{number(visiblePrimaryUsers.length)}）</h3>
              </div>
              {visiblePrimaryUsers.length === 0 && (
                <p className="caption">没有符合筛选条件的平台身份。</p>
              )}
              <div className="mapping-user-grid">
                {visiblePrimaryUsers.map((user) => {
                  const pendingConflictsForUser = conflictAccounts.filter(
                    (a) => a.matchingPrimary?.id === user.id,
                  ).length;
                  return (
                    <article key={user.id} className="mapping-user-card">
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
                        <p className="caption">尚未关联外部账号</p>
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
            </section>
          </div>
        </div>
      ) : null}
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
        <ResolveAccountMappingDialog
          key={bindingAccount.accountId}
          account={bindingAccount}
          users={primaryUsers}
          defaultConsolidate={autoConsolidate}
          busy={action.pending}
          error={action.error}
          onClose={() => {
            action.reset();
            setBindingAccountId(null);
          }}
          onKeepIndependent={() => {
            action.reset();
            setBindingAccountId(null);
            setPromotingConflict(bindingAccount.ownerUser);
          }}
          onConfirm={(target, consolidate) =>
            executeBindAccount(target, bindingAccount.accountId, consolidate)
          }
        />
      )}
    </Section>
  );
}
