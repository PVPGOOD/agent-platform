import type { ConnectorView, ConversationView } from "@agent-platform/api-contracts";
import { MessageSquare, Pencil, Plus, Trash2 } from "lucide-react";
import type { Ref } from "react";
import { Button } from "../../components/ui/Button.js";
import { LoadError, Skeleton } from "../../components/ui/Feedback.js";

export type LocalConversation = { connectorId: string; externalId: string };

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
  onRename(target: ConversationView | LocalConversation): void;
  onDelete(target: ConversationView | LocalConversation): void;
  retry(): void;
}) {
  const groups = new Map<string, ConversationView[]>();
  const connectorNames = new Map(connectors.map(({ connectorId, name }) => [connectorId, name]));
  for (const conversation of conversations) {
    const group = groups.get(conversation.connectorId);
    if (group) group.push(conversation);
    else groups.set(conversation.connectorId, [conversation]);
  }
  function renameButton(target: ConversationView | LocalConversation, name: string) {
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
  function deleteButton(target: ConversationView | LocalConversation, name: string) {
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
          <Button variant="ghost" shape="rounded" onClick={onCreate} disabled={!canCreate || busy}>
            <Plus size={15} strokeWidth={1.75} aria-hidden="true" />
            新建
          </Button>
        </div>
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
            {drafts.map((draft) => (
              <div className="workbench-directory-row" key={draftKey(draft)}>
                <Button
                  shape="rounded"
                  variant="ghost"
                  aria-pressed={selected === draftKey(draft)}
                  disabled={busy}
                  title={`${draft.externalId} · ${connectorNames.get(draft.connectorId) ?? draft.connectorId}`}
                  onClick={() => onDraft(draft)}
                >
                  <MessageSquare size={15} aria-hidden="true" />
                  <span className="workbench-conv-title">{draft.externalId}</span>
                </Button>
                <div className="workbench-directory-actions">
                  {renameButton(draft, draft.externalId)}
                  {deleteButton(draft, draft.externalId)}
                </div>
              </div>
            ))}
          </div>
        )}
        {[...groups].map(([connector, entries]) => (
          <div className="model-group-nav" role="group" aria-label={connector} key={connector}>
            {groups.size > 1 && (
              <p className="caption workbench-directory-group" title={connector}>
                {connectorNames.get(connector) ?? connector}
              </p>
            )}
            {entries.map((conversation) => (
              <div className="workbench-directory-row" key={conversation.id}>
                <Button
                  shape="rounded"
                  variant="ghost"
                  aria-pressed={selected === conversation.id}
                  disabled={busy}
                  title={conversation.name}
                  onClick={() => onSelect(conversation.id)}
                >
                  <MessageSquare size={15} aria-hidden="true" />
                  <span className="workbench-conv-title">{conversation.name}</span>
                </Button>
                <div className="workbench-directory-actions">
                  {renameButton(conversation, conversation.name)}
                  {conversation.platform === "mock" &&
                    connector.startsWith("mock-") &&
                    deleteButton(conversation, conversation.name)}
                </div>
              </div>
            ))}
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
