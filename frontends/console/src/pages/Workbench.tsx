import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import {
  Activity,
  Bot,
  ChevronRight,
  CornerUpLeft,
  MessageSquare,
  Plus,
  Send,
  Wrench,
  X,
} from "lucide-react";
import type { ApiClient, MessageView } from "@agent-platform/api-contracts";
import { ActionFeedback } from "../components/Layout.js";
import { Button } from "../components/ui/Button.js";
import { Checkbox, Input, Textarea } from "../components/ui/Fields.js";
import { Select } from "../components/ui/Select.js";
import { Dialog } from "../components/ui/Dialog.js";
import { Alert, Badge, EmptyState, LoadError, Skeleton } from "../components/ui/Feedback.js";
import { useResource } from "../hooks/useResource.js";
import { useAction } from "../hooks/useAction.js";
import { time } from "../lib/format.js";
import { ExecutionInspector } from "./workbench/ExecutionInspector.js";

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
  const [draftGroup, setDraftGroup] = useState<string | null>(null);
  const [text, setText] = useState("");
  const [user, setUser] = useState("Alice");
  const [mention, setMention] = useState(true);
  const [quote, setQuote] = useState<MessageView | null>(null);
  const [inspectedRun, setInspectedRun] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [newGroup, setNewGroup] = useState("");
  const composer = useRef<HTMLTextAreaElement | null>(null);
  const log = useRef<HTMLDivElement>(null);
  const initialized = useRef<string | null>(null);
  const action = useAction();
  const resource = useResource(
    useCallback(async () => {
      const [conversations, runs] = await Promise.all([api.conversations(), api.runs()]);
      const conversation = draftGroup
        ? conversations.find(
            (item) => item.externalId === draftGroup && item.connectorId === connectorId,
          )
        : (conversations.find((item) => item.id === selected) ?? conversations[0]);
      const page = conversation ? await api.messages(conversation.id) : null;
      return {
        conversations,
        conversation: conversation ?? null,
        messages: page?.items ?? [],
        runs: runs.items.filter((run) => run.conversationKey === conversation?.id),
      };
    }, [api, selected, draftGroup, connectorId]),
    1000,
    { scope: api, key: `workbench:${JSON.stringify([selected, draftGroup, connectorId])}` },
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
  const current = data?.conversation;
  const targetGroup = draftGroup ?? current?.externalId ?? "开发群";
  const writable =
    connected &&
    Boolean(connectorId?.startsWith("mock-")) &&
    (!current || current.connectorId === connectorId);
  const pending = data?.runs.filter((run) => ["pending", "running"].includes(run.state)) ?? [];
  const runById = (id: string | undefined) =>
    id ? data?.runs.find((run) => run.id === id) : undefined;
  useEffect(() => {
    const element = log.current;
    if (!element || !data) return;
    const conversationId = current?.id ?? "draft";
    if (initialized.current !== conversationId) {
      initialized.current = conversationId;
      element.scrollTop = element.scrollHeight;
      return;
    }
    if (element.scrollHeight - element.scrollTop - element.clientHeight < 240)
      element.scrollTop = element.scrollHeight;
  }, [data?.messages.length, current?.id]);
  async function send(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const result = await action.execute(
      () =>
        api.simulate({
          userId: user.trim(),
          nickname: user.trim(),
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
      composer.current?.focus();
    }
  }
  return (
    <>
      <div className="workbench-top">
        <h1>调试工作台</h1>
        <Button onClick={() => setCreating(true)} disabled={!connectorId?.startsWith("mock-")}>
          <Plus size={16} strokeWidth={1.75} aria-hidden="true" />
          新建测试会话
        </Button>
      </div>
      <div className={`workbench ${inspectedRun ? "workbench--inspecting" : ""}`}>
        <section className="surface conversation-panel" aria-label="连接器会话">
          <div className="workbench-header">
            <div className="workbench-conversation">
              <Select
                label="连接器会话"
                placeholder={targetGroup}
                value={current?.id ?? ""}
                onValueChange={(value) => {
                  setSelected(value);
                  setDraftGroup(null);
                  setQuote(null);
                  setInspectedRun(null);
                  action.reset();
                }}
                options={(data?.conversations ?? []).map((conversation) => ({
                  value: conversation.id,
                  label: `${conversation.name} · ${conversation.platform}`,
                }))}
              />
            </div>
            <div className="workbench-source">
              <Badge tone={connected ? "success" : "warning"}>
                {connected ? "连接器已连接" : "连接器离线"}
              </Badge>
              <span className="caption word-wrap">
                {current?.connectorId ?? connectorId ?? "等待连接器"}
              </span>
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
                          <button
                            type="button"
                            className="answer-inspect"
                            data-run-id={message.runId ?? ""}
                            aria-label={`查看此回答的请求详情 ${message.externalId.slice(0, 8)}`}
                            onClick={() => {
                              if (message.runId) setInspectedRun(message.runId);
                            }}
                            disabled={!message.runId}
                          >
                            <span className="message-content">{message.text}</span>
                            {message.runId && (
                              <span className="answer-inspect-hint">
                                <Activity size={12} strokeWidth={1.75} aria-hidden="true" />
                                请求详情
                                <ChevronRight size={12} strokeWidth={1.75} aria-hidden="true" />
                              </span>
                            )}
                          </button>
                        </>
                      ) : (
                        <p className="message-content">{message.text}</p>
                      )}
                      {!message.self && run?.state === "failed" && (
                        <Alert
                          tone="danger"
                          title="这次执行未完成"
                          action={
                            <Button variant="ghost" onClick={() => setInspectedRun(message.runId!)}>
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
                  title="暂无消息"
                  description="通过连接器发送一条消息开始。"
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
                <Button variant="ghost" onClick={() => setInspectedRun(run.id)}>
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
              placeholder={writable ? "输入消息" : "等待连接器入站消息"}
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
              <summary>测试身份 · {user}</summary>
              <Input
                label="测试发言人 ID"
                value={user}
                onChange={(event) => setUser(event.target.value)}
                maxLength={100}
                required
                description="仅用于 mock 连接器入站，不改变平台身份映射。"
              />
            </details>
            <ActionFeedback error={action.error} success={null} />
            {action.success && (
              <p className="caption" role="status">
                {action.success}
              </p>
            )}
            {!writable && <p className="caption">当前连接器不支持网页测试输入。</p>}
          </form>
        </section>
        {inspectedRun && (
          <ExecutionInspector
            api={api}
            runId={inspectedRun}
            onClose={() => {
              const runId = inspectedRun;
              setInspectedRun(null);
              requestAnimationFrame(() =>
                document
                  .querySelector<HTMLButtonElement>(`.answer-inspect[data-run-id="${runId}"]`)
                  ?.focus(),
              );
            }}
          />
        )}
      </div>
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
              if (!newGroup.trim()) return;
              setDraftGroup(newGroup.trim());
              setSelected("");
              setInspectedRun(null);
              setQuote(null);
              setCreating(false);
              setNewGroup("");
            }}
          >
            <Input
              label="测试会话标识"
              value={newGroup}
              onChange={(event) => setNewGroup(event.target.value)}
              maxLength={100}
              required
              placeholder="例如：工具循环验证"
            />
            <div className="form-actions">
              <Button onClick={() => setCreating(false)}>取消</Button>
              <Button variant="primary" type="submit">
                进入会话
              </Button>
            </div>
          </form>
        </Dialog>
      )}
    </>
  );
}
