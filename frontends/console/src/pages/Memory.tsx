import { useCallback, useState } from "react";
import type { ApiClient, MemoryView } from "@agent-platform/api-contracts";
import { BookOpen, Plus, RefreshCw } from "lucide-react";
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
  preference: "偏好与喜好",
  consensus: "群共识",
  background: "群背景",
  decision: "群决定",
};
const memberKinds = ["profile", "preference"] as const;
const groupKinds = ["consensus", "background", "decision"] as const;

export function Memory({ api }: { api: ApiClient }) {
  const conversations = useResource(
    useCallback(() => api.conversations(), [api]),
    undefined,
    { scope: api, key: "memory:conversations" },
  );
  const [selection, setSelection] = useState("");
  const [refreshTick, setRefreshTick] = useState(0);
  const items = conversations.data ?? [];
  const current = items.find((item) => item.id === selection) ?? items[0];
  const refresh = () => {
    conversations.refresh();
    setRefreshTick((value) => value + 1);
  };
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
                {items.map((item) => (
                  <Button
                    key={item.id}
                    variant="ghost"
                    shape="rounded"
                    aria-pressed={item.id === current.id}
                    onClick={() => setSelection(item.id)}
                  >
                    <span className="agent-nav-identity word-wrap">
                      <span>{item.name}</span>
                      <span className="caption">{item.platform}</span>
                    </span>
                  </Button>
                ))}
              </div>
            </nav>
            <div className="memory-content stack">
              <MemoryList key={`${current.id}:${refreshTick}`} api={api} id={current.id} />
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
    </>
  );
}

function MemoryList({ api, id }: { api: ApiClient; id: string }) {
  const resource = useResource(
    useCallback(() => api.memories(id), [api, id]),
    undefined,
    { scope: api, key: `memory:${id}` },
  );
  const [editor, setEditor] = useState<MemoryView | "member" | "group" | null>(null);
  const [notice, setNotice] = useState("");
  const edit = (next: NonNullable<typeof editor>) => {
    setNotice("");
    setEditor(next);
  };
  return (
    <>
      <ActionFeedback error={null} success={notice || null} />
      {resource.error && <LoadError message={resource.error} retry={resource.refresh} />}
      {(["member", "group"] as const).map((scope) => {
        const member = scope === "member";
        const items = resource.data?.filter((item) => (item.subject !== "group") === member);
        return (
          <Section
            key={scope}
            title={member ? "群友记忆" : "群记忆"}
            {...(items ? { description: `${number(items.length)} 条` } : {})}
            action={
              <Button variant={member ? "primary" : "secondary"} onClick={() => edit(scope)}>
                <Plus size={16} strokeWidth={1.75} aria-hidden="true" />
                {member ? "新增群友记忆" : "新增群记忆"}
              </Button>
            }
          >
            {!resource.data && resource.loading ? (
              <div className="surface-body" aria-busy="true">
                <Skeleton rows={2} />
              </div>
            ) : items?.length ? (
              <div className="memory-list" aria-busy={resource.loading}>
                {items.map((item) => (
                  <article className="memory-row" key={item.id}>
                    <div className="memory-row-head">
                      <div className="inline-heading">
                        <h3 className="word-wrap">{item.slot}</h3>
                        <Badge tone={item.status === "disputed" ? "warning" : "neutral"}>
                          {item.status === "disputed" ? "有争议 · 不参与回忆" : "生效中"}
                        </Badge>
                      </div>
                      <Button variant="secondary" onClick={() => edit(item)}>
                        查看 / 修改
                      </Button>
                    </div>
                    <p className="memory-row-content word-wrap">{item.content}</p>
                    <p className="caption memory-row-meta word-wrap">
                      <span>{kinds[item.kind]}</span>
                      <span aria-hidden="true">·</span>
                      <span>{item.subjectName ?? (member ? item.subject : "整个会话")}</span>
                      <span aria-hidden="true">·</span>
                      <time className="numeric" dateTime={item.validFrom}>
                        {dateTime(item.validFrom)}
                      </time>
                    </p>
                  </article>
                ))}
              </div>
            ) : (
              items && (
                <EmptyState
                  icon={BookOpen}
                  title={member ? "还没有群友记忆" : "还没有群记忆"}
                  description={member ? "暂无成员画像或偏好。" : "暂无会话背景、决定或共识。"}
                />
              )
            )}
          </Section>
        );
      })}
      {editor && (
        <MemoryEditor
          api={api}
          conversation={id}
          target={editor}
          onClose={() => setEditor(null)}
          onSave={() => {
            setEditor(null);
            setNotice("记忆已保存");
            resource.refresh();
          }}
        />
      )}
    </>
  );
}

function MemoryEditor({
  api,
  conversation,
  target,
  onClose,
  onSave,
}: {
  api: ApiClient;
  conversation: string;
  target: MemoryView | "member" | "group";
  onClose(): void;
  onSave(): void;
}) {
  const entry = typeof target === "object" ? target : null;
  const member = target === "member";
  const [slot, setSlot] = useState(entry?.slot ?? "");
  const [content, setContent] = useState(entry?.content ?? "");
  const [disputed, setDisputed] = useState(entry?.status === "disputed");
  const [memberKind, setMemberKind] = useState<(typeof memberKinds)[number]>("profile");
  const [groupKind, setGroupKind] = useState<(typeof groupKinds)[number]>("consensus");
  const [subject, setSubject] = useState("");
  const action = useAction();
  const participants = useResource(
    useCallback(
      () => (member ? api.memoryParticipants(conversation) : Promise.resolve([])),
      [api, conversation, member],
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
  const kindOptions = (member ? memberKinds : groupKinds).map((kind) => ({
    value: kind,
    label: kinds[kind],
  }));
  return (
    <Dialog
      open
      busy={action.pending}
      onClose={onClose}
      title={entry ? `记忆：${entry.slot}` : member ? "新增群友记忆" : "新增群记忆"}
      description={
        entry ? "保存会保留历史版本。" : member ? "选择当前会话中的成员。" : "仅用于当前会话。"
      }
    >
      <form
        className="compact-stack"
        onSubmit={async (event) => {
          event.preventDefault();
          if (member && !subject) return;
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
                      : { scope: "group", kind: groupKind, slot, content },
                  ),
            "记忆已保存",
          );
          if (result.ok) onSave();
        }}
      >
        {!entry && (
          <>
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
                  <p className="caption">还没有发过言的成员，暂不能新增群友记忆。</p>
                )}
              </>
            )}
            <div className="form-grid">
              <Select
                label="类别"
                value={member ? memberKind : groupKind}
                onValueChange={(value) => {
                  if (member) setMemberKind(value as typeof memberKind);
                  else setGroupKind(value as typeof groupKind);
                }}
                options={kindOptions}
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
          maxLength={500}
        />
        {entry && (
          <Checkbox
            label="标记为有争议"
            checked={disputed}
            onChange={(event) => setDisputed(event.target.checked)}
          />
        )}
        <ActionFeedback error={action.error} success={null} />
        <div className="form-actions">
          <Button variant="secondary" onClick={onClose} disabled={action.pending}>
            取消
          </Button>
          <Button
            type="submit"
            variant="primary"
            loading={action.pending}
            disabled={!slot.trim() || !content.trim() || (member && !subject)}
          >
            保存记忆
          </Button>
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
