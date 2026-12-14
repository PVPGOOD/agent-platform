import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import {
  Activity,
  Bot,
  ChevronRight,
  CornerUpLeft,
  MessageSquare,
  Send,
  Wrench,
  X,
} from "lucide-react";
import type { ApiClient, ConversationView, MessageView } from "@agent-platform/api-contracts";
import { ActionFeedback } from "../components/Layout.js";
import { Button } from "../components/ui/Button.js";
import { Checkbox, Input, Textarea } from "../components/ui/Fields.js";
import { Dialog } from "../components/ui/Dialog.js";
import { Alert, Badge, EmptyState, LoadError, Skeleton } from "../components/ui/Feedback.js";
import { useResource } from "../hooks/useResource.js";
import { useAction } from "../hooks/useAction.js";
import { formatPercent, formatTokens, number, time } from "../lib/format.js";
import { AnswerMarkdown } from "./workbench/AnswerMarkdown.js";
import { ExecutionInspector } from "./workbench/ExecutionInspector.js";
import {
  ConversationDirectory,
  draftKey,
  type LocalConversation,
} from "./workbench/ConversationDirectory.js";
import { IdentityManager } from "./workbench/IdentityManager.js";

const newConversationId = () =>
  `新对话-${Array.from(crypto.getRandomValues(new Uint8Array(8)), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("")}`;

export function Workbench({
  api,
  connected,
  connectorId,
}: {
  api: ApiClient;
  connected: boolean;
  connectorId: string | null;
}) {
  const [selected, setSelected] = useState("");
  const [activeDraft, setActiveDraft] = useState<LocalConversation | null>(null);
  const [emptyDraftId, setEmptyDraftId] = useState(newConversationId);
  const [drafts, setDrafts] = useState<LocalConversation[]>([]);
  const [text, setText] = useState("");
  const [user, setUser] = useState("Alice");
  const [nickname, setNickname] = useState("Alice");
  const [managingIdentities, setManagingIdentities] = useState(false);
  const [mention, setMention] = useState(true);
  const [quote, setQuote] = useState<MessageView | null>(null);
  const [inspectedRun, setInspectedRun] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [newGroup, setNewGroup] = useState("");
  const [deleteTarget, setDeleteTarget] = useState<ConversationView | LocalConversation | null>(
    null,
  );
  const [removed, setRemoved] = useState<string[]>([]);
  const composer = useRef<HTMLTextAreaElement | null>(null);
  const log = useRef<HTMLDivElement>(null);
  const directoryPanel = useRef<HTMLElement>(null);
  const inspectorTrigger = useRef<HTMLButtonElement | null>(null);
  const initialized = useRef<string | null>(null);
  const action = useAction();
  const deletion = useAction();
  const directory = useResource(
    useCallback(() => api.conversations(), [api]),
    1000,
    {
      scope: api,
      key: "workbench-directory",
    },
  );
  const conversations = directory.data?.filter((item) => !removed.includes(item.id)) ?? [];
  useEffect(() => {
    const data = directory.data;
    if (data)
      setRemoved((ids) => {
        const remaining = ids.filter((id) => data.some((item) => item.id === id));
        return remaining.length === ids.length ? ids : remaining;
      });
  }, [directory.data]);
  const archivedDraft = (draft: LocalConversation) =>
    conversations.find(
      (item) => item.connectorId === draft.connectorId && item.externalId === draft.externalId,
    );
  const current = activeDraft
    ? archivedDraft(activeDraft)
    : selected
      ? conversations.find((item) => item.id === selected)
      : conversations[0];
  const currentId = current?.id;
  const usage = useResource(
    useCallback(
      () => (currentId ? api.conversationUsage(currentId) : Promise.resolve(null)),
      [api, currentId],
    ),
    currentId ? 2000 : undefined,
  );
  const counts = usage.data;
  const metricStatus = usage.error ? "读取失败" : currentId && usage.loading ? "读取中" : null;
  const cachedInput = counts?.cachedInputTokens;
  const measuredInput = counts?.cacheReportedInputTokens;
  const cacheRate =
    cachedInput != null && measuredInput != null && measuredInput > 0
      ? formatPercent(cachedInput / measuredInput)
      : null;
  const missingCacheCalls = counts?.missingCacheCalls ?? 0;
  const canCreate = connected && Boolean(connectorId?.startsWith("mock-"));
  const emptyDraft =
    !activeDraft &&
    directory.data &&
    !directory.error &&
    !conversations.length &&
    canCreate &&
    connectorId
      ? { connectorId, externalId: emptyDraftId }
      : null;
  const targetGroup = current?.externalId ?? activeDraft?.externalId ?? emptyDraft?.externalId;
  const sourceId = current?.connectorId ?? activeDraft?.connectorId ?? emptyDraft?.connectorId;
  const writable =
    canCreate &&
    Boolean(targetGroup && sourceId === connectorId) &&
    (!current || current.platform === "mock");
  const resource = useResource(
    useCallback(async () => {
      if (!currentId) return { messages: [], runs: [] };
      const [page, runs] = await Promise.all([api.messages(currentId), api.runs()]);
      return {
        messages: page.items,
        runs: runs.items.filter((run) => run.conversationKey === currentId),
      };
    }, [api, currentId]),
    currentId ? 1000 : undefined,
    { scope: api, key: `workbench:messages:${currentId ?? ""}` },
  );
  const tools = useResource(
    useCallback(() => api.tools(), [api]),
    undefined,
    {
      scope: api,
      key: "tools",
    },
  );
  const data = resource.data;
  const selectionKey = currentId ?? (activeDraft ? draftKey(activeDraft) : undefined);
  useEffect(() => {
    if (currentId && !selected) {
      setSelected(currentId);
      setActiveDraft(null);
    }
  }, [currentId, selected]);
  function switchConversation(id: string, draft: LocalConversation | null) {
    setSelected(id);
    setActiveDraft(draft);
    setQuote(null);
    setText("");
    setInspectedRun(null);
    action.reset();
  }
  function inspect(runId: string, trigger: HTMLButtonElement) {
    inspectorTrigger.current = trigger;
    setInspectedRun(runId);
  }
  async function deleteConversation() {
    if (!deleteTarget) return;
    const target = deleteTarget;
    const id = "id" in target ? target.id : draftKey(target);
    const result = await deletion.execute(async () => {
      if ("id" in target) await api.deleteConversation(id);
    }, "会话已删除。");
    if (!result.ok) return;
    if ("id" in target) {
      setRemoved((ids) => [...ids, id]);
      directory.refresh();
    }
    setDrafts((items) => items.filter((item) => draftKey(item) !== draftKey(target)));
    if (selectionKey === id)
      switchConversation(conversations.find((item) => item.id !== id)?.id ?? "", null);
    setDeleteTarget(null);
    requestAnimationFrame(() => {
      const panel = directoryPanel.current;
      (panel?.querySelector<HTMLButtonElement>('[aria-pressed="true"]') ?? panel)?.focus();
    });
  }
  const pending = data?.runs.filter((run) => ["pending", "running"].includes(run.state)) ?? [];
  const runById = (id: string | undefined) =>
    id ? data?.runs.find((run) => run.id === id) : undefined;
  useEffect(() => {
    const element = log.current;
    if (!element || !data) return;
    const conversationId = selectionKey ?? "";
    if (initialized.current !== conversationId) {
      initialized.current = conversationId;
      element.scrollTop = element.scrollHeight;
      return;
    }
    if (element.scrollHeight - element.scrollTop - element.clientHeight < 240)
      element.scrollTop = element.scrollHeight;
  }, [data?.messages.length, selectionKey]);
  async function send(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!writable || !targetGroup || action.pending || !text.trim() || !user.trim()) return;
    if (emptyDraft) {
      setSelected("");
      setActiveDraft(emptyDraft);
      setDrafts((items) => [...items, emptyDraft]);
      setEmptyDraftId(newConversationId());
    }
    const result = await action.execute(
      () =>
        api.simulate({
          userId: user.trim(),
          nickname: nickname.trim() || user.trim(),
          conversationId: targetGroup,
          text: text.trim(),
          mentionBot: mention,
          ...(quote ? { quoteMessageId: quote.externalId } : {}),
        }),
      "消息已提交，等待连接器入站。",
    );
    if (result.ok) {
      setText("");
      setQuote(null);
      resource.refresh();
      directory.refresh();
      composer.current?.focus();
    }
  }
  return (
    <>
      <div className="workbench-top">
        <h1>调试工作台</h1>
      </div>
      <div className={`workbench ${inspectedRun ? "workbench--inspecting" : ""}`}>
        <ConversationDirectory
          panelRef={directoryPanel}
          conversations={conversations}
          drafts={drafts.filter((draft) => !archivedDraft(draft))}
          selected={selectionKey}
          canCreate={canCreate}
          busy={action.pending}
          feedback={deletion.success}
          loading={directory.loading}
          error={directory.error}
          onSelect={(id) => {
            if (id !== selectionKey) switchConversation(id, null);
          }}
          onDraft={(draft) => {
            if (draftKey(draft) !== selectionKey) switchConversation("", draft);
          }}
          onCreate={() => {
            setNewGroup("");
            setCreating(true);
          }}
          onDelete={(target) => {
            deletion.reset();
            setDeleteTarget(target);
          }}
          retry={directory.refresh}
        />
        <section className="surface conversation-panel" aria-label="连接器会话">
          <div className="workbench-header">
            <div className="workbench-conversation">
              <p className="caption">当前会话</p>
              <h2 className="word-wrap">
                {current?.name ?? (emptyDraft ? "新测试会话" : (targetGroup ?? "未选择会话"))}
              </h2>
            </div>
            {targetGroup && (
              <dl className="workbench-token-usage">
                <div
                  title={`累计已记录的模型输入与输出，含守卫和子 Agent。${counts?.totalTokens == null ? "" : `原值：${number(counts.totalTokens)} token。`}`}
                >
                  <dt>累计 token</dt>
                  <dd className="numeric">
                    {metricStatus ??
                      (counts?.totalTokens != null
                        ? `${counts.estimated ? "约 " : ""}${formatTokens(counts.totalTokens)}${counts.missingCalls ? "（部分）" : ""}`
                        : "未记录")}
                  </dd>
                </div>
                <div
                  title={`最近一次主 Agent 输入 token / 模型配置上限。${counts ? `原值：${counts.contextTokens == null ? "未记录" : number(counts.contextTokens)} / ${counts.contextWindow == null ? "未记录" : number(counts.contextWindow)}。` : ""}`}
                >
                  <dt>当前 / 最大上下文</dt>
                  <dd className="numeric">
                    {metricStatus ??
                      `${counts?.contextTokens == null ? "未记录" : `${counts.contextEstimated ? "约 " : ""}${formatTokens(counts.contextTokens)}`} / ${counts?.contextWindow == null ? "未记录" : formatTokens(counts.contextWindow)}`}
                  </dd>
                </div>
                <div
                  title={
                    cacheRate && cachedInput != null && measuredInput != null
                      ? `缓存读取 ${number(cachedInput)} / 输入 ${number(measuredInput)} token。${missingCacheCalls ? `另有 ${number(missingCacheCalls)} 次调用未记录缓存数据，不计入。` : ""}`
                      : missingCacheCalls
                        ? `${number(missingCacheCalls)} 次调用未记录缓存数据；这不代表未命中。`
                        : "只有记录了缓存读取和有效输入 token，才会计算命中率。"
                  }
                >
                  <dt>缓存命中率</dt>
                  <dd className="numeric">
                    {metricStatus ??
                      (cacheRate ? `${cacheRate}${missingCacheCalls ? "（部分）" : ""}` : "未记录")}
                  </dd>
                </div>
              </dl>
            )}
            <div className="workbench-source">
              <Badge
                tone={sourceId && sourceId === connectorId && connected ? "success" : "neutral"}
              >
                {sourceId
                  ? sourceId === connectorId && connected
                    ? "连接器已连接"
                    : "未连接此连接器"
                  : "未选择会话"}
              </Badge>
              <span className="caption word-wrap">{sourceId ?? "从会话列表选择"}</span>
            </div>
          </div>
          {resource.error && (
            <div className="workbench-feedback">
              <LoadError message={resource.error} retry={resource.refresh} />
            </div>
          )}
          <div
            className="workbench-log"
            ref={log}
            role="log"
            aria-label="连续会话消息"
            aria-live="polite"
            aria-relevant="additions"
            aria-busy={resource.loading}
          >
            {!data && resource.loading ? (
              <Skeleton rows={4} />
            ) : data?.messages.length ? (
              data.messages.map((message) => {
                const run = runById(message.runId);
                const toolCalls = run?.trace.filter((entry) => entry.stage === "tool.start") ?? [];
                return (
                  <article
                    key={message.id}
                    className={`workbench-message ${message.self ? "workbench-message--assistant" : ""} ${message.runId === inspectedRun && message.self ? "is-inspected" : ""}`}
                  >
                    <div className="workbench-bubble">
                      <div className="message-meta">
                        {message.self ? (
                          <Bot size={16} strokeWidth={1.75} aria-hidden="true" />
                        ) : (
                          <MessageSquare size={16} strokeWidth={1.75} aria-hidden="true" />
                        )}
                        <strong>{message.sender}</strong>
                        <time dateTime={message.sentAt}>{time(message.sentAt)}</time>
                        <Button
                          variant="ghost"
                          iconOnly
                          aria-label={`引用 ${message.sender} 的消息`}
                          disabled={!writable}
                          onClick={() => {
                            setQuote(message);
                            composer.current?.focus();
                          }}
                        >
                          <CornerUpLeft size={16} strokeWidth={1.75} aria-hidden="true" />
                        </Button>
                      </div>
                      {message.self ? (
                        <>
                          {toolCalls.length > 0 && (
                            <details className="message-tools">
                              <summary>
                                <Wrench size={12} strokeWidth={1.75} aria-hidden="true" />
                                工具调用 · {toolCalls.length}
                              </summary>
                              <ul>
                                {toolCalls.map((entry, index) => (
                                  <li key={`${message.id}-tool-${index}`}>
                                    <code>{entry.detail}</code>
                                  </li>
                                ))}
                              </ul>
                            </details>
                          )}
                          <AnswerMarkdown text={message.text} />
                          {message.runId && (
                            <button
                              type="button"
                              className="answer-inspect"
                              aria-label={`查看此回答的请求详情 ${message.externalId.slice(0, 8)}`}
                              onClick={(event) => inspect(message.runId!, event.currentTarget)}
                            >
                              <Activity size={12} strokeWidth={1.75} aria-hidden="true" />
                              请求详情
                              <ChevronRight size={12} strokeWidth={1.75} aria-hidden="true" />
                            </button>
                          )}
                        </>
                      ) : (
                        <p className="message-content">{message.text}</p>
                      )}
                      {!message.self && run?.state === "failed" && (
                        <Alert
                          tone="danger"
                          title="这次执行未完成"
                          action={
                            <Button
                              variant="ghost"
                              onClick={(event) => inspect(run.id, event.currentTarget)}
                            >
                              查看
                            </Button>
                          }
                        >
                          {run.error}
                        </Alert>
                      )}
                    </div>
                  </article>
                );
              })
            ) : (
              !resource.error && (
                <EmptyState
                  icon={MessageSquare}
                  title={selectionKey || emptyDraft ? "暂无消息" : "未选择会话"}
                  description={
                    emptyDraft
                      ? "直接输入并发送第一条消息，即可开始新的 Mock 会话。"
                      : selectionKey
                        ? "通过连接器发送一条消息开始。"
                        : "从列表选择会话，或新建测试会话。"
                  }
                  action={
                    <Button onClick={() => composer.current?.focus()} disabled={!writable}>
                      编写测试消息
                    </Button>
                  }
                />
              )
            )}
            {pending.map((run) => (
              <div className="workbench-pending" key={run.id}>
                <Badge tone="accent">执行中</Badge>
                <span className="caption">{run.id.slice(0, 8)}</span>
                <Button variant="ghost" onClick={(event) => inspect(run.id, event.currentTarget)}>
                  查看
                </Button>
              </div>
            ))}
          </div>
          <form className="workbench-composer" onSubmit={(event) => void send(event)}>
            {quote && (
              <Alert
                title={`引用 ${quote.sender}`}
                action={
                  <Button
                    variant="ghost"
                    iconOnly
                    aria-label="取消引用"
                    onClick={() => setQuote(null)}
                  >
                    <X size={16} strokeWidth={1.75} aria-hidden="true" />
                  </Button>
                }
              >
                {quote.text.slice(0, 120)}
              </Alert>
            )}
            <Textarea
              label="输入消息"
              value={text}
              onChange={(event) => {
                setText(event.target.value);
                action.reset();
              }}
              required
              maxLength={8000}
              rows={3}
              disabled={action.pending || !writable}
              placeholder={
                emptyDraft
                  ? "输入第一条消息，开始新会话"
                  : writable
                    ? "输入消息"
                    : "等待连接器入站消息"
              }
              ref={composer}
            />
            <div className="composer-options">
              <span className="row caption">
                <Bot size={16} strokeWidth={1.75} aria-hidden="true" />
                chat.main
              </span>
              <details className="composer-tools">
                <summary>
                  <Wrench size={16} strokeWidth={1.75} aria-hidden="true" />
                  {tools.data?.length ?? 0} 个工具
                </summary>
                <div className="composer-tool-list">
                  {tools.data?.map((tool) => (
                    <div key={tool.name}>
                      <code>{tool.name}</code>
                      <p>{tool.description}</p>
                    </div>
                  ))}
                  {tools.error && <LoadError message={tools.error} retry={tools.refresh} />}
                </div>
              </details>
              <Checkbox
                label="@ Agent"
                checked={mention}
                onChange={(event) => setMention(event.target.checked)}
              />
              <span className="caption numeric">{text.length} / 8,000</span>
              <Button
                type="submit"
                variant="primary"
                loading={action.pending}
                disabled={!writable || !text.trim() || !user.trim()}
              >
                <Send size={16} strokeWidth={1.75} aria-hidden="true" />
                {action.pending ? "发送中" : "发送消息"}
              </Button>
            </div>
            <details className="composer-identity">
              <summary>测试身份 · {nickname.trim() || user.trim() || "未填写"}</summary>
              <Input
                label="测试发言人 ID"
                value={user}
                onChange={(event) => setUser(event.target.value)}
                maxLength={100}
                required
                description="仅用于 mock 连接器入站，不改变平台身份映射。"
              />
              <Input
                label="显示昵称"
                value={nickname}
                onChange={(event) => setNickname(event.target.value)}
                maxLength={100}
              />
              <Button shape="rounded" onClick={() => setManagingIdentities(true)}>
                管理平台角色
              </Button>
            </details>
            <ActionFeedback error={action.error} success={null} />
            {action.success && (
              <p className="caption" role="status">
                {action.success}
              </p>
            )}
            {!writable && (
              <p className="caption">
                {selectionKey
                  ? "仅当前在线的 Mock 连接器支持网页测试输入。"
                  : "选择或新建测试会话后可输入消息。"}
              </p>
            )}
          </form>
        </section>
        {inspectedRun && (
          <ExecutionInspector
            key={inspectedRun}
            api={api}
            runId={inspectedRun}
            onClose={() => {
              const trigger = inspectorTrigger.current;
              setInspectedRun(null);
              requestAnimationFrame(() => trigger?.focus());
            }}
          />
        )}
      </div>
      {managingIdentities && (
        <IdentityManager
          api={api}
          mockUserId={user.trim()}
          onClose={() => setManagingIdentities(false)}
        />
      )}
      {creating && (
        <Dialog
          open
          onClose={() => setCreating(false)}
          title="新建测试会话"
          description="发送第一条消息后，会话由 mock 连接器入站并持久化。"
        >
          <form
            className="compact-stack"
            onSubmit={(event) => {
              event.preventDefault();
              if (!newGroup.trim() || !connectorId || !canCreate) return;
              const draft = { connectorId, externalId: newGroup.trim() };
              const existing = archivedDraft(draft);
              if (existing) switchConversation(existing.id, null);
              else {
                setDrafts((items) =>
                  items.some((item) => draftKey(item) === draftKey(draft))
                    ? items
                    : [...items, draft],
                );
                switchConversation("", draft);
              }
              setCreating(false);
              setNewGroup("");
              requestAnimationFrame(() => composer.current?.focus());
            }}
          >
            <Input
              label="测试会话标识"
              data-dialog-initial-focus
              value={newGroup}
              onChange={(event) => setNewGroup(event.target.value)}
              maxLength={100}
              required
              placeholder="例如：工具循环验证"
            />
            <div className="form-actions">
              <Button onClick={() => setCreating(false)}>取消</Button>
              <Button variant="primary" type="submit" disabled={!canCreate}>
                进入会话
              </Button>
            </div>
          </form>
        </Dialog>
      )}
      {deleteTarget && (
        <Dialog
          open
          busy={deletion.pending}
          onClose={() => setDeleteTarget(null)}
          title="删除测试会话？"
          description={
            "id" in deleteTarget
              ? `将永久删除「${deleteTarget.name}」在平台中的消息、执行记录和记忆，无法撤销。`
              : `将移除尚未发送消息的草稿「${deleteTarget.externalId}」。`
          }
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
                onClick={() => void deleteConversation()}
              >
                确认删除
              </Button>
            </div>
          </div>
        </Dialog>
      )}
    </>
  );
}
