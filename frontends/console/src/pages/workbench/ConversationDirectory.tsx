import type { ConversationView } from "@agent-platform/api-contracts";
import { MessageSquare, Plus, Trash2 } from "lucide-react";
import type { Ref } from "react";
import { Button } from "../../components/ui/Button.js";
import { LoadError, Skeleton } from "../../components/ui/Feedback.js";

export type LocalConversation = { connectorId: string; externalId: string };

export function ConversationDirectory({
  panelRef,
  conversations,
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
  onDelete,
  retry,
}: {
  panelRef: Ref<HTMLElement>;
  conversations: ConversationView[];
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
  onDelete(target: ConversationView | LocalConversation): void;
  retry(): void;
}) {
  const groups = new Map<string, ConversationView[]>();
  for (const conversation of conversations) {
    const group = groups.get(conversation.connectorId);
    if (group) group.push(conversation);
    else groups.set(conversation.connectorId, [conversation]);
  }
  function deleteButton(target: ConversationView | LocalConversation, name: string) {
    return (
      <Button
        variant="ghost"
        shape="rounded"
        iconOnly
        disabled={busy}
        aria-label={`删除会话：${name}`}
        title="删除会话"
        onClick={() => onDelete(target)}
      >
        <Trash2 size={16} strokeWidth={1.75} aria-hidden="true" />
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
        <h2>历史会话</h2>
        <Button shape="rounded" onClick={onCreate} disabled={!canCreate || busy}>
          <Plus size={16} strokeWidth={1.75} aria-hidden="true" />
          新建测试会话
        </Button>
        {!canCreate && <p className="caption">连接 Mock 连接器后可新建测试会话。</p>}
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
          <p className="caption">暂无已归档会话。连接器收到消息后将在这里显示。</p>
        )}
        {drafts.length > 0 && (
          <div className="model-group-nav" role="group" aria-label="测试会话草稿">
            <p className="caption">测试会话草稿</p>
            {drafts.map((draft) => (
              <div className="workbench-directory-row" key={draftKey(draft)}>
                <Button
                  shape="rounded"
                  variant="ghost"
                  aria-pressed={selected === draftKey(draft)}
                  disabled={busy}
                  onClick={() => onDraft(draft)}
                >
                  <MessageSquare size={15} aria-hidden="true" />
                  <span className="word-wrap">{draft.externalId}</span>
                </Button>
                {deleteButton(draft, draft.externalId)}
              </div>
            ))}
          </div>
        )}
        {[...groups].map(([connector, entries]) => (
          <div className="model-group-nav" role="group" aria-label={connector} key={connector}>
            <p className="caption workbench-directory-group" title={connector}>
              <span>{entries[0]?.platform}</span>
              <span aria-hidden="true"> · …{connector.slice(-8)}</span>
            </p>
            {entries.map((conversation) => (
              <div className="workbench-directory-row" key={conversation.id}>
                <Button
                  shape="rounded"
                  variant="ghost"
                  aria-pressed={selected === conversation.id}
                  disabled={busy}
                  onClick={() => onSelect(conversation.id)}
                >
                  <MessageSquare size={15} aria-hidden="true" />
                  <span className="agent-nav-identity word-wrap">
                    <span>{conversation.name}</span>
                    {conversation.name !== conversation.externalId && (
                      <span className="caption">{conversation.externalId}</span>
                    )}
                  </span>
                </Button>
                {conversation.platform === "mock" &&
                  connector.startsWith("mock-") &&
                  deleteButton(conversation, conversation.name)}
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
