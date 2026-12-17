import { useCallback, useMemo, useState } from "react";
import {
  MEMORY_CREATE_CONTENT_LIMIT,
  MEMORY_EDIT_CONTENT_LIMIT,
  type ApiClient,
  type MemoryActivationView,
  type MemoryHorizonView,
  type MemoryScopeModeView,
  type MemorySubjectSummaryView,
  type MemoryView,
} from "@agent-platform/api-contracts";
import {
  ArchiveRestore,
  ArrowUpDown,
  BookOpen,
  CheckSquare,
  ChevronDown,
  Clock,
  Globe,
  MessageSquare,
  Pencil,
  Plus,
  RefreshCw,
  Search,
  Sparkles,
  Trash2,
  User,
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

const kinds: Record<MemoryView["kind"], string> = {
  profile: "用户画像",
  preference: "偏好与雷点",
  summary: "话题概览",
  consensus: "群共识",
  background: "群背景",
  decision: "群决定",
};
const horizonLabels: Record<MemoryHorizonView, string> = {
  short: "短期 48h",
  medium: "中期 14d",
  long: "长期 60d",
};
const activationLabels: Record<MemoryActivationView, string> = {
  global: "全局常驻",
  contextual: "按需渐进",
};
const scopeModeLabels: Record<MemoryScopeModeView, string> = {
  global: "跨会话全局",
  conversation: "仅本会话",
};

const memberKinds = ["profile", "preference"] as const;
const groupShortKinds = ["summary"] as const;
const groupLongKinds = ["consensus", "background", "decision"] as const;
const groupKinds = [...groupShortKinds, ...groupLongKinds] as const;

type ViewMode = "users" | "conversations";
type MemoryTier = "member" | "group_short" | "group_long";
type MemoryTab = "all" | MemoryTier;
type HorizonFilter = "all" | MemoryHorizonView;
type ActivationFilter = "all" | MemoryActivationView;
type SortMode = "weight" | "recent";

const tierOf = (item: MemoryView): MemoryTier =>
  item.subject !== "group" ? "member" : item.kind === "summary" ? "group_short" : "group_long";

const tabLabels: Record<MemoryTab, string> = {
  all: "全部",
  member: "用户记忆",
  group_short: "群短记忆",
  group_long: "群长记忆",
};

const heatLabels: Record<MemoryView["heat"], string> = {
  hot: "热",
  warm: "温",
  cooling: "降温",
  cold: "冷",
};

function parseTagsInput(raw: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of raw.split(/[,，、\s]+/)) {
    const clean = part.trim().slice(0, 24);
    if (!clean) continue;
    const key = clean.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(clean);
    if (out.length >= 8) break;
  }
  return out;
}

export function Memory({ api }: { api: ApiClient }) {
  const [viewMode, setViewMode] = useState<ViewMode>("users");
  const conversations = useResource(
    useCallback(() => api.groups(), [api]),
    undefined,
    { scope: api, key: "memory:groups" },
  );
  const subjects = useResource(
    useCallback(() => api.memorySubjects(), [api]),
    undefined,
    { scope: api, key: "memory:subjects" },
  );
  const migrationStatus = useResource(
    useCallback(() => api.memoryMigrationStatus(), [api]),
    undefined,
    { scope: api, key: "memory:migration" },
  );
  const [selectedConversation, setSelectedConversation] = useState("");
  const [selectedSubject, setSelectedSubject] = useState("");
  const [refreshTick, setRefreshTick] = useState(0);
  const [clearScopeTarget, setClearScopeTarget] = useState<{ id: string; name: string } | null>(
    null,
  );
  const [scopeNotice, setScopeNotice] = useState("");
  const clearingScope = useAction();
  const migrating = useAction();

  const convItems = useMemo(
    () =>
      (conversations.data ?? []).map((g) => ({
        id: g.conversationKey,
        name: g.name,
        kind: g.kind,
        activeMemoryCount: g.activeMemoryCount,
      })),
    [conversations.data],
  );
  const subjectItems = subjects.data ?? [];
  const currentConv =
    convItems.find((item) => item.id === selectedConversation) ?? convItems[0] ?? null;
  const currentSubject =
    subjectItems.find((item) => item.id === selectedSubject) ?? subjectItems[0] ?? null;
  const legacyCount = migrationStatus.data?.legacyCount ?? 0;

  const refresh = () => {
    conversations.refresh();
    subjects.refresh();
    migrationStatus.refresh();
    setRefreshTick((value) => value + 1);
  };

  async function confirmClearScope() {
    if (!clearScopeTarget) return;
    const target = clearScopeTarget;
    const result = await clearingScope.execute(async () => {
      const res = await api.clearMemories(target.id);
      return res.deletedCount;
    }, `已清空会话「${target.name}」的记忆`);
    if (!result.ok) return;
    setClearScopeTarget(null);
    setScopeNotice(
      result.value > 0
        ? `已清空会话「${target.name}」的全部 ${number(result.value)} 条记忆`
        : `会话「${target.name}」当前没有记忆可清空`,
    );
    refresh();
  }

  async function handleMigrateLegacy() {
    const result = await migrating.execute(() => api.migrateLegacyMemories(), "已完成旧记忆迁移");
    if (!result.ok) return;
    setScopeNotice(
      result.value.migratedCount > 0
        ? `已将 ${number(result.value.migratedCount)} 条遗留记忆一键迁移至最新三档时效与渐进结构`
        : "没有需要迁移的遗留记忆",
    );
    refresh();
  }

  const busy = conversations.loading || subjects.loading;
  const hasAnyData = viewMode === "users" ? Boolean(currentSubject) : Boolean(currentConv);

  return (
    <>
      <PageHeader
        title="记忆"
        action={
          <Button variant="ghost" onClick={refresh}>
            <RefreshCw size={16} strokeWidth={1.75} aria-hidden="true" />
            刷新记忆
          </Button>
        }
      />
      <div className="stack" aria-busy={busy}>
        <ActionFeedback error={migrating.error} success={scopeNotice || null} />
        {legacyCount > 0 && (
          <div className="memory-migration-banner" role="region" aria-label="旧记忆迁移提示">
            <div className="inline-heading">
              <Sparkles size={16} strokeWidth={1.75} aria-hidden="true" />
              <span className="word-wrap">
                检测到 <strong className="numeric">{number(legacyCount)}</strong>{" "}
                条遗留记忆尚未升级到最新「三档时间权重 + 渐进加载 + 作用域」结构
              </span>
            </div>
            <Button
              variant="primary"
              loading={migrating.pending}
              onClick={() => void handleMigrateLegacy()}
            >
              一键迁移到最新
            </Button>
          </div>
        )}
        {conversations.error && (
          <LoadError message={conversations.error} retry={conversations.refresh} />
        )}
        {subjects.error && <LoadError message={subjects.error} retry={subjects.refresh} />}
        {!conversations.data && !subjects.data && busy && (
          <Section title="加载记忆索引">
            <div className="surface-body">
              <Skeleton rows={4} />
            </div>
          </Section>
        )}
        {hasAnyData || convItems.length > 0 || subjectItems.length > 0 ? (
          <div className="memory-layout">
            <nav className="surface memory-nav" aria-label="记忆视角与导航">
              <div className="memory-view-switch" role="group" aria-label="切换按用户或按群查看">
                <button
                  type="button"
                  aria-pressed={viewMode === "users"}
                  onClick={() => {
                    setViewMode("users");
                    setScopeNotice("");
                  }}
                >
                  <Users size={14} strokeWidth={1.75} aria-hidden="true" />
                  按用户
                </button>
                <button
                  type="button"
                  aria-pressed={viewMode === "conversations"}
                  onClick={() => {
                    setViewMode("conversations");
                    setScopeNotice("");
                  }}
                >
                  <MessageSquare size={14} strokeWidth={1.75} aria-hidden="true" />
                  按群/会话
                </button>
              </div>
              {viewMode === "users" ? (
                <div className="model-group-nav" role="group" aria-label="选择用户">
                  <p className="caption agent-nav-heading">
                    用户列表（{number(subjectItems.length)}）
                  </p>
                  {subjectItems.length === 0 ? (
                    <p className="caption agent-nav-heading">暂无已观测用户</p>
                  ) : (
                    subjectItems.map((item: MemorySubjectSummaryView) => (
                      <Button
                        key={item.id}
                        variant="ghost"
                        shape="rounded"
                        aria-pressed={item.id === currentSubject?.id}
                        onClick={() => {
                          setSelectedSubject(item.id);
                          setScopeNotice("");
                        }}
                      >
                        <span className="agent-nav-identity word-wrap">
                          <span>{item.name}</span>
                          <span className="caption numeric">
                            活跃 {number(item.activeCount)}
                            {item.retiredCount > 0 ? ` · 退役 ${number(item.retiredCount)}` : ""}
                          </span>
                        </span>
                      </Button>
                    ))
                  )}
                </div>
              ) : (
                <div className="model-group-nav" role="group" aria-label="选择会话">
                  <p className="caption agent-nav-heading">
                    群聊 / 会话（{number(convItems.length)}）
                  </p>
                  {convItems.map((item) => {
                    const hasDuplicateName =
                      convItems.filter((other) => other.name === item.name).length > 1;
                    const shortId = item.id.slice(-6);
                    return (
                      <div className="memory-nav-row" key={item.id}>
                        <Button
                          variant="ghost"
                          shape="rounded"
                          aria-pressed={item.id === currentConv?.id}
                          onClick={() => {
                            setSelectedConversation(item.id);
                            setScopeNotice("");
                          }}
                        >
                          <span className="agent-nav-identity word-wrap">
                            <span>{item.name}</span>
                            <span className="caption numeric">
                              {item.kind === "group" ? "群聊" : "私聊"} · 活跃{" "}
                              {number(item.activeMemoryCount)}
                              {hasDuplicateName ? ` · #${shortId}` : ""}
                            </span>
                          </span>
                        </Button>
                        <Button
                          variant="ghost"
                          shape="rounded"
                          iconOnly
                          className="memory-nav-clear workbench-directory-delete"
                          aria-label={`清空会话记忆：${item.name}`}
                          title="清空该会话全部记忆"
                          onClick={() => {
                            clearingScope.reset();
                            setClearScopeTarget({ id: item.id, name: item.name });
                          }}
                        >
                          <Trash2 size={14} strokeWidth={1.75} aria-hidden="true" />
                        </Button>
                      </div>
                    );
                  })}
                </div>
              )}
            </nav>
            <div className="memory-content stack">
              {viewMode === "users" && currentSubject ? (
                <MemoryPanel
                  key={`user:${currentSubject.id}:${refreshTick}`}
                  api={api}
                  mode="user"
                  targetId={currentSubject.id}
                  targetName={currentSubject.name}
                  conversations={convItems}
                  onMutated={refresh}
                />
              ) : viewMode === "conversations" && currentConv ? (
                <MemoryPanel
                  key={`conv:${currentConv.id}:${refreshTick}`}
                  api={api}
                  mode="conversation"
                  targetId={currentConv.id}
                  targetName={currentConv.name}
                  conversations={convItems}
                  onMutated={refresh}
                  onRequestClearConversation={() => {
                    clearingScope.reset();
                    setClearScopeTarget({ id: currentConv.id, name: currentConv.name });
                  }}
                />
              ) : (
                <Section title={viewMode === "users" ? "用户记忆" : "会话记忆"}>
                  <EmptyState
                    icon={BookOpen}
                    title={viewMode === "users" ? "还没有用户记录" : "还没有会话"}
                    description="先在调试工作台发一条消息，或切换到另一视角查看。"
                  />
                </Section>
              )}
            </div>
          </div>
        ) : (
          conversations.data && (
            <Section title="记忆库">
              <EmptyState
                icon={BookOpen}
                title="还没有会话与记忆"
                description="先在调试工作台发一条消息。"
                action={
                  <a className="ui-button ui-button--secondary" href="#simulator">
                    前往调试工作台
                  </a>
                }
              />
            </Section>
          )
        )}
      </div>
      {clearScopeTarget && (
        <Dialog
          open
          busy={clearingScope.pending}
          onClose={() => setClearScopeTarget(null)}
          title={`清空会话「${clearScopeTarget.name}」的全部记忆？`}
          description="将永久删除该会话范围内的全部用户记忆、群短记忆、群长记忆及其历史版本，同时重置压缩游标，无法撤销。"
        >
          <div className="compact-stack">
            <ActionFeedback error={clearingScope.error} success={null} />
            <div className="form-actions">
              <Button
                data-dialog-initial-focus
                disabled={clearingScope.pending}
                onClick={() => setClearScopeTarget(null)}
              >
                取消
              </Button>
              <Button
                variant="danger"
                loading={clearingScope.pending}
                onClick={() => void confirmClearScope()}
              >
                确认清空
              </Button>
            </div>
          </div>
        </Dialog>
      )}
    </>
  );
}

function MemoryPanel({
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
  conversations: readonly { id: string; name: string; kind: string }[];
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
  const [tab, setTab] = useState<MemoryTab>("all");
  const [horizonFilter, setHorizonFilter] = useState<HorizonFilter>("all");
  const [activationFilter, setActivationFilter] = useState<ActivationFilter>("all");
  const [sortMode, setSortMode] = useState<SortMode>("weight");
  const [selectedMember, setSelectedMember] = useState<string>("all");
  const [collapsedMembers, setCollapsedMembers] = useState<Record<string, boolean>>({});
  const [query, setQuery] = useState("");
  const [selecting, setSelecting] = useState(false);
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [editor, setEditor] = useState<
    MemoryView | MemoryTier | { tier: "member"; subject: string } | null
  >(null);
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
      if (sortMode === "weight") {
        if (b.weight !== a.weight) return b.weight - a.weight;
      }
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

  const openEditor = (next: NonNullable<typeof editor>) => {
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

  const renderRow = (item: MemoryView, hideSubject = false) => {
    const tier = tierOf(item);
    const checked = selectedIdSet.has(item.id);
    const retired = Boolean(item.validTo);
    return (
      <article
        className={`memory-card ${checked ? "memory-card--selected" : ""} ${retired ? "memory-card--retired" : ""}`}
        key={item.id}
        onClick={selecting ? () => toggleSelectId(item.id) : undefined}
      >
        <div className="memory-row-head">
          <div className="inline-heading">
            {selecting && (
              <input
                type="checkbox"
                className="memory-card-check"
                aria-label={`选择记忆：${item.slot}`}
                checked={checked}
                onClick={(event) => event.stopPropagation()}
                onChange={() => toggleSelectId(item.id)}
              />
            )}
            <h3 className="word-wrap">{item.slot}</h3>
            <Badge tone="neutral">{kinds[item.kind]}</Badge>
            <Badge
              tone={
                item.horizon === "short"
                  ? "warning"
                  : item.horizon === "medium"
                    ? "accent"
                    : "neutral"
              }
            >
              {horizonLabels[item.horizon]}
            </Badge>
            <Badge tone="neutral">{activationLabels[item.activation]}</Badge>
            {item.subject !== "group" && (
              <Badge tone={item.scopeMode === "global" ? "accent" : "neutral"}>
                {scopeModeLabels[item.scopeMode]}
              </Badge>
            )}
            {item.status === "disputed" && <Badge tone="warning">有争议</Badge>}
            {retired && <Badge tone="neutral">已退役</Badge>}
            {item.legacy && <Badge tone="warning">旧版</Badge>}
          </div>
          {!selecting && (
            <div className="memory-row-actions">
              {retired && (
                <Button
                  variant="ghost"
                  shape="rounded"
                  iconOnly
                  aria-label={`恢复记忆：${item.slot}`}
                  title="恢复为活跃记忆"
                  disabled={restoration.pending}
                  onClick={() => void handleRestore(item)}
                >
                  <ArchiveRestore size={14} strokeWidth={1.75} aria-hidden="true" />
                </Button>
              )}
              <Button
                variant="ghost"
                shape="rounded"
                iconOnly
                aria-label={`编辑记忆：${item.slot}`}
                title="编辑与版本历史"
                onClick={() => openEditor(item)}
              >
                <Pencil size={14} strokeWidth={1.75} aria-hidden="true" />
              </Button>
              <Button
                variant="ghost"
                shape="rounded"
                iconOnly
                className="workbench-directory-delete"
                aria-label={`删除记忆：${item.slot}`}
                title="删除记忆"
                onClick={() => {
                  deletion.reset();
                  setDeleteTarget(item);
                }}
              >
                <Trash2 size={14} strokeWidth={1.75} aria-hidden="true" />
              </Button>
            </div>
          )}
        </div>
        <p className="memory-row-content word-wrap">{item.content}</p>
        {item.tags.length > 0 && (
          <div className="memory-tags" aria-label="语义标签">
            {item.tags.map((tag) => (
              <span className="memory-tag" key={tag}>
                #{tag}
              </span>
            ))}
          </div>
        )}
        <div className="caption memory-row-meta word-wrap">
          {!retired && (
            <span className="memory-heat-meter numeric">
              <span
                className={`memory-heat-dot memory-heat-dot--${item.heat}`}
                aria-hidden="true"
              />
              {heatLabels[item.heat]} {Math.round(item.weight * 100)}%
            </span>
          )}
          <span className="numeric">{item.ageLabel}</span>
          <span aria-hidden="true">·</span>
          <span className="numeric">v{item.revision}</span>
          {mode === "user" && item.conversationName && (
            <>
              <span aria-hidden="true">·</span>
              <span>来源：{item.conversationName}</span>
            </>
          )}
          {mode === "conversation" && !hideSubject && (
            <>
              <span aria-hidden="true">·</span>
              <span>{item.subjectName ?? (tier === "member" ? item.subject : "当前会话")}</span>
            </>
          )}
          <span aria-hidden="true">·</span>
          <time className="numeric" dateTime={item.validFrom}>
            {dateTime(item.validFrom)}
          </time>
        </div>
      </article>
    );
  };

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
                        {group.items.map((item) => renderRow(item, true))}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          ) : (
            <div className="memory-grid memory-grid--standalone" aria-busy={resource.loading}>
              {visible.map((item) => renderRow(item))}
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
      {editor && (
        <MemoryEditor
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

function MemoryEditor({
  api,
  conversation: initialConversation,
  conversations,
  allowConversationPick,
  target,
  onClose,
  onRequestDelete,
  onRestore,
  onSave,
}: {
  api: ApiClient;
  conversation: string;
  conversations: readonly { id: string; name: string; kind: string }[];
  allowConversationPick: boolean;
  target: MemoryView | MemoryTier | { tier: "member"; subject: string };
  onClose(): void;
  onRequestDelete(item: MemoryView): void;
  onRestore(item: MemoryView): Promise<void>;
  onSave(): void;
}) {
  const entry = typeof target === "object" && "id" in target ? target : null;
  const presetSubject =
    typeof target === "object" && "subject" in target && !("id" in target) ? target.subject : "";
  const [conversation, setConversation] = useState(initialConversation);
  const [tier, setTier] = useState<MemoryTier>(
    typeof target === "object" ? ("id" in target ? tierOf(target) : target.tier) : target,
  );
  const member = tier === "member";
  const shortGroup = tier === "group_short";
  const [slot, setSlot] = useState(entry?.slot ?? "");
  const [content, setContent] = useState(entry?.content ?? "");
  const [disputed, setDisputed] = useState(entry?.status === "disputed");
  const [horizon, setHorizon] = useState<MemoryHorizonView>(
    entry?.horizon ?? (shortGroup ? "short" : "long"),
  );
  const [activation, setActivation] = useState<MemoryActivationView>(
    entry?.activation ?? (member ? "contextual" : "global"),
  );
  const [scopeMode, setScopeMode] = useState<MemoryScopeModeView>(
    entry?.scopeMode ?? (member ? "global" : "conversation"),
  );
  const [tagsRaw, setTagsRaw] = useState(entry?.tags.join(", ") ?? "");
  const [memberKind, setMemberKind] = useState<(typeof memberKinds)[number]>("profile");
  const [groupKind, setGroupKind] = useState<(typeof groupKinds)[number]>(
    shortGroup ? "summary" : "consensus",
  );
  const [subject, setSubject] = useState(presetSubject);
  const action = useAction();
  const participants = useResource(
    useCallback(
      () =>
        !entry && member && !presetSubject && conversation
          ? api.memoryParticipants(conversation)
          : Promise.resolve([]),
      [api, conversation, entry, member, presetSubject],
    ),
  );
  const itemId = entry?.id;
  const history = useResource(
    useCallback(
      () => (itemId ? api.memoryHistory(conversation, itemId) : Promise.resolve([])),
      [api, conversation, itemId],
    ),
  );
  const participantOptions = (participants.data ?? []).map((item) => ({
    value: item.id,
    label: `${item.name} · ${item.userId}`,
  }));
  const kindOptions = (member ? memberKinds : shortGroup ? groupShortKinds : groupLongKinds).map(
    (kind) => ({
      value: kind,
      label: kinds[kind],
    }),
  );
  return (
    <Dialog
      open
      busy={action.pending}
      onClose={onClose}
      title={entry ? `编辑记忆：${entry.slot}` : `新增${tabLabels[tier]}`}
      description={
        entry
          ? "保存会保留历史版本；可同步调整时效权重、渐进加载方式与作用域。"
          : member
            ? "可选择全局生效（跨会话复用，私聊仍严格隔离）或仅在当前会话生效。"
            : "群记忆仅用于当前会话。"
      }
    >
      <form
        className="compact-stack"
        onSubmit={async (event) => {
          event.preventDefault();
          if (!entry && member && !subject) return;
          const tags = parseTagsInput(tagsRaw);
          const result = await action.execute(
            () =>
              entry
                ? api.reviseMemory(conversation, entry.id, {
                    revision: entry.revision,
                    content,
                    status: disputed ? "disputed" : "active",
                    horizon,
                    activation,
                    ...(member ? { scopeMode } : {}),
                    tags,
                  })
                : api.createMemory(
                    conversation,
                    member
                      ? {
                          scope: "member",
                          kind: memberKind,
                          subject,
                          slot,
                          content,
                          horizon,
                          activation,
                          scopeMode,
                          tags,
                        }
                      : {
                          scope: "group",
                          kind: shortGroup ? "summary" : groupKind,
                          slot,
                          content,
                          horizon,
                          activation,
                          tags,
                        },
                  ),
            "记忆已保存",
          );
          if (result.ok) onSave();
        }}
      >
        {!entry && (
          <>
            {allowConversationPick && conversations.length > 0 && (
              <Select
                label="归属会话（该用户需曾在此会话发言）"
                value={conversation}
                onValueChange={setConversation}
                options={conversations.map((c) => ({
                  value: c.id,
                  label: `${c.name}（${c.kind === "group" ? "群聊" : "私聊"}）`,
                }))}
                required
              />
            )}
            {!presetSubject && (
              <Select
                label="记忆层级"
                value={tier}
                onValueChange={(value) => {
                  const next = value as MemoryTier;
                  setTier(next);
                  if (next === "group_short") {
                    setGroupKind("summary");
                    setHorizon("short");
                    setActivation("global");
                  } else if (next === "group_long") {
                    if (groupKind === "summary") setGroupKind("consensus");
                    setActivation("global");
                  }
                }}
                options={[
                  { value: "member", label: "用户记忆（画像 / 偏好与雷点）" },
                  { value: "group_short", label: "群短记忆（近期话题概览）" },
                  { value: "group_long", label: "群长记忆（历史议题 / 背景 / 共识 / 决定）" },
                ]}
              />
            )}
            {member && !presetSubject && (
              <>
                <Select
                  label="群友"
                  value={subject}
                  onValueChange={setSubject}
                  options={participantOptions}
                  placeholder={participants.loading ? "正在加载群友…" : "请选择群友"}
                  disabled={participants.loading || participantOptions.length === 0}
                  required
                />
                {participants.error && (
                  <LoadError message={participants.error} retry={participants.refresh} />
                )}
                {participants.data?.length === 0 && (
                  <p className="caption">还没有发过言的成员，暂不能新增用户记忆。</p>
                )}
              </>
            )}
            <div className="form-grid">
              <Select
                label="类别"
                value={member ? memberKind : shortGroup ? "summary" : groupKind}
                onValueChange={(value) => {
                  if (member) setMemberKind(value as typeof memberKind);
                  else setGroupKind(value as typeof groupKind);
                }}
                options={kindOptions}
                disabled={shortGroup}
                required
              />
              <Input
                label="槽位名"
                data-dialog-initial-focus={!member || Boolean(presetSubject) ? "" : undefined}
                placeholder="如：饮品与咖啡、近期：睡眠状态"
                value={slot}
                onChange={(event) => setSlot(event.target.value)}
                required
                maxLength={48}
              />
            </div>
          </>
        )}
        <Textarea
          label="内容"
          data-dialog-initial-focus={entry ? "" : undefined}
          value={content}
          onChange={(event) => setContent(event.target.value)}
          required
          maxLength={entry ? MEMORY_EDIT_CONTENT_LIMIT : MEMORY_CREATE_CONTENT_LIMIT}
        />
        <div className="form-grid">
          <Select
            label="时间权重档位"
            value={horizon}
            onValueChange={(value) => setHorizon(value as MemoryHorizonView)}
            options={[
              { value: "short", label: "短期状态（48h 半衰期，冷却退 L2）" },
              { value: "medium", label: "中期阶段（14天半衰期，项目/关注点）" },
              { value: "long", label: "长期稳定（60天半衰期，身份/喜好/雷点）" },
            ]}
          />
          <Select
            label="加载方式"
            value={activation}
            onValueChange={(value) => setActivation(value as MemoryActivationView)}
            options={[
              { value: "global", label: "全局常驻（任何话题直读）" },
              { value: "contextual", label: "按需渐进（目录索引 + 按需召回）" },
            ]}
          />
        </div>
        <div className="form-grid">
          {member && (
            <Select
              label="生效范围"
              value={scopeMode}
              onValueChange={(value) => setScopeMode(value as MemoryScopeModeView)}
              options={[
                { value: "global", label: "跨会话全局生效（私聊仍隔离）" },
                { value: "conversation", label: "仅当前会话生效" },
              ]}
            />
          )}
          <Input
            label="语义标签（逗号或空格分隔，最多 8 个）"
            placeholder="如：咖啡, 饮品, 口味"
            value={tagsRaw}
            onChange={(event) => setTagsRaw(event.target.value)}
          />
        </div>
        {entry && (
          <Checkbox
            label="标记为有争议（不参与回忆）"
            checked={disputed}
            onChange={(event) => setDisputed(event.target.checked)}
          />
        )}
        <ActionFeedback error={action.error} success={null} />
        <div className="memory-editor-footer">
          {entry ? (
            <div className="form-actions">
              <Button
                variant="danger"
                disabled={action.pending}
                onClick={() => onRequestDelete(entry)}
              >
                <Trash2 size={14} strokeWidth={1.75} aria-hidden="true" />
                删除
              </Button>
              {entry.validTo && (
                <Button
                  variant="secondary"
                  disabled={action.pending}
                  onClick={() => void onRestore(entry)}
                >
                  <ArchiveRestore size={14} strokeWidth={1.75} aria-hidden="true" />
                  恢复活跃
                </Button>
              )}
            </div>
          ) : (
            <span />
          )}
          <div className="form-actions">
            <Button variant="secondary" onClick={onClose} disabled={action.pending}>
              取消
            </Button>
            <Button
              type="submit"
              variant="primary"
              loading={action.pending}
              disabled={!slot.trim() || !content.trim() || (!entry && member && !subject)}
            >
              保存记忆
            </Button>
          </div>
        </div>
      </form>
      {entry && (
        <div className="memory-history compact-stack">
          <h3>版本历史</h3>
          {history.error && <LoadError message={history.error} retry={history.refresh} />}
          {!history.data && history.loading && <Skeleton rows={2} />}
          {history.data?.map((version) => (
            <div className="memory-history-item" key={version.revision}>
              <div className="row spread wrap">
                <p className="caption word-wrap">
                  <span className="numeric">版本 {version.revision}</span> ·{" "}
                  {version.source === "self"
                    ? "用户自述"
                    : version.source === "derived"
                      ? "模型整理"
                      : "控制台编辑"}{" "}
                  ·{" "}
                  <time className="numeric" dateTime={version.validFrom}>
                    {dateTime(version.validFrom)}
                  </time>
                </p>
                <Badge tone={version.validTo ? "neutral" : "accent"}>
                  {version.validTo ? "历史/已退役" : "当前"}
                </Badge>
              </div>
              <p className="memory-row-content word-wrap">{version.content}</p>
              {version.evidence.length > 0 && (
                <details className="memory-evidence">
                  <summary>查看原消息（{number(version.evidence.length)}）</summary>
                  <div className="memory-evidence-list">
                    {version.evidence.map((evidence) => (
                      <div className="memory-evidence-item" key={evidence.id}>
                        <p className="caption numeric">{dateTime(evidence.sentAt)}</p>
                        <p className="word-wrap">
                          {evidence.excerpt}
                          {evidence.truncated ? "…" : ""}
                        </p>
                        <p className="caption word-wrap">
                          记录 ID：<code>{evidence.id}</code>
                        </p>
                      </div>
                    ))}
                  </div>
                </details>
              )}
            </div>
          ))}
        </div>
      )}
    </Dialog>
  );
}
