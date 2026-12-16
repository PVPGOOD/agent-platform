import { useMemo, useState, type Ref } from "react";
import type { ConnectorView, ConversationView } from "@agent-platform/api-contracts";
import { CheckSquare, MessageSquare, Pencil, Plus, Trash2 } from "lucide-react";
import { Button } from "../../components/ui/Button.js";
import { LoadError, Skeleton } from "../../components/ui/Feedback.js";

export type LocalConversation = { connectorId: string; externalId: string };
export type ConversationTarget = ConversationView | LocalConversation;

function isMockConversation(item: ConversationTarget): boolean {
  if (!("id" in item)) return true;
  return item.platform === "mock" || item.connectorId.startsWith("mock-");
}

function targetKey(item: ConversationTarget): string {
  return "id" in item ? `id:${item.id}` : `draft:${draftKey(item)}`;
}

export function ConversationDirectory({
  panelRef,
  conversations,
  connectors,
  drafts,
  selected,
  canCreate,
  busy,
  feedback,
  loading,
  error,
  onSelect,
  onDraft,
  onCreate,
  onRename,
  onDelete,
  onBatchDelete,
  retry,
}: {
  panelRef: Ref<HTMLElement>;
  conversations: ConversationView[];
  connectors: ConnectorView[];
  drafts: LocalConversation[];
  selected: string | undefined;
  canCreate: boolean;
  busy: boolean;
  feedback: string | null;
  loading: boolean;
  error: string | null;
  onSelect(id: string): void;
  onDraft(draft: LocalConversation): void;
  onCreate(): void;
  onRename(target: ConversationTarget): void;
  onDelete(target: ConversationTarget): void;
  onBatchDelete(targets: ConversationTarget[], label: string): void;
  retry(): void;
}) {
  const [selecting, setSelecting] = useState(false);
  const [checkedKeys, setCheckedKeys] = useState<string[]>([]);

  const allTargets = useMemo<ConversationTarget[]>(
    () => [...drafts, ...conversations],
    [drafts, conversations],
  );
  const allTargetMap = useMemo(
    () => new Map(allTargets.map((item) => [targetKey(item), item] as const)),
    [allTargets],
  );
  const validChecked = useMemo(
    () => checkedKeys.filter((key) => allTargetMap.has(key)),
    [checkedKeys, allTargetMap],
  );
  const checkedSet = useMemo(() => new Set(validChecked), [validChecked]);
  const mockTargets = useMemo(() => allTargets.filter(isMockConversation), [allTargets]);

  const toggleChecked = (item: ConversationTarget) => {
    const key = targetKey(item);
    setCheckedKeys((prev) =>
      prev.includes(key) ? prev.filter((existing) => existing !== key) : [...prev, key],
    );
  };

  const exitSelectMode = () => {
    setSelecting(false);
    setCheckedKeys([]);
  };

  const groups = new Map<string, ConversationView[]>();
  const connectorNames = new Map(connectors.map(({ connectorId, name }) => [connectorId, name]));
  for (const conversation of conversations) {
    const group = groups.get(conversation.connectorId);
    if (group) group.push(conversation);
    else groups.set(conversation.connectorId, [conversation]);
  }
  function renameButton(target: ConversationTarget, name: string) {
    return (
      <Button
        variant="ghost"
        shape="rounded"
        iconOnly
        disabled={busy}
        aria-label={`重命名会话：${name}`}
        title="重命名"
        onClick={() => onRename(target)}
      >
        <Pencil size={14} strokeWidth={1.75} aria-hidden="true" />
      </Button>
    );
  }
  function deleteButton(target: ConversationTarget, name: string) {
    return (
      <Button
        variant="ghost"
        shape="rounded"
        iconOnly
        className="workbench-directory-delete"
        disabled={busy}
        aria-label={`删除会话：${name}`}
        title="删除会话"
        onClick={() => onDelete(target)}
      >
        <Trash2 size={14} strokeWidth={1.75} aria-hidden="true" />
      </Button>
    );
  }

  return (
    <aside
      ref={panelRef}
      tabIndex={-1}
      className="surface workbench-directory"
      aria-label="历史会话"
    >
      <div className="workbench-directory-heading">
        <div className="workbench-directory-bar">
          <h2>会话</h2>
          <div className="workbench-directory-head-actions">
            {allTargets.length > 0 && (
              <Button
                variant="ghost"
                shape="rounded"
                disabled={busy}
                aria-pressed={selecting}
                onClick={() => (selecting ? exitSelectMode() : setSelecting(true))}
              >
                <CheckSquare size={14} strokeWidth={1.75} aria-hidden="true" />
                {selecting ? "完成" : "多选"}
              </Button>
            )}
            <Button
              variant="ghost"
              shape="rounded"
              onClick={onCreate}
              disabled={!canCreate || busy}
            >
              <Plus size={15} strokeWidth={1.75} aria-hidden="true" />
              新建
            </Button>
          </div>
        </div>
        {!selecting && mockTargets.length > 0 && (
          <div className="workbench-directory-tools">
            <span className="caption numeric">本地 Mock {mockTargets.length} 个</span>
            <button
              type="button"
              className="workbench-directory-text-btn"
              disabled={busy}
              onClick={() =>
                onBatchDelete(mockTargets, `全部 ${mockTargets.length} 个本地 Mock 会话`)
              }
            >
              一键清空 Mock
            </button>
          </div>
        )}
        {selecting && (
          <div className="workbench-directory-bulk">
            <div className="workbench-directory-bulk-links">
              <button
                type="button"
                className="workbench-directory-text-btn"
                disabled={busy}
                onClick={() =>
                  setCheckedKeys(
                    validChecked.length === allTargets.length ? [] : allTargets.map(targetKey),
                  )
                }
              >
                {validChecked.length === allTargets.length ? "取消全选" : "全选"}
              </button>
              {mockTargets.length > 0 && (
                <button
                  type="button"
                  className="workbench-directory-text-btn"
                  disabled={busy}
                  onClick={() => setCheckedKeys(mockTargets.map(targetKey))}
                >
                  仅选 Mock
                </button>
              )}
            </div>
            <Button
              variant="danger"
              shape="rounded"
              disabled={busy || validChecked.length === 0}
              onClick={() => {
                const picked = validChecked
                  .map((key) => allTargetMap.get(key))
                  .filter((item): item is ConversationTarget => Boolean(item));
                if (!picked.length) return;
                onBatchDelete(picked, `已选中的 ${picked.length} 个会话`);
                exitSelectMode();
              }}
            >
              <Trash2 size={13} strokeWidth={1.75} aria-hidden="true" />
              删除所选 ({validChecked.length})
            </Button>
          </div>
        )}
        {!canCreate && <p className="caption">连接 Mock 连接器后可新建会话。</p>}
        {feedback && (
          <p className="caption" role="status">
            {feedback}
          </p>
        )}
      </div>
      <div className="workbench-directory-scroll" aria-busy={loading}>
        {error && <LoadError message={error} retry={retry} />}
        {loading && !conversations.length && <Skeleton rows={3} />}
        {!loading && !error && !groups.size && !drafts.length && (
          <p className="caption">暂无会话。</p>
        )}
        {drafts.length > 0 && (
          <div className="model-group-nav" role="group" aria-label="草稿会话">
            {drafts.map((draft) => {
              const key = targetKey(draft);
              const checked = checkedSet.has(key);
              return (
                <div
                  className={`workbench-directory-row ${checked ? "is-checked" : ""}`}
                  key={draftKey(draft)}
                >
                  {selecting && (
                    <input
                      type="checkbox"
                      className="workbench-directory-check"
                      aria-label={`选择草稿会话：${draft.externalId}`}
                      checked={checked}
                      disabled={busy}
                      onChange={() => toggleChecked(draft)}
                    />
                  )}
                  <Button
                    shape="rounded"
                    variant="ghost"
                    aria-pressed={!selecting && selected === draftKey(draft)}
                    disabled={busy}
                    title={`${draft.externalId} · ${connectorNames.get(draft.connectorId) ?? draft.connectorId}`}
                    onClick={() => (selecting ? toggleChecked(draft) : onDraft(draft))}
                  >
                    <MessageSquare size={15} aria-hidden="true" />
                    <span className="workbench-conv-title">{draft.externalId}</span>
                  </Button>
                  {!selecting && (
                    <div className="workbench-directory-actions">
                      {renameButton(draft, draft.externalId)}
                      {deleteButton(draft, draft.externalId)}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
        {[...groups].map(([connector, entries]) => (
          <div className="model-group-nav" role="group" aria-label={connector} key={connector}>
            {groups.size > 1 && (
              <p className="caption workbench-directory-group" title={connector}>
                {connectorNames.get(connector) ?? connector}
              </p>
            )}
            {entries.map((conversation) => {
              const key = targetKey(conversation);
              const checked = checkedSet.has(key);
              return (
                <div
                  className={`workbench-directory-row ${checked ? "is-checked" : ""}`}
                  key={conversation.id}
                >
                  {selecting && (
                    <input
                      type="checkbox"
                      className="workbench-directory-check"
                      aria-label={`选择会话：${conversation.name}`}
                      checked={checked}
                      disabled={busy}
                      onChange={() => toggleChecked(conversation)}
                    />
                  )}
                  <Button
                    shape="rounded"
                    variant="ghost"
                    aria-pressed={!selecting && selected === conversation.id}
                    disabled={busy}
                    title={conversation.name}
                    onClick={() =>
                      selecting ? toggleChecked(conversation) : onSelect(conversation.id)
                    }
                  >
                    <MessageSquare size={15} aria-hidden="true" />
                    <span className="workbench-conv-title">{conversation.name}</span>
                  </Button>
                  {!selecting && (
                    <div className="workbench-directory-actions">
                      {renameButton(conversation, conversation.name)}
                      {deleteButton(conversation, conversation.name)}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        ))}
      </div>
    </aside>
  );
}

function draftKey(draft: LocalConversation) {
  return JSON.stringify([draft.connectorId, draft.externalId]);
}

export { draftKey };
