import { useCallback, useState } from "react";
import {
  MEMORY_CREATE_CONTENT_LIMIT,
  MEMORY_EDIT_CONTENT_LIMIT,
  type ApiClient,
  type MemoryView,
} from "@agent-platform/api-contracts";
import {
  BookOpen,
  CheckSquare,
  ChevronDown,
  Pencil,
  Plus,
  RefreshCw,
  Search,
  Trash2,
  User,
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
  preference: "偏好与领域",
  summary: "话题概览",
  consensus: "群共识",
  background: "群背景",
  decision: "群决定",
};
const memberKinds = ["profile", "preference"] as const;
const groupShortKinds = ["summary"] as const;
const groupLongKinds = ["consensus", "background", "decision"] as const;
const groupKinds = [...groupShortKinds, ...groupLongKinds] as const;

type MemoryTier = "member" | "group_short" | "group_long";
type MemoryTab = "all" | MemoryTier;

const tierOf = (item: MemoryView): MemoryTier =>
  item.subject !== "group" ? "member" : item.kind === "summary" ? "group_short" : "group_long";

const tabLabels: Record<MemoryTab, string> = {
  all: "全部",
  member: "用户长记忆",
  group_short: "群短记忆",
  group_long: "群长记忆",
};

export function Memory({ api }: { api: ApiClient }) {
  const conversations = useResource(
    useCallback(() => api.conversations(), [api]),
    undefined,
    { scope: api, key: "memory:conversations" },
  );
  const [selection, setSelection] = useState("");
  const [refreshTick, setRefreshTick] = useState(0);
  const [clearScopeTarget, setClearScopeTarget] = useState<{ id: string; name: string } | null>(
    null,
  );
  const [scopeNotice, setScopeNotice] = useState("");
  const clearingScope = useAction();
  const items = conversations.data ?? [];
  const current = items.find((item) => item.id === selection) ?? items[0];
  const refresh = () => {
    conversations.refresh();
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
    setRefreshTick((value) => value + 1);
  }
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
      <div className="stack" aria-busy={conversations.loading}>
        <ActionFeedback error={null} success={scopeNotice || null} />
        {conversations.error && (
          <LoadError message={conversations.error} retry={conversations.refresh} />
        )}
        {!conversations.data && conversations.loading && (
          <Section title="加载会话列表">
            <div className="surface-body">
              <Skeleton rows={4} />
            </div>
          </Section>
        )}
        {current ? (
          <div className="memory-layout">
            <nav className="surface memory-nav" aria-label="会话列表">
              <div className="model-group-nav" role="group" aria-label="选择会话">
                <p className="caption agent-nav-heading">会话范围</p>
                {items.map((item) => {
                  const hasDuplicateName =
                    items.filter((other) => other.name === item.name).length > 1;
                  const shortId = item.id.slice(-6);
                  return (
                    <div className="memory-nav-row" key={item.id}>
                      <Button
                        variant="ghost"
                        shape="rounded"
                        aria-pressed={item.id === current.id}
                        onClick={() => {
                          setSelection(item.id);
                          setScopeNotice("");
                        }}
                      >
                        <span className="agent-nav-identity word-wrap">
                          <span>{item.name}</span>
                          <span className="caption">
                            {item.platform}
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
            </nav>
            <div className="memory-content stack">
              <MemoryPanel
                key={`${current.id}:${refreshTick}`}
                api={api}
                id={current.id}
                conversationName={current.name}
                onRequestClearConversation={() => {
                  clearingScope.reset();
                  setClearScopeTarget({ id: current.id, name: current.name });
                }}
              />
            </div>
          </div>
        ) : (
          conversations.data && (
            <Section title="会话范围">
              <EmptyState
                icon={BookOpen}
                title="还没有会话"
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
          description="将永久删除该会话范围内的全部用户长记忆、群短记忆、群长记忆及其历史版本，同时重置压缩游标，无法撤销。"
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
  id,
  conversationName,
  onRequestClearConversation,
}: {
  api: ApiClient;
  id: string;
  conversationName: string;
  onRequestClearConversation(): void;
}) {
  const resource = useResource(
    useCallback(() => api.memories(id), [api, id]),
    undefined,
    { scope: api, key: `memory:${id}` },
  );
  const [tab, setTab] = useState<MemoryTab>("all");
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

  const all = resource.data ?? [];
  const counts: Record<MemoryTab, number> = {
    all: all.length,
    member: all.filter((item) => tierOf(item) === "member").length,
    group_short: all.filter((item) => tierOf(item) === "group_short").length,
    group_long: all.filter((item) => tierOf(item) === "group_long").length,
  };
  const term = query.trim().toLowerCase();
  const visible = all.filter((item) => {
    if (tab !== "all" && tierOf(item) !== tab) return false;
    if (!term) return true;
    return `${item.slot} ${item.content} ${item.subjectName ?? ""} ${kinds[item.kind]}`
      .toLowerCase()
      .includes(term);
  });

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
  const createTier: MemoryTier = tab === "all" ? "member" : tab;

  async function confirmDelete() {
    if (!deleteTarget) return;
    const target = deleteTarget;
    const result = await deletion.execute(
      () => api.deleteMemory(id, target.id),
      `已删除记忆「${target.slot}」`,
    );
    if (!result.ok) return;
    setDeleteTarget(null);
    setEditor(null);
    setSelectedIds((prev) => prev.filter((itemId) => itemId !== target.id));
    setNotice(`已删除记忆「${target.slot}」`);
    resource.refresh();
  }

  async function confirmBatchDelete() {
    if (!batchDeleteTargets || !batchDeleteTargets.length) return;
    const targets = batchDeleteTargets;
    const result = await deletion.execute(async () => {
      const res = await api.deleteMemories(
        id,
        targets.map((item) => item.id),
      );
      return res.deletedCount;
    }, "已批量删除记忆");
    if (!result.ok) return;
    setBatchDeleteTargets(null);
    exitSelecting();
    setNotice(`已删除 ${number(result.value)} 条记忆`);
    resource.refresh();
  }

  const renderRow = (item: MemoryView, hideSubject = false) => {
    const tier = tierOf(item);
    const checked = selectedIdSet.has(item.id);
    return (
      <article
        className={`memory-card ${checked ? "memory-card--selected" : ""}`}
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
            {item.status === "disputed" && <Badge tone="warning">有争议</Badge>}
          </div>
          {!selecting && (
            <div className="memory-row-actions">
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
        <p className="caption memory-row-meta word-wrap">
          {!hideSubject && (
            <>
              <span>{tabLabels[tier]}</span>
              <span aria-hidden="true">·</span>
              <span>{item.subjectName ?? (tier === "member" ? item.subject : "当前会话")}</span>
              <span aria-hidden="true">·</span>
            </>
          )}
          <time className="numeric" dateTime={item.validFrom}>
            {dateTime(item.validFrom)}
          </time>
        </p>
      </article>
    );
  };

  const memberGroups = new Map<string, { subject: string; label: string; items: MemoryView[] }>();
  if (tab === "member") {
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
      <ActionFeedback error={null} success={notice || null} />
      {resource.error && <LoadError message={resource.error} retry={resource.refresh} />}
      <section className="surface" aria-label="记忆列表">
        <div className="memory-toolbar">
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
          <div className="memory-toolbar-actions">
            <div className="memory-search">
              <Search size={14} strokeWidth={1.75} aria-hidden="true" />
              <input
                type="search"
                className="ui-input"
                aria-label="搜索记忆"
                placeholder="搜索名称、内容或成员"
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
                <Button
                  variant="ghost"
                  className="workbench-directory-delete"
                  title={`清空「${conversationName}」的全部记忆`}
                  onClick={onRequestClearConversation}
                >
                  <Trash2 size={15} strokeWidth={1.75} aria-hidden="true" />
                  清空会话记忆
                </Button>
              </>
            )}
            <Button variant="primary" onClick={() => openEditor(createTier)}>
              <Plus size={15} strokeWidth={1.75} aria-hidden="true" />
              {tab === "group_short"
                ? "新增话题概览"
                : tab === "group_long"
                  ? "新增群长记忆"
                  : "新增记忆"}
            </Button>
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
          tab === "member" ? (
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
            title={term ? "没有匹配的记忆" : `还没有${tab === "all" ? "记忆" : tabLabels[tab]}`}
            description={
              term
                ? "换个关键词，或切换其他分类查看。"
                : "对话中主动提及或让 Agent 记住后会自动沉淀，也可手动新增。"
            }
            action={
              term ? (
                <Button onClick={() => setQuery("")}>清除搜索</Button>
              ) : (
                <Button variant="secondary" onClick={() => openEditor(createTier)}>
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
          conversation={id}
          target={editor}
          onClose={() => setEditor(null)}
          onRequestDelete={(item) => {
            deletion.reset();
            setDeleteTarget(item);
          }}
          onSave={() => {
            setEditor(null);
            setNotice("记忆已保存");
            resource.refresh();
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
  conversation,
  target,
  onClose,
  onRequestDelete,
  onSave,
}: {
  api: ApiClient;
  conversation: string;
  target: MemoryView | MemoryTier | { tier: "member"; subject: string };
  onClose(): void;
  onRequestDelete(item: MemoryView): void;
  onSave(): void;
}) {
  const entry = typeof target === "object" && "id" in target ? target : null;
  const presetSubject =
    typeof target === "object" && "subject" in target && !("id" in target) ? target.subject : "";
  const [tier, setTier] = useState<MemoryTier>(
    typeof target === "object" ? ("id" in target ? tierOf(target) : target.tier) : target,
  );
  const member = tier === "member";
  const shortGroup = tier === "group_short";
  const [slot, setSlot] = useState(entry?.slot ?? "");
  const [content, setContent] = useState(entry?.content ?? "");
  const [disputed, setDisputed] = useState(entry?.status === "disputed");
  const [memberKind, setMemberKind] = useState<(typeof memberKinds)[number]>("profile");
  const [groupKind, setGroupKind] = useState<(typeof groupKinds)[number]>(
    shortGroup ? "summary" : "consensus",
  );
  const [subject, setSubject] = useState(presetSubject);
  const action = useAction();
  const participants = useResource(
    useCallback(
      () => (!entry && member ? api.memoryParticipants(conversation) : Promise.resolve([])),
      [api, conversation, entry, member],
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
        entry ? "保存会保留历史版本。" : member ? "选择当前会话中的成员。" : "仅用于当前会话。"
      }
    >
      <form
        className="compact-stack"
        onSubmit={async (event) => {
          event.preventDefault();
          if (!entry && member && !subject) return;
          const result = await action.execute(
            () =>
              entry
                ? api.reviseMemory(conversation, entry.id, {
                    revision: entry.revision,
                    content,
                    status: disputed ? "disputed" : "active",
                  })
                : api.createMemory(
                    conversation,
                    member
                      ? { scope: "member", kind: memberKind, subject, slot, content }
                      : {
                          scope: "group",
                          kind: shortGroup ? "summary" : groupKind,
                          slot,
                          content,
                        },
                  ),
            "记忆已保存",
          );
          if (result.ok) onSave();
        }}
      >
        {!entry && (
          <>
            <Select
              label="记忆层级"
              value={tier}
              onValueChange={(value) => {
                const next = value as MemoryTier;
                setTier(next);
                if (next === "group_short") setGroupKind("summary");
                else if (next === "group_long" && groupKind === "summary")
                  setGroupKind("consensus");
              }}
              options={[
                { value: "member", label: "用户长记忆（画像 / 偏好与领域）" },
                { value: "group_short", label: "群短记忆（近期话题概览）" },
                { value: "group_long", label: "群长记忆（历史议题 / 背景 / 共识 / 决定）" },
              ]}
            />
            {member && (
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
                label="名称"
                data-dialog-initial-focus={!member ? "" : undefined}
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
            <Button
              variant="danger"
              disabled={action.pending}
              onClick={() => onRequestDelete(entry)}
            >
              <Trash2 size={14} strokeWidth={1.75} aria-hidden="true" />
              删除
            </Button>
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
                  {version.validTo ? "历史" : "当前"}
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
