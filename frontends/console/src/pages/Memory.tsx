import { useCallback, useId, useState } from "react";
import type { ApiClient, MemoryView } from "@agent-platform/api-contracts";
import { BookOpen } from "lucide-react";
import { ActionFeedback, PageHeader, Section } from "../components/Layout.js";
import { Button } from "../components/ui/Button.js";
import { Dialog } from "../components/ui/Dialog.js";
import { Badge, EmptyState, LoadError, Skeleton } from "../components/ui/Feedback.js";
import { Checkbox, Input, Textarea } from "../components/ui/Fields.js";
import { useAction } from "../hooks/useAction.js";
import { useResource } from "../hooks/useResource.js";
import { dateTime } from "../lib/format.js";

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
  const conversations = useResource(useCallback(() => api.conversations(), [api]));
  const [selection, setSelection] = useState("");
  const field = useId();
  const items = conversations.data ?? [];
  const current = items.find((item) => item.id === selection) ?? items[0];
  return (
    <>
      <PageHeader
        title="记忆"
        description="查看各会话的长期记忆、来源和历史版本。在 Agent 配置中为「记忆整理员」选择模型，可开启自动整理。"
      />
      <Section title="会话范围">
        <div className="surface-body compact-stack">
          {conversations.error && (
            <LoadError message={conversations.error} retry={conversations.refresh} />
          )}
          {!conversations.data && conversations.loading && <Skeleton rows={2} />}
          {current ? (
            <div className="ui-field">
              <label htmlFor={field}>选择会话</label>
              <select
                className="ui-input"
                id={field}
                value={current.id}
                onChange={(event) => setSelection(event.target.value)}
              >
                {items.map((item) => (
                  <option value={item.id} key={item.id}>
                    {item.name} · {item.platform}
                  </option>
                ))}
              </select>
            </div>
          ) : (
            conversations.data && (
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
            )
          )}
        </div>
      </Section>
      {current && <MemoryList key={current.id} api={api} id={current.id} />}
    </>
  );
}

function MemoryList({ api, id }: { api: ApiClient; id: string }) {
  const resource = useResource(useCallback(() => api.memories(id), [api, id]));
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
            description={
              member ? "只在回答对应成员时使用。" : "只在当前会话共享，包含背景、决定与共识。"
            }
            action={
              <Button variant={member ? "primary" : "secondary"} onClick={() => edit(scope)}>
                {member ? "新增群友记忆" : "新增群记忆"}
              </Button>
            }
          >
            <div className="surface-body compact-stack" aria-busy={resource.loading}>
              {!resource.data && resource.loading && <Skeleton rows={2} />}
              {items?.length === 0 && (
                <EmptyState
                  icon={BookOpen}
                  title={member ? "还没有群友记忆" : "还没有群记忆"}
                  description={
                    member
                      ? "可为成员新增画像或偏好，也可以在会话中说「我住在上海」「我是学生」或「我喜欢喝茶」。"
                      : "可记录当前会话的背景、已经确认的决定或群共识。"
                  }
                />
              )}
              {items?.map((item) => (
                <article className="surface surface-body compact-stack" key={item.id}>
                  <h3 className="word-wrap">{item.slot}</h3>
                  <p className="word-wrap">{item.content}</p>
                  <p className="caption word-wrap">
                    {kinds[item.kind]} · {item.subjectName ?? (member ? item.subject : "整个会话")}{" "}
                    · {dateTime(item.validFrom)}
                  </p>
                  <div className="form-actions">
                    <Badge tone={item.status === "disputed" ? "warning" : "neutral"}>
                      {item.status === "disputed" ? "有争议 · 不参与回忆" : "生效中"}
                    </Badge>
                    <Button variant="secondary" onClick={() => edit(item)}>
                      查看 / 修改
                    </Button>
                  </div>
                </article>
              ))}
            </div>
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
  const subjectField = useId();
  const kindField = useId();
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
  return (
    <Dialog
      open
      busy={action.pending}
      onClose={onClose}
      title={entry ? `记忆：${entry.slot}` : member ? "新增群友记忆" : "新增群记忆"}
      description={
        entry
          ? "保存会留下旧版本；有争议的条目不进入 Agent 上下文。"
          : member
            ? "仅可为当前会话里发过言的成员新增记忆。"
            : "群记忆只用于当前会话，不授予模型任何权限。"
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
                <div className="ui-field">
                  <label htmlFor={subjectField}>群友</label>
                  <select
                    className="ui-input"
                    id={subjectField}
                    value={subject}
                    onChange={(e) => setSubject(e.target.value)}
                    required
                    data-dialog-initial-focus
                  >
                    <option value="">
                      {participants.loading ? "正在加载群友…" : "请选择群友"}
                    </option>
                    {participants.data?.map((item) => (
                      <option key={item.id} value={item.id}>
                        {item.name} · {item.userId}
                      </option>
                    ))}
                  </select>
                </div>
                {participants.error && (
                  <LoadError message={participants.error} retry={participants.refresh} />
                )}
                {participants.data?.length === 0 && (
                  <p className="caption">还没有发过言的成员，暂不能新增群友记忆。</p>
                )}
              </>
            )}
            <div className="ui-field">
              <label htmlFor={kindField}>类别</label>
              {member ? (
                <select
                  className="ui-input"
                  id={kindField}
                  value={memberKind}
                  onChange={(e) => setMemberKind(e.target.value as typeof memberKind)}
                >
                  {memberKinds.map((kind) => (
                    <option value={kind} key={kind}>
                      {kinds[kind]}
                    </option>
                  ))}
                </select>
              ) : (
                <select
                  className="ui-input"
                  id={kindField}
                  value={groupKind}
                  onChange={(e) => setGroupKind(e.target.value as typeof groupKind)}
                  data-dialog-initial-focus
                >
                  {groupKinds.map((kind) => (
                    <option value={kind} key={kind}>
                      {kinds[kind]}
                    </option>
                  ))}
                </select>
              )}
            </div>
            <Input
              label="名称"
              value={slot}
              onChange={(event) => setSlot(event.target.value)}
              required
              maxLength={48}
            />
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
        <div className="compact-stack">
          <h3>版本历史</h3>
          {history.error && <LoadError message={history.error} retry={history.refresh} />}
          {!history.data && history.loading && <Skeleton rows={2} />}
          {history.data?.map((version) => (
            <div className="compact-stack" key={version.revision}>
              <p className="caption word-wrap">
                版本 {version.revision} ·{" "}
                {version.source === "self"
                  ? "用户自述"
                  : version.source === "derived"
                    ? "模型整理"
                    : "控制台编辑"}{" "}
                · {dateTime(version.validFrom)} · {version.validTo ? "历史" : "当前"}
              </p>
              <p className="word-wrap">{version.content}</p>
              {version.evidence.length > 0 && (
                <details>
                  <summary>查看原消息</summary>
                  {version.evidence.map((evidence) => (
                    <div key={evidence.id}>
                      <p className="caption">{dateTime(evidence.sentAt)}</p>
                      <p className="word-wrap">
                        {evidence.excerpt}
                        {evidence.truncated ? "…" : ""}
                      </p>
                      <p className="caption word-wrap">记录 ID：{evidence.id}</p>
                    </div>
                  ))}
                </details>
              )}
            </div>
          ))}
        </div>
      )}
    </Dialog>
  );
}
