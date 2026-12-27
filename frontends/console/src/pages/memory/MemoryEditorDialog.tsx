import { useCallback, useState } from "react";
import {
  MEMORY_CREATE_CONTENT_LIMIT,
  MEMORY_EDIT_CONTENT_LIMIT,
  type ApiClient,
  type MemoryActivationView,
  type MemoryHorizonView,
  type MemoryScopeModeView,
  type MemoryView,
} from "@agent-platform/api-contracts";
import { ArchiveRestore, Trash2 } from "lucide-react";
import { ActionFeedback } from "../../components/Layout.js";
import { Button } from "../../components/ui/Button.js";
import { Dialog } from "../../components/ui/Dialog.js";
import { Badge, LoadError, Skeleton } from "../../components/ui/Feedback.js";
import { Checkbox, Input, Textarea } from "../../components/ui/Fields.js";
import { Select } from "../../components/ui/Select.js";
import { useAction } from "../../hooks/useAction.js";
import { useResource } from "../../hooks/useResource.js";
import { dateTime, number } from "../../lib/format.js";
import {
  groupKinds,
  groupLongKinds,
  groupShortKinds,
  kinds,
  memberKinds,
  parseTagsInput,
  tierOf,
  type MemoryConversationOption,
  type MemoryEditorTarget,
  type MemoryTier,
} from "./memory-helpers.js";

const EDITOR_TIER_LABELS: Record<MemoryTier, string> = {
  member: "用户记忆",
  group_short: "话题概览",
  group_long: "群记忆",
};

export function MemoryEditorDialog({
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
  conversations: readonly MemoryConversationOption[];
  allowConversationPick: boolean;
  target: MemoryEditorTarget;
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
      title={entry ? `编辑记忆：${entry.slot}` : `新增${EDITOR_TIER_LABELS[tier]}`}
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
