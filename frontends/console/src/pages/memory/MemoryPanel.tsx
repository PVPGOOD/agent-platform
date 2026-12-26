import { useCallback, useMemo, useState } from "react";
import type { ApiClient, MemoryView } from "@agent-platform/api-contracts";
import {
  ArrowUpDown,
  BookOpen,
  CheckSquare,
  ChevronDown,
  Clock,
  Globe,
  Plus,
  Search,
  Sparkles,
  Trash2,
  User,
} from "lucide-react";
import { ActionFeedback } from "../../components/Layout.js";
import { Button } from "../../components/ui/Button.js";
import { Dialog } from "../../components/ui/Dialog.js";
import { Badge, EmptyState, LoadError, Skeleton } from "../../components/ui/Feedback.js";
import { useAction } from "../../hooks/useAction.js";
import { useResource } from "../../hooks/useResource.js";
import { number } from "../../lib/format.js";
import {
  activationLabels,
  horizonLabels,
  kinds,
  tabLabels,
  tierOf,
  type ActivationFilter,
  type HorizonFilter,
  type MemoryConversationOption,
  type MemoryEditorTarget,
  type MemoryTab,
  type MemoryTier,
  type SortMode,
} from "./memory-helpers.js";
import { MemoryCard } from "./MemoryCard.js";
import { MemoryEditorDialog } from "./MemoryEditorDialog.js";

export function MemoryPanel({
  api,
  mode,
  targetId,
  targetName,
  conversations,
  onMutated,
  onRequestClearConversation,
}: {
  api: ApiClient;
  mode: "user" | "conversation";
  targetId: string;
  targetName: string;
  conversations: readonly MemoryConversationOption[];
  onMutated(): void;
  onRequestClearConversation?(): void;
}) {
  const [includeRetired, setIncludeRetired] = useState(false);
  const resource = useResource(
    useCallback(
      () =>
        mode === "user"
          ? api.subjectMemories(targetId, { includeRetired })
          : api.memories(targetId, { includeRetired }),
      [api, mode, targetId, includeRetired],
    ),
    undefined,
    { scope: api, key: `memory:${mode}:${targetId}:${includeRetired}` },
  );
  const digests = useResource(
    useCallback(
      () => (mode === "conversation" ? api.sessionDigests(targetId, 12) : Promise.resolve([])),
      [api, mode, targetId],
    ),
    undefined,
    { scope: api, key: `digests:${mode}:${targetId}` },
  );
  const digestDelete = useAction();
  const [tab, setTab] = useState<MemoryTab>("all");
  const [horizonFilter, setHorizonFilter] = useState<HorizonFilter>("all");
  const [activationFilter, setActivationFilter] = useState<ActivationFilter>("all");
  const [sortMode, setSortMode] = useState<SortMode>("weight");
  const [selectedMember, setSelectedMember] = useState<string>("all");
  const [collapsedMembers, setCollapsedMembers] = useState<Record<string, boolean>>({});
  const [query, setQuery] = useState("");
  const [selecting, setSelecting] = useState(false);
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [editor, setEditor] = useState<MemoryEditorTarget | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<MemoryView | null>(null);
  const [batchDeleteTargets, setBatchDeleteTargets] = useState<MemoryView[] | null>(null);
  const [notice, setNotice] = useState("");
  const deletion = useAction();
  const restoration = useAction();
  const consolidation = useAction();

  const all = resource.data ?? [];

  const counts: Record<MemoryTab, number> = {
    all: all.length,
    member: all.filter((item) => tierOf(item) === "member").length,
    group_short: all.filter((item) => tierOf(item) === "group_short").length,
    group_long: all.filter((item) => tierOf(item) === "group_long").length,
  };
  const horizonCounts: Record<HorizonFilter, number> = {
    all: all.length,
    short: all.filter((item) => item.horizon === "short").length,
    medium: all.filter((item) => item.horizon === "medium").length,
    long: all.filter((item) => item.horizon === "long").length,
  };

  const term = query.trim().toLowerCase();
  const visible = useMemo(() => {
    const filtered = all.filter((item) => {
      if (mode === "conversation" && tab !== "all" && tierOf(item) !== tab) return false;
      if (horizonFilter !== "all" && item.horizon !== horizonFilter) return false;
      if (activationFilter !== "all" && item.activation !== activationFilter) return false;
      if (!term) return true;
      return `${item.slot} ${item.content} ${item.tags.join(" ")} ${item.subjectName ?? ""} ${item.conversationName ?? ""} ${kinds[item.kind]}`
        .toLowerCase()
        .includes(term);
    });
    return [...filtered].sort((a, b) => {
      const aRetired = a.validTo ? 1 : 0;
      const bRetired = b.validTo ? 1 : 0;
      if (aRetired !== bRetired) return aRetired - bRetired;
      if (sortMode === "weight" && b.weight !== a.weight) return b.weight - a.weight;
      return b.validFrom.localeCompare(a.validFrom);
    });
  }, [all, mode, tab, horizonFilter, activationFilter, term, sortMode]);

  const allIdSet = new Set(all.map((item) => item.id));
  const validSelectedIds = selectedIds.filter((itemId) => allIdSet.has(itemId));
  const selectedIdSet = new Set(validSelectedIds);

  const toggleSelectId = (itemId: string) => {
    setSelectedIds((prev) =>
      prev.includes(itemId) ? prev.filter((existing) => existing !== itemId) : [...prev, itemId],
    );
  };

  const exitSelecting = () => {
    setSelecting(false);
    setSelectedIds([]);
  };

  const openEditor = (next: MemoryEditorTarget) => {
    setNotice("");
    setEditor(next);
  };
  const createTier: MemoryTier = mode === "user" ? "member" : tab === "all" ? "member" : tab;

  async function confirmDelete() {
    if (!deleteTarget) return;
    const target = deleteTarget;
    const result = await deletion.execute(
      () => api.deleteMemory(target.conversationId, target.id),
      `已删除记忆「${target.slot}」`,
    );
    if (!result.ok) return;
    setDeleteTarget(null);
    setEditor(null);
    setSelectedIds((prev) => prev.filter((itemId) => itemId !== target.id));
    setNotice(`已删除记忆「${target.slot}」`);
    resource.refresh();
    onMutated();
  }

  async function confirmBatchDelete() {
    if (!batchDeleteTargets || !batchDeleteTargets.length) return;
    const byConversation = new Map<string, string[]>();
    for (const item of batchDeleteTargets) {
      const list = byConversation.get(item.conversationId) ?? [];
      list.push(item.id);
      byConversation.set(item.conversationId, list);
    }
    const result = await deletion.execute(async () => {
      let total = 0;
      for (const [convId, ids] of byConversation.entries()) {
        const res = await api.deleteMemories(convId, ids);
        total += res.deletedCount;
      }
      return total;
    }, "已批量删除记忆");
    if (!result.ok) return;
    setBatchDeleteTargets(null);
    exitSelecting();
    setNotice(`已删除 ${number(result.value)} 条记忆`);
    resource.refresh();
    onMutated();
  }

  async function handleRestore(item: MemoryView) {
    const result = await restoration.execute(
      () => api.restoreMemory(item.conversationId, item.id),
      `已恢复记忆「${item.slot}」`,
    );
    if (!result.ok) return;
    setNotice(`已恢复记忆「${item.slot}」为活跃状态`);
    resource.refresh();
    onMutated();
  }

  async function handleConsolidateUser() {
    const result = await consolidation.execute(
      () => api.consolidateUserMemories(targetId),
      "已完成按时间归并整理",
    );
    if (!result.ok) return;
    const { consolidated, updated, retired, usedModel } = result.value;
    setNotice(
      consolidated
        ? `已完成按时间整理（${usedModel ? "LLM" : "规则"}）：更新 ${number(updated)} 条，静默退役 ${number(retired)} 条`
        : "当前记忆已足够精炼，无需合并或退役",
    );
    resource.refresh();
    onMutated();
  }

  const renderCard = (item: MemoryView, hideSubject = false) => (
    <MemoryCard
      key={item.id}
      item={item}
      mode={mode}
      hideSubject={hideSubject}
      selecting={selecting}
      checked={selectedIdSet.has(item.id)}
      restoring={restoration.pending}
      onToggleSelect={toggleSelectId}
      onRestore={(target) => void handleRestore(target)}
      onEdit={(target) => openEditor(target)}
      onDelete={(target) => {
        deletion.reset();
        setDeleteTarget(target);
      }}
    />
  );

  const memberGroups = new Map<string, { subject: string; label: string; items: MemoryView[] }>();
  if (mode === "conversation" && tab === "member") {
    for (const item of visible) {
      const existing = memberGroups.get(item.subject);
      if (existing) existing.items.push(item);
      else
        memberGroups.set(item.subject, {
          subject: item.subject,
          label: item.subjectName ?? item.subject,
          items: [item],
        });
    }
  }
  const allMemberGroups = [...memberGroups.values()];
  const activeMemberFilter =
    selectedMember !== "all" && memberGroups.has(selectedMember) ? selectedMember : "all";
  const visibleMemberGroups =
    activeMemberFilter === "all"
      ? allMemberGroups
      : allMemberGroups.filter((group) => group.subject === activeMemberFilter);
  const toggleMemberCollapse = (subject: string) =>
    setCollapsedMembers((prev) => ({ ...prev, [subject]: !prev[subject] }));

  return (
    <>
      <ActionFeedback error={restoration.error || consolidation.error} success={notice || null} />
      {resource.error && <LoadError message={resource.error} retry={resource.refresh} />}
      <section className="surface" aria-label="记忆列表">
        <div className="memory-toolbar">
          {mode === "conversation" ? (
            <div className="memory-tabs" role="tablist" aria-label="记忆分类">
              {(["all", "member", "group_short", "group_long"] as const).map((key) => (
                <button
                  key={key}
                  type="button"
                  role="tab"
                  className="memory-tab"
                  aria-selected={tab === key}
                  onClick={() => setTab(key)}
                >
                  <span>{tabLabels[key]}</span>
                  <span className="caption numeric">{number(counts[key])}</span>
                </button>
              ))}
            </div>
          ) : (
            <div className="inline-heading">
              <User size={16} strokeWidth={1.75} aria-hidden="true" />
              <h2 className="word-wrap">{targetName}</h2>
              <Badge tone="neutral">跨会话用户视图</Badge>
              <span className="caption numeric">{number(all.length)} 条</span>
            </div>
          )}
          <div className="memory-toolbar-actions">
            <div className="memory-search">
              <Search size={14} strokeWidth={1.75} aria-hidden="true" />
              <input
                type="search"
                className="ui-input"
                aria-label="搜索记忆"
                placeholder="搜索槽位、内容、标签或来源"
                value={query}
                onChange={(event) => setQuery(event.target.value)}
              />
            </div>
            {all.length > 0 && (
              <>
                <Button
                  variant="ghost"
                  aria-pressed={selecting}
                  onClick={() => (selecting ? exitSelecting() : setSelecting(true))}
                >
                  <CheckSquare size={15} strokeWidth={1.75} aria-hidden="true" />
                  {selecting ? "完成多选" : "多选"}
                </Button>
                {mode === "user" && all.length >= 2 && (
                  <Button
                    variant="ghost"
                    loading={consolidation.pending}
                    title="按时间先后调用记忆模型合并重复槽位、解决矛盾并退役过期状态"
                    onClick={() => void handleConsolidateUser()}
                  >
                    <Sparkles size={15} strokeWidth={1.75} aria-hidden="true" />
                    按时间归并整理
                  </Button>
                )}
                {mode === "conversation" && onRequestClearConversation && (
                  <Button
                    variant="ghost"
                    className="workbench-directory-delete"
                    title={`清空「${targetName}」的全部记忆`}
                    onClick={onRequestClearConversation}
                  >
                    <Trash2 size={15} strokeWidth={1.75} aria-hidden="true" />
                    清空会话记忆
                  </Button>
                )}
              </>
            )}
            <Button
              variant="primary"
              disabled={mode === "user" && conversations.length === 0}
              onClick={() =>
                openEditor(mode === "user" ? { tier: "member", subject: targetId } : createTier)
              }
            >
              <Plus size={15} strokeWidth={1.75} aria-hidden="true" />
              {mode === "user"
                ? "新增用户记忆"
                : tab === "group_short"
                  ? "新增话题概览"
                  : tab === "group_long"
                    ? "新增群长记忆"
                    : "新增记忆"}
            </Button>
          </div>
        </div>
        <div className="memory-filter-strip" aria-label="时效、渐进模式与排序筛选">
          <div className="memory-filter-group" role="group" aria-label="按时间权重档位筛选">
            <Clock size={13} strokeWidth={1.75} aria-hidden="true" />
            {(["all", "short", "medium", "long"] as const).map((h) => (
              <button
                key={h}
                type="button"
                className="memory-member-pill"
                aria-pressed={horizonFilter === h}
                onClick={() => setHorizonFilter(h)}
              >
                <span>{h === "all" ? "全部时效" : horizonLabels[h]}</span>
                <span className="caption numeric">{number(horizonCounts[h])}</span>
              </button>
            ))}
          </div>
          <span className="memory-filter-divider" aria-hidden="true" />
          <div className="memory-filter-group" role="group" aria-label="按加载方式筛选">
            <Globe size={13} strokeWidth={1.75} aria-hidden="true" />
            {(["all", "global", "contextual"] as const).map((a) => (
              <button
                key={a}
                type="button"
                className="memory-member-pill"
                aria-pressed={activationFilter === a}
                onClick={() => setActivationFilter(a)}
              >
                <span>{a === "all" ? "全部加载" : activationLabels[a]}</span>
              </button>
            ))}
          </div>
          <span className="memory-filter-divider" aria-hidden="true" />
          <div className="memory-filter-group">
            <button
              type="button"
              className="memory-member-pill"
              aria-pressed={sortMode === "weight"}
              onClick={() => setSortMode((prev) => (prev === "weight" ? "recent" : "weight"))}
            >
              <ArrowUpDown size={12} strokeWidth={1.75} aria-hidden="true" />
              <span>{sortMode === "weight" ? "按时间权重排序" : "按最新时间排序"}</span>
            </button>
            <button
              type="button"
              className="memory-member-pill"
              aria-pressed={includeRetired}
              onClick={() => setIncludeRetired((prev) => !prev)}
            >
              <span>{includeRetired ? "已含退役历史" : "显示已退役"}</span>
            </button>
          </div>
        </div>
        {selecting && (
          <div className="memory-bulk-bar">
            <span className="caption numeric">
              已选 {number(validSelectedIds.length)} / {number(visible.length)} 条
            </span>
            <div className="memory-bulk-actions">
              <Button
                variant="ghost"
                shape="rounded"
                onClick={() => {
                  const visibleIds = visible.map((item) => item.id);
                  const allVisibleSelected =
                    visibleIds.length > 0 &&
                    visibleIds.every((itemId) => selectedIdSet.has(itemId));
                  if (allVisibleSelected) {
                    const visibleSet = new Set(visibleIds);
                    setSelectedIds((prev) => prev.filter((itemId) => !visibleSet.has(itemId)));
                  } else {
                    setSelectedIds((prev) => [...new Set([...prev, ...visibleIds])]);
                  }
                }}
              >
                {visible.length > 0 && visible.every((item) => selectedIdSet.has(item.id))
                  ? "取消全选当前"
                  : "全选当前列表"}
              </Button>
              <Button
                variant="danger"
                shape="rounded"
                disabled={validSelectedIds.length === 0}
                onClick={() => {
                  deletion.reset();
                  setBatchDeleteTargets(all.filter((item) => selectedIdSet.has(item.id)));
                }}
              >
                <Trash2 size={14} strokeWidth={1.75} aria-hidden="true" />
                删除所选 ({number(validSelectedIds.length)})
              </Button>
            </div>
          </div>
        )}
        {!resource.data && resource.loading ? (
          <div className="surface-body" aria-busy="true">
            <Skeleton rows={3} />
          </div>
        ) : visible.length ? (
          mode === "conversation" && tab === "member" ? (
            <div className="memory-user-groups" aria-busy={resource.loading}>
              {allMemberGroups.length > 1 && (
                <div className="memory-member-pills" role="group" aria-label="按成员筛选">
                  <button
                    type="button"
                    className="memory-member-pill"
                    aria-pressed={activeMemberFilter === "all"}
                    onClick={() => setSelectedMember("all")}
                  >
                    <span>全部成员</span>
                    <span className="caption numeric">{number(allMemberGroups.length)}</span>
                  </button>
                  {allMemberGroups.map((group) => (
                    <button
                      key={group.subject}
                      type="button"
                      className="memory-member-pill"
                      aria-pressed={activeMemberFilter === group.subject}
                      onClick={() => setSelectedMember(group.subject)}
                    >
                      <User size={13} strokeWidth={1.75} aria-hidden="true" />
                      <span>{group.label}</span>
                      <span className="caption numeric">{number(group.items.length)}</span>
                    </button>
                  ))}
                </div>
              )}
              {visibleMemberGroups.map((group) => {
                const collapsed = Boolean(collapsedMembers[group.subject]);
                return (
                  <div className="memory-user-group" key={group.subject}>
                    <div className="memory-user-header">
                      <button
                        type="button"
                        className="memory-user-toggle"
                        aria-expanded={!collapsed}
                        onClick={() => toggleMemberCollapse(group.subject)}
                      >
                        <ChevronDown
                          size={15}
                          strokeWidth={1.75}
                          aria-hidden="true"
                          className={
                            collapsed
                              ? "memory-chevron memory-chevron--collapsed"
                              : "memory-chevron"
                          }
                        />
                        <User size={15} strokeWidth={1.75} aria-hidden="true" />
                        <span className="memory-user-name word-wrap">{group.label}</span>
                        <span className="caption numeric">{number(group.items.length)} 条</span>
                      </button>
                      <Button
                        variant="ghost"
                        shape="rounded"
                        onClick={() => openEditor({ tier: "member", subject: group.subject })}
                      >
                        <Plus size={14} strokeWidth={1.75} aria-hidden="true" />
                        新增
                      </Button>
                    </div>
                    {!collapsed && (
                      <div className="memory-grid">
                        {group.items.map((item) => renderCard(item, true))}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          ) : (
            <div className="memory-grid memory-grid--standalone" aria-busy={resource.loading}>
              {visible.map((item) => renderCard(item))}
            </div>
          )
        ) : (
          <EmptyState
            icon={BookOpen}
            title={
              term || horizonFilter !== "all" || activationFilter !== "all"
                ? "没有匹配的记忆"
                : mode === "user"
                  ? `「${targetName}」还没有记忆`
                  : `还没有${tab === "all" ? "记忆" : tabLabels[tab]}`
            }
            description={
              term || horizonFilter !== "all" || activationFilter !== "all"
                ? "尝试清除筛选条件或换个关键词。"
                : "对话中主动提及、推理或让 Agent 记住后会自动沉淀，也可手动新增。"
            }
            action={
              term || horizonFilter !== "all" || activationFilter !== "all" ? (
                <Button
                  onClick={() => {
                    setQuery("");
                    setHorizonFilter("all");
                    setActivationFilter("all");
                  }}
                >
                  重置筛选
                </Button>
              ) : (
                <Button
                  variant="secondary"
                  disabled={mode === "user" && conversations.length === 0}
                  onClick={() =>
                    openEditor(mode === "user" ? { tier: "member", subject: targetId } : createTier)
                  }
                >
                  <Plus size={15} strokeWidth={1.75} aria-hidden="true" />
                  新增一条
                </Button>
              )
            }
          />
        )}
      </section>
      {mode === "conversation" && (digests.data?.length ?? 0) > 0 && (
        <section className="surface" aria-label="Compact v2 滚动摘要">
          <div className="memory-toolbar">
            <div className="inline-heading">
              <h2>滚动话题摘要</h2>
              <Badge tone="neutral">Compact v2</Badge>
              <span className="caption numeric">{number(digests.data!.length)} 条</span>
            </div>
            <span className="caption">独立于长期记忆存储，纯噪音段已自动跳过</span>
          </div>
          <div className="memory-grid memory-grid--standalone">
            {digests.data!.map((digest) => (
              <article className="memory-card" key={digest.id}>
                <div className="memory-row-head">
                  <div className="inline-heading">
                    <h3 className="word-wrap">{digest.topic}</h3>
                  </div>
                  <div className="memory-row-actions">
                    <Button
                      variant="ghost"
                      shape="rounded"
                      iconOnly
                      className="workbench-directory-delete"
                      aria-label={`删除滚动摘要：${digest.topic}`}
                      title="删除滚动摘要"
                      disabled={digestDelete.pending}
                      onClick={() =>
                        void digestDelete
                          .execute(
                            () => api.deleteSessionDigest(targetId, digest.id),
                            `已删除滚动摘要「${digest.topic}」`,
                          )
                          .then((res) => {
                            if (res.ok) digests.refresh();
                          })
                      }
                    >
                      <Trash2 size={14} strokeWidth={1.75} aria-hidden="true" />
                    </Button>
                  </div>
                </div>
                <p className="memory-row-content word-wrap">{digest.summary}</p>
                <div className="caption memory-row-meta word-wrap">
                  <span className="numeric">{number(digest.messageCount)} 条</span>
                  {digest.speakers.length > 0 && (
                    <>
                      <span aria-hidden="true">·</span>
                      <span>{digest.speakers.slice(0, 6).join("、")}</span>
                    </>
                  )}
                  <span aria-hidden="true">·</span>
                  <span className="numeric">{digest.startAt.slice(5, 16)}</span>
                </div>
              </article>
            ))}
          </div>
        </section>
      )}
      {editor && (
        <MemoryEditorDialog
          api={api}
          conversation={
            typeof editor === "object" && "conversationId" in editor
              ? editor.conversationId
              : mode === "conversation"
                ? targetId
                : (all[0]?.conversationId ?? conversations[0]?.id ?? "")
          }
          conversations={conversations}
          allowConversationPick={mode === "user" && !(typeof editor === "object" && "id" in editor)}
          target={editor}
          onClose={() => setEditor(null)}
          onRequestDelete={(item) => {
            deletion.reset();
            setDeleteTarget(item);
          }}
          onRestore={async (item) => {
            await handleRestore(item);
            setEditor(null);
          }}
          onSave={() => {
            setEditor(null);
            setNotice("记忆已保存");
            resource.refresh();
            onMutated();
          }}
        />
      )}
      {deleteTarget && (
        <Dialog
          open
          busy={deletion.pending}
          onClose={() => setDeleteTarget(null)}
          title={`删除记忆「${deleteTarget.slot}」？`}
          description="将永久删除该条目及其历史版本，无法撤销。"
        >
          <div className="compact-stack">
            <ActionFeedback error={deletion.error} success={null} />
            <div className="form-actions">
              <Button
                data-dialog-initial-focus
                disabled={deletion.pending}
                onClick={() => setDeleteTarget(null)}
              >
                取消
              </Button>
              <Button
                variant="danger"
                loading={deletion.pending}
                onClick={() => void confirmDelete()}
              >
                确认删除
              </Button>
            </div>
          </div>
        </Dialog>
      )}
      {batchDeleteTargets && (
        <Dialog
          open
          busy={deletion.pending}
          onClose={() => setBatchDeleteTargets(null)}
          title={`批量删除 ${number(batchDeleteTargets.length)} 条记忆？`}
          description="将永久删除所选记忆条目及其全部历史版本，无法撤销。"
        >
          <div className="compact-stack">
            <ActionFeedback error={deletion.error} success={null} />
            <div className="form-actions">
              <Button
                data-dialog-initial-focus
                disabled={deletion.pending}
                onClick={() => setBatchDeleteTargets(null)}
              >
                取消
              </Button>
              <Button
                variant="danger"
                loading={deletion.pending}
                onClick={() => void confirmBatchDelete()}
              >
                确认批量删除
              </Button>
            </div>
          </div>
        </Dialog>
      )}
    </>
  );
}
