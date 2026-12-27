import { useCallback, useMemo, useState } from "react";
import type { ApiClient, MemoryView } from "@agent-platform/api-contracts";
import { BookOpen, CheckSquare, Plus, Search, Sparkles, Trash2, User } from "lucide-react";
import { ActionFeedback } from "../../components/Layout.js";
import { Button } from "../../components/ui/Button.js";
import { Dialog } from "../../components/ui/Dialog.js";
import { Badge, EmptyState, LoadError, Skeleton } from "../../components/ui/Feedback.js";
import { useAction } from "../../hooks/useAction.js";
import { useResource } from "../../hooks/useResource.js";
import { number } from "../../lib/format.js";
import {
  collectTopicCounts,
  kinds,
  v2TierOf,
  type MemoryConversationOption,
  type MemoryEditorTarget,
  type MemoryTier,
  type MemoryV2Layer,
  type SortMode,
} from "./memory-helpers.js";
import { MemoryCard } from "./MemoryCard.js";
import { MemoryEditorDialog } from "./MemoryEditorDialog.js";
import { MemoryFilterBar } from "./MemoryFilterBar.js";
import { SessionDigestsSection } from "./SessionDigestsSection.js";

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
      () => (mode === "conversation" ? api.sessionDigests(targetId, 24) : Promise.resolve([])),
      [api, mode, targetId],
    ),
    undefined,
    { scope: api, key: `digests:${mode}:${targetId}` },
  );

  const [layer, setLayer] = useState<MemoryV2Layer>("all");
  const [kindFilter, setKindFilter] = useState<MemoryView["kind"] | "all">("all");
  const [tagFilter, setTagFilter] = useState("");
  const [sortMode, setSortMode] = useState<SortMode>("weight");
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
  const digestDelete = useAction();

  const all = resource.data ?? [];
  const digestList = digests.data ?? [];

  const layerCounts: Record<MemoryV2Layer, number> = useMemo(
    () => ({
      all: all.length,
      core: all.filter((item) => v2TierOf(item) === "core").length,
      index: all.filter((item) => v2TierOf(item) === "index").length,
      ephemeral: all.filter((item) => v2TierOf(item) === "ephemeral").length,
      group: all.filter((item) => item.subject === "group").length,
      digests: digestList.length,
    }),
    [all, digestList.length],
  );

  const layerScoped = useMemo(() => {
    if (layer === "all" || layer === "digests") return all;
    if (layer === "group") return all.filter((item) => item.subject === "group");
    return all.filter((item) => v2TierOf(item) === layer);
  }, [all, layer]);

  const kindCounts = useMemo(() => {
    const map = new Map<MemoryView["kind"], number>();
    for (const item of layerScoped) {
      map.set(item.kind, (map.get(item.kind) ?? 0) + 1);
    }
    return [...map.entries()]
      .map(([kind, count]) => ({ kind, count }))
      .sort((a, b) => b.count - a.count);
  }, [layerScoped]);

  const topTags = useMemo(() => collectTopicCounts(layerScoped, 10), [layerScoped]);
  const updatedCount = useMemo(() => all.filter((item) => item.revision > 1).length, [all]);

  const term = query.trim().toLowerCase();
  const visible = useMemo(() => {
    const filtered = layerScoped.filter((item) => {
      if (kindFilter !== "all" && item.kind !== kindFilter) return false;
      if (tagFilter && !item.tags.some((t) => t === tagFilter)) return false;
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
  }, [layerScoped, kindFilter, tagFilter, term, sortMode]);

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

  const createTier: MemoryTier =
    mode === "user" ? "member" : layer === "group" ? "group_long" : "member";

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

  return (
    <>
      <ActionFeedback
        error={restoration.error || consolidation.error || digestDelete.error}
        success={notice || null}
      />
      {resource.error && <LoadError message={resource.error} retry={resource.refresh} />}
      <section className="surface" aria-label="Memory v2 记忆工作区">
        <div className="memory-toolbar">
          <div className="inline-heading">
            {mode === "user" && <User size={16} strokeWidth={1.75} aria-hidden="true" />}
            <h2 className="word-wrap">{targetName}</h2>
            <Badge tone="neutral">{mode === "user" ? "用户记忆 · v2" : "会话记忆 · v2"}</Badge>
            <span className="caption numeric">{number(all.length)} 条</span>
          </div>
          <div className="memory-toolbar-actions">
            {layer !== "digests" && (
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
            )}
            {layer !== "digests" && all.length > 0 && (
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
                    归并纠错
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
                    清空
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
              新增记忆
            </Button>
          </div>
        </div>
        <MemoryFilterBar
          mode={mode}
          layer={layer}
          layerCounts={layerCounts}
          kindFilter={kindFilter}
          kindCounts={kindCounts}
          tagFilter={tagFilter}
          topTags={topTags}
          sortMode={sortMode}
          includeRetired={includeRetired}
          updatedCount={updatedCount}
          onSelectLayer={(next) => {
            setLayer(next);
            setKindFilter("all");
            setTagFilter("");
          }}
          onSelectKind={setKindFilter}
          onSelectTag={setTagFilter}
          onToggleSort={() => setSortMode((prev) => (prev === "weight" ? "recent" : "weight"))}
          onToggleRetired={() => setIncludeRetired((prev) => !prev)}
        />
        {selecting && layer !== "digests" && (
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
                    visibleIds.length > 0 && visibleIds.every((id) => selectedIdSet.has(id));
                  if (allVisibleSelected) {
                    const visibleSet = new Set(visibleIds);
                    setSelectedIds((prev) => prev.filter((id) => !visibleSet.has(id)));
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
        {layer === "digests" ? (
          <SessionDigestsSection
            digests={digestList}
            deleting={digestDelete.pending}
            onDelete={(digest) =>
              void digestDelete
                .execute(
                  () => api.deleteSessionDigest(targetId, digest.id),
                  `已删除滚动摘要「${digest.topic}」`,
                )
                .then((res) => {
                  if (res.ok) digests.refresh();
                })
            }
          />
        ) : !resource.data && resource.loading ? (
          <div className="surface-body" aria-busy="true">
            <Skeleton rows={3} />
          </div>
        ) : visible.length > 0 ? (
          <div className="memory-grid memory-grid--standalone" aria-busy={resource.loading}>
            {visible.map((item) => (
              <MemoryCard
                key={item.id}
                item={item}
                mode={mode}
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
            ))}
          </div>
        ) : (
          <EmptyState
            icon={BookOpen}
            title={
              term || kindFilter !== "all" || tagFilter
                ? "没有匹配的记忆"
                : mode === "user"
                  ? `「${targetName}」还没有记忆`
                  : "当前分层暂无记忆"
            }
            description={
              term || kindFilter !== "all" || tagFilter
                ? "尝试重置分类或关键词。"
                : "对话中主动提及或更新结论后会自动沉淀与修订，也可手动新增。"
            }
            action={
              term || kindFilter !== "all" || tagFilter ? (
                <Button
                  onClick={() => {
                    setQuery("");
                    setKindFilter("all");
                    setTagFilter("");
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
