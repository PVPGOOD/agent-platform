import {
  Activity,
  Bot,
  ChevronRight,
  CornerUpLeft,
  Download,
  FileText,
  Film,
  MessageSquare,
  Music,
} from "lucide-react";
import type { ApiClient, MessageView } from "@agent-platform/api-contracts";

import { Button } from "../../components/ui/Button.js";

import { Alert, EmptyState, LoadError, Skeleton } from "../../components/ui/Feedback.js";

import { time, formatFileSize } from "../../lib/format.js";
import { AnswerMarkdown } from "./AnswerMarkdown.js";

import { MessageRunStats } from "./MessageRunStats.js";
import { PendingRunBubble } from "./PendingRunBubble.js";
import { ConversationSystemEvents, MessageMemoryCapture } from "./WorkbenchAnnotations.js";

import type { useMessageFeed } from "./useMessageFeed.js";
import type { Conversations } from "./useConversations.js";
export function MessageLog({
  api,
  feed,
  inspectedRun,
  inspect,
  selectionKey,
  emptyDraft,
  writable,
  onQuote,
  focusComposer,
}: {
  api: ApiClient;
  feed: ReturnType<typeof useMessageFeed>;
  inspectedRun: string | null;
  inspect: (id: string, trigger: HTMLButtonElement) => void;
  onQuote: (m: MessageView) => void;
  focusComposer: () => void;
} & Pick<Conversations, "selectionKey" | "emptyDraft" | "writable">) {
  const {
    log,
    resource,
    data,
    allMessages,
    pending,
    loadMoreCursor,
    loadingOlder,
    loadEarlierMessages,
    runById,
    deliveredCountFor,
    scrollIfNearBottom,
  } = feed;
  return (
    <>
      {" "}
      {resource.error && (
        <div className="workbench-feedback">
          <LoadError message={resource.error} retry={resource.refresh} />
        </div>
      )}
      {data?.systemEvents && data.systemEvents.length > 0 && (
        <ConversationSystemEvents events={data.systemEvents} />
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
        ) : allMessages.length ? (
          <>
            {loadMoreCursor && (
              <div className="workbench-load-more">
                <Button
                  variant="ghost"
                  disabled={loadingOlder}
                  onClick={() => void loadEarlierMessages()}
                >
                  {loadingOlder ? "加载中…" : "加载更早消息"}
                </Button>
              </div>
            )}
            {allMessages.map((message, index) => {
              const prev = allMessages[index - 1];
              const next = allMessages[index + 1];
              const sameRunAsPrev = Boolean(
                message.self && message.runId && prev?.self && prev.runId === message.runId,
              );
              const sameRunAsNext = Boolean(
                message.self && message.runId && next?.self && next.runId === message.runId,
              );
              const runIsPending = Boolean(
                message.runId && pending.some((item) => item.id === message.runId),
              );
              const run = runById(message.runId);
              const showInspect =
                message.self && Boolean(message.runId) && !sameRunAsNext && !runIsPending;
              return (
                <article
                  key={message.id}
                  className={`workbench-message ${message.self ? "workbench-message--assistant" : ""} ${sameRunAsPrev ? "workbench-message--continuation" : ""} ${message.runId === inspectedRun && message.self ? "is-inspected" : ""}`}
                >
                  <div className="workbench-bubble">
                    <div className={`message-meta ${sameRunAsPrev ? "message-meta--compact" : ""}`}>
                      {!sameRunAsPrev &&
                        (message.self ? (
                          <Bot size={16} strokeWidth={1.75} aria-hidden="true" />
                        ) : (
                          <MessageSquare size={16} strokeWidth={1.75} aria-hidden="true" />
                        ))}
                      {!sameRunAsPrev && <strong>{message.sender}</strong>}
                      <time dateTime={message.sentAt}>{time(message.sentAt)}</time>
                      <Button
                        variant="ghost"
                        iconOnly
                        aria-label={`引用 ${message.sender} 的消息`}
                        disabled={!writable}
                        onClick={() => {
                          onQuote(message);
                          focusComposer();
                        }}
                      >
                        <CornerUpLeft size={16} strokeWidth={1.75} aria-hidden="true" />
                      </Button>
                    </div>
                    {message.self ? (
                      <>
                        <AnswerMarkdown text={message.text} />
                        {showInspect && (
                          <div className="answer-footer">
                            <button
                              type="button"
                              className={`answer-inspect${message.runId === inspectedRun ? " is-active" : ""}`}
                              aria-pressed={message.runId === inspectedRun}
                              aria-label={`查看此回答的执行链路 ${message.externalId.slice(0, 8)}`}
                              onClick={(event) => inspect(message.runId!, event.currentTarget)}
                            >
                              <Activity size={12} strokeWidth={1.75} aria-hidden="true" />
                              {message.runId === inspectedRun ? "右侧已选中" : "查看链路"}
                              <ChevronRight size={12} strokeWidth={1.75} aria-hidden="true" />
                            </button>
                            <MessageRunStats api={api} runId={message.runId!} />
                          </div>
                        )}
                      </>
                    ) : (
                      <>
                        <p className="message-content">{message.text}</p>
                        <MessageMemoryCapture
                          capture={message.memoryCapture}
                          awaitingReply={runIsPending}
                        />
                      </>
                    )}
                    {message.attachments && message.attachments.length > 0 && (
                      <div className="message-attachments">
                        {message.attachments.map((att, idx) => {
                          const label = att.fileName ?? att.summary ?? att.kind;
                          const sizeLabel = att.size != null ? formatFileSize(att.size) : null;
                          if (att.kind === "image" && att.downloadUrl) {
                            return (
                              <a
                                key={`${message.id}-att-${idx}`}
                                className="message-attachment-image"
                                href={att.downloadUrl}
                                target="_blank"
                                rel="noreferrer"
                                title={`查看原图：${label}`}
                              >
                                <img src={att.downloadUrl} alt={label} loading="lazy" />
                              </a>
                            );
                          }
                          if (att.kind === "audio" && att.downloadUrl) {
                            return (
                              <div
                                key={`${message.id}-att-${idx}`}
                                className="message-attachment-card"
                              >
                                <div className="row wrap spread">
                                  <span className="row">
                                    <Music size={14} strokeWidth={1.75} aria-hidden="true" />
                                    <span>{label}</span>
                                    {sizeLabel && <span className="caption">{sizeLabel}</span>}
                                  </span>
                                  <a
                                    className="message-attachment-download"
                                    href={att.downloadUrl}
                                    download={att.fileName ?? true}
                                  >
                                    <Download size={13} strokeWidth={1.75} aria-hidden="true" />
                                    下载
                                  </a>
                                </div>
                                <audio controls preload="none" src={att.downloadUrl} />
                                {att.transcript && (
                                  <span className="caption">转写：{att.transcript}</span>
                                )}
                              </div>
                            );
                          }
                          const Icon = att.kind === "video" ? Film : FileText;
                          return (
                            <div
                              key={`${message.id}-att-${idx}`}
                              className="message-attachment-card"
                            >
                              <div className="row wrap spread">
                                <span className="row">
                                  <Icon size={14} strokeWidth={1.75} aria-hidden="true" />
                                  <span className="word-wrap">{label}</span>
                                  {sizeLabel && <span className="caption">{sizeLabel}</span>}
                                </span>
                                {att.downloadUrl && (
                                  <a
                                    className="message-attachment-download"
                                    href={att.downloadUrl}
                                    download={att.fileName ?? true}
                                    target="_blank"
                                    rel="noreferrer"
                                  >
                                    <Download size={13} strokeWidth={1.75} aria-hidden="true" />
                                    下载
                                  </a>
                                )}
                              </div>
                            </div>
                          );
                        })}
                      </div>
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
            })}
          </>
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
                <Button onClick={() => focusComposer()} disabled={!writable}>
                  编写测试消息
                </Button>
              }
            />
          )
        )}
        {pending.map((run) => (
          <PendingRunBubble
            key={run.id}
            api={api}
            run={run}
            deliveredCount={deliveredCountFor(run.id)}
            inspected={run.id === inspectedRun}
            onInspect={inspect}
            onProgress={scrollIfNearBottom}
            onSegmentDelivered={resource.refresh}
          />
        ))}
      </div>
    </>
  );
}
