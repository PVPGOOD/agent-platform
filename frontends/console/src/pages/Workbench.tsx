import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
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
  Pencil,
  Send,
  Wrench,
  X,
} from "lucide-react";
import type {
  ApiClient,
  ConnectorView,
  ConversationView,
  MessageView,
} from "@agent-platform/api-contracts";
import { ActionFeedback } from "../components/Layout.js";
import { Button } from "../components/ui/Button.js";
import { Checkbox, Input } from "../components/ui/Fields.js";
import { Dialog } from "../components/ui/Dialog.js";
import { Select } from "../components/ui/Select.js";
import { Alert, Badge, EmptyState, LoadError, Skeleton } from "../components/ui/Feedback.js";
import { useResource } from "../hooks/useResource.js";
import { useAction } from "../hooks/useAction.js";
import { useCompact } from "../hooks/useCompact.js";
import { formatPercent, formatTokens, number, time } from "../lib/format.js";
import { AnswerMarkdown } from "./workbench/AnswerMarkdown.js";
import { ExecutionInspector } from "./workbench/ExecutionInspector.js";
import { MessageRunStats } from "./workbench/MessageRunStats.js";
import { PendingRunBubble } from "./workbench/PendingRunBubble.js";
import {
  ConversationSystemEvents,
  MessageMemoryCapture,
} from "./workbench/WorkbenchAnnotations.js";
import {
  ConversationDirectory,
  draftKey,
  type ConversationTarget,
  type LocalConversation,
} from "./workbench/ConversationDirectory.js";

const newConversationId = () =>
  `新对话-${Array.from(crypto.getRandomValues(new Uint8Array(2)), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("")}`;

export function Workbench({ api, connectors }: { api: ApiClient; connectors: ConnectorView[] }) {
  const [selected, setSelected] = useState("");
  const [activeDraft, setActiveDraft] = useState<LocalConversation | null>(null);
  const [emptyDraftId, setEmptyDraftId] = useState(newConversationId);
  const [drafts, setDrafts] = useState<LocalConversation[]>([]);
  const [text, setText] = useState("");
  const [user, setUser] = useState("Alice");
  const [nickname, setNickname] = useState("Alice");
  const [mention, setMention] = useState(true);
  const [quote, setQuote] = useState<MessageView | null>(null);
  const [pinnedRun, setPinnedRun] = useState<string | null>(null);
  const [inspectorDismissed, setInspectorDismissed] = useState(false);
  const [inspectorWide, setInspectorWide] = useState(false);
  const compact = useCompact();
  const [creating, setCreating] = useState(false);
  const [newGroup, setNewGroup] = useState("");
  const [newConnectorId, setNewConnectorId] = useState("");
  const [renameTarget, setRenameTarget] = useState<ConversationTarget | null>(null);
  const [renameValue, setRenameValue] = useState("");
  const [deleteTarget, setDeleteTarget] = useState<ConversationTarget | null>(null);
  const [batchDeleteTarget, setBatchDeleteTarget] = useState<{
    items: ConversationTarget[];
    label: string;
  } | null>(null);
  const [removed, setRemoved] = useState<string[]>([]);
  const composer = useRef<HTMLTextAreaElement | null>(null);
  const log = useRef<HTMLDivElement>(null);
  const directoryPanel = useRef<HTMLElement>(null);
  const inspectorTrigger = useRef<HTMLButtonElement | null>(null);
  const initialized = useRef<string | null>(null);
  const action = useAction();
  const renaming = useAction();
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
  const metricStatus = usage.error
    ? "读取失败"
    : currentId && !counts && usage.loading
      ? "读取中"
      : null;
  const cachedInput = counts?.cachedInputTokens;
  const measuredInput = counts?.cacheReportedInputTokens;
  const cacheRate =
    cachedInput != null && measuredInput != null && measuredInput > 0
      ? formatPercent(cachedInput / measuredInput)
      : null;
  const contextRatio =
    counts?.contextTokens != null && counts.contextBudget != null && counts.contextBudget > 0
      ? formatPercent(counts.contextTokens / counts.contextBudget)
      : null;
  const mainTotalTokens =
    counts?.mainInputTokens != null || counts?.mainOutputTokens != null
      ? (counts.mainInputTokens ?? 0) + (counts.mainOutputTokens ?? 0)
      : null;
  const subagentTotalTokens =
    counts?.subagentInputTokens != null || counts?.subagentOutputTokens != null
      ? (counts.subagentInputTokens ?? 0) + (counts.subagentOutputTokens ?? 0)
      : null;
  const missingCacheCalls = counts?.missingCacheCalls ?? 0;
  const mockOptions = connectors.flatMap(({ connected, connectorId, name }) =>
    connected && connectorId?.startsWith("mock-") ? [{ value: connectorId, label: name }] : [],
  );
  const canCreate = mockOptions.length > 0;
  const onlyMockId = mockOptions.length === 1 ? mockOptions[0]?.value : undefined;
  const selectedMockOnline = mockOptions.some((option) => option.value === newConnectorId);
  const emptyDraft =
    !activeDraft && directory.data && !directory.error && !conversations.length && onlyMockId
      ? { connectorId: onlyMockId, externalId: emptyDraftId }
      : null;
  const targetGroup = current?.externalId ?? activeDraft?.externalId ?? emptyDraft?.externalId;
  const sourceId = current?.connectorId ?? activeDraft?.connectorId ?? emptyDraft?.connectorId;
  const sourceConnector = connectors.find((connector) => connector.connectorId === sourceId);
  const writable =
    Boolean(targetGroup && mockOptions.some((option) => option.value === sourceId)) &&
    (!current || current.platform === "mock");
  const [olderState, setOlderState] = useState<{
    conversationId: string;
    messages: MessageView[];
    nextCursor: string | null;
  } | null>(null);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const resource = useResource(
    useCallback(async () => {
      if (!currentId)
        return {
          messages: [],
          nextCursor: null as string | null,
          runs: [],
          systemEvents: [],
        };
      const [page, runs, systemEvents] = await Promise.all([
        api.messages(currentId),
        api.runs(),
        api.conversationSystemEvents(currentId).catch(() => []),
      ]);
      return {
        messages: page.items,
        nextCursor: page.nextCursor,
        runs: runs.items.filter((run) => run.conversationKey === currentId),
        systemEvents,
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
  const activeOlder = olderState?.conversationId === currentId ? olderState : null;
  const allMessages = (() => {
    const latest = data?.messages ?? [];
    if (!activeOlder?.messages.length) return latest;
    const seen = new Set<string>();
    const merged: MessageView[] = [];
    for (const msg of [...activeOlder.messages, ...latest]) {
      if (seen.has(msg.id)) continue;
      seen.add(msg.id);
      merged.push(msg);
    }
    return merged;
  })();
  const loadMoreCursor = activeOlder ? activeOlder.nextCursor : (data?.nextCursor ?? null);
  async function loadEarlierMessages() {
    if (!currentId || !loadMoreCursor || loadingOlder) return;
    setLoadingOlder(true);
    const element = log.current;
    const prevHeight = element?.scrollHeight ?? 0;
    const prevTop = element?.scrollTop ?? 0;
    try {
      const page = await api.messages(currentId, loadMoreCursor);
      setOlderState((prev) => ({
        conversationId: currentId,
        messages:
          prev?.conversationId === currentId ? [...page.items, ...prev.messages] : page.items,
        nextCursor: page.nextCursor,
      }));
      requestAnimationFrame(() => {
        if (element) element.scrollTop = prevTop + (element.scrollHeight - prevHeight);
      });
    } finally {
      setLoadingOlder(false);
    }
  }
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
    setPinnedRun(null);
    setInspectorDismissed(false);
    action.reset();
  }
  function inspect(runId: string, trigger: HTMLButtonElement) {
    inspectorTrigger.current = trigger;
    setPinnedRun(runId);
    setInspectorDismissed(false);
  }
  async function renameConversation(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!renameTarget || !renameValue.trim()) return;
    const nextName = renameValue.trim();
    const target = renameTarget;
    if ("id" in target) {
      const result = await renaming.execute(
        () => api.renameConversation(target.id, nextName),
        "会话名称已更新。",
      );
      if (!result.ok) return;
      directory.refresh();
    } else {
      const updated: LocalConversation = { connectorId: target.connectorId, externalId: nextName };
      setDrafts((items) =>
        items.map((item) => (draftKey(item) === draftKey(target) ? updated : item)),
      );
      if (activeDraft && draftKey(activeDraft) === draftKey(target)) setActiveDraft(updated);
    }
    setRenameTarget(null);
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
  async function deleteBatchConversations() {
    if (!batchDeleteTarget || !batchDeleteTarget.items.length) return;
    const targets = batchDeleteTarget.items;
    const persisted = targets.filter((item): item is ConversationView => "id" in item);
    const localDrafts = targets.filter((item): item is LocalConversation => !("id" in item));
    const localDraftKeys = new Set(localDrafts.map(draftKey));

    let deletedIds: string[] = [];
    let skippedCount = 0;

    const result = await deletion.execute(async () => {
      if (persisted.length > 0) {
        const res = await api.deleteConversations(persisted.map((item) => item.id));
        deletedIds = res.deletedIds;
        skippedCount = res.skippedIds.length;
      }
      const totalDeleted = deletedIds.length + localDrafts.length;
      if (skippedCount > 0) {
        return `已删除 ${totalDeleted} 个会话，另有 ${skippedCount} 个正在处理已跳过。`;
      }
      return `已删除 ${totalDeleted} 个会话。`;
    }, "批量删除完成。");

    if (!result.ok) return;
    const deletedSet = new Set(deletedIds);
    if (deletedIds.length > 0) {
      setRemoved((ids) => [...ids, ...deletedIds]);
      directory.refresh();
    }
    if (localDraftKeys.size > 0) {
      setDrafts((items) => items.filter((item) => !localDraftKeys.has(draftKey(item))));
    }
    if (selectionKey && (deletedSet.has(selectionKey) || localDraftKeys.has(selectionKey))) {
      const remaining = conversations.find((item) => !deletedSet.has(item.id));
      switchConversation(remaining?.id ?? "", null);
    }
    setBatchDeleteTarget(null);
    requestAnimationFrame(() => {
      const panel = directoryPanel.current;
      (panel?.querySelector<HTMLButtonElement>('[aria-pressed="true"]') ?? panel)?.focus();
    });
  }
  useEffect(() => {
    if (!deletion.success) return;
    const timer = window.setTimeout(() => deletion.reset(), 3000);
    return () => window.clearTimeout(timer);
  }, [deletion.success, deletion.reset]);
  const pending = data?.runs.filter((run) => ["pending", "running"].includes(run.state)) ?? [];
  // Default right-hand inspector to the latest active/completed run in this conversation on desktop.
  const latestRunId = (() => {
    const latestPending = pending.at(-1)?.id;
    if (latestPending) return latestPending;
    for (let i = allMessages.length - 1; i >= 0; i--) {
      const msg = allMessages[i]!;
      if (msg.self && msg.runId) return msg.runId;
    }
    return data?.runs[0]?.id ?? null;
  })();
  const inspectedRun = inspectorDismissed ? null : (pinnedRun ?? (!compact ? latestRunId : null));
  const autoFollowingLatest = Boolean(inspectedRun && !pinnedRun && inspectedRun === latestRunId);
  const deliveredCountFor = (runId: string) =>
    data?.messages.filter((message) => message.self && message.runId === runId).length ?? 0;
  const runById = (id: string | undefined) =>
    id ? data?.runs.find((run) => run.id === id) : undefined;
  const scrollIfNearBottom = useCallback(() => {
    const element = log.current;
    if (!element) return;
    if (element.scrollHeight - element.scrollTop - element.clientHeight < 240)
      element.scrollTop = element.scrollHeight;
  }, []);
  useEffect(() => {
    const element = log.current;
    if (!element || !data) return;
    const conversationId = selectionKey ?? "";
    if (initialized.current !== conversationId) {
      initialized.current = conversationId;
      element.scrollTop = element.scrollHeight;
      return;
    }
    scrollIfNearBottom();
  }, [data?.messages.length, pending.length, selectionKey, scrollIfNearBottom]);
  async function send(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!writable || !sourceId || !targetGroup || action.pending || !text.trim() || !user.trim())
      return;
    if (emptyDraft) {
      setSelected("");
      setActiveDraft(emptyDraft);
      setDrafts((items) => [...items, emptyDraft]);
      setEmptyDraftId(newConversationId());
    }
    const result = await action.execute(
      () =>
        api.simulate({
          connectorId: sourceId,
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
      setPinnedRun(null);
      setInspectorDismissed(false);
      resource.refresh();
      directory.refresh();
      composer.current?.focus();
    }
  }
  return (
    <>
      <h1 className="sr-only">调试工作台</h1>
      <div
        className={`workbench ${inspectedRun ? "workbench--inspecting" : ""} ${inspectedRun && inspectorWide ? "workbench--inspecting-wide" : ""}`}
      >
        <ConversationDirectory
          panelRef={directoryPanel}
          conversations={conversations}
          connectors={connectors}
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
            setNewGroup(newConversationId());
            setNewConnectorId(onlyMockId ?? "");
            setCreating(true);
          }}
          onRename={(target) => {
            renaming.reset();
            setRenameTarget(target);
            setRenameValue("id" in target ? target.name : target.externalId);
          }}
          onDelete={(target) => {
            deletion.reset();
            setDeleteTarget(target);
          }}
          onBatchDelete={(items, label) => {
            deletion.reset();
            setBatchDeleteTarget({ items, label });
          }}
          retry={directory.refresh}
        />
        <section className="surface conversation-panel" aria-label="连接器会话">
          <div className="workbench-header">
            <div className="workbench-conversation">
              <h2 className="word-wrap">
                {current?.name ?? (emptyDraft ? "新对话" : (targetGroup ?? "未选择会话"))}
              </h2>
              {(current || activeDraft) && (
                <Button
                  variant="ghost"
                  shape="rounded"
                  iconOnly
                  aria-label="重命名当前会话"
                  title="重命名会话"
                  onClick={() => {
                    const target = current ?? activeDraft;
                    if (!target) return;
                    renaming.reset();
                    setRenameTarget(target);
                    setRenameValue(current ? current.name : activeDraft!.externalId);
                  }}
                >
                  <Pencil size={14} strokeWidth={1.75} aria-hidden="true" />
                </Button>
              )}
              <Button
                variant="ghost"
                shape="rounded"
                onClick={() => (window.location.hash = "identities")}
              >
                身份与角色
              </Button>
            </div>
            {targetGroup && (
              <dl className="workbench-token-usage">
                <div
                  title={`最近一次主 Agent 输入 token / 工作上下文上限。${counts ? `原值：${counts.contextTokens == null ? "未记录" : number(counts.contextTokens)} / ${counts.contextBudget == null ? "未记录" : number(counts.contextBudget)}${counts.contextWindow != null ? `（模型原生窗口 ${formatTokens(counts.contextWindow)}）` : ""}${counts.uncompactedMessages != null ? `；活跃未压缩消息 ${number(counts.uncompactedMessages)} 条` : ""}${counts.pollutedResearchTurns ? `；待压缩联网研究 ${number(counts.pollutedResearchTurns)} 轮` : ""}。` : ""}`}
                >
                  <dt>上下文</dt>
                  <dd className="numeric">
                    {metricStatus ?? (
                      <>
                        {counts?.contextTokens == null
                          ? "未记录"
                          : `${counts.contextEstimated ? "约 " : ""}${formatTokens(counts.contextTokens)}`}{" "}
                        /{" "}
                        {counts?.contextBudget == null
                          ? "未记录"
                          : formatTokens(counts.contextBudget)}
                        {contextRatio && (
                          <span className="usage-sub-inline"> ({contextRatio})</span>
                        )}
                      </>
                    )}
                  </dd>
                  {!metricStatus &&
                    counts &&
                    (counts.uncompactedMessages != null || counts.pollutedResearchTurns) && (
                      <dd className="usage-sub numeric">
                        {counts.uncompactedMessages != null
                          ? `活跃 ${number(counts.uncompactedMessages)} 条`
                          : ""}
                        {counts.pollutedResearchTurns
                          ? `${counts.uncompactedMessages != null ? " · " : ""}待压调研 ${number(counts.pollutedResearchTurns)} 轮`
                          : ""}
                      </dd>
                    )}
                </div>
                <div
                  title={`模型实际消耗累计（含主 Agent、守卫与子 Agent）。${counts?.totalTokens == null ? "" : `总计 ${number(counts.totalTokens)} = 输入 ${number(counts.totalInputTokens ?? 0)} + 输出 ${number(counts.totalOutputTokens ?? 0)}${mainTotalTokens != null ? `；主 Agent ${number(mainTotalTokens)}` : ""}${subagentTotalTokens ? `；子 Agent ${number(subagentTotalTokens)}（${number(counts.subagentCallCount ?? 0)} 次）` : ""}${counts.latestOutputTokens != null ? `；最近输出 ${number(counts.latestOutputTokens)}` : ""}。`}`}
                >
                  <dt>模型实际用量</dt>
                  <dd className="numeric">
                    {metricStatus ??
                      (counts?.totalInputTokens != null && counts?.totalOutputTokens != null
                        ? `${counts.estimated ? "约 " : ""}入 ${formatTokens(counts.totalInputTokens)} · 出 ${formatTokens(counts.totalOutputTokens)}`
                        : "未记录")}
                  </dd>
                  {!metricStatus && counts && counts.llmCallCount ? (
                    <dd className="usage-sub numeric">
                      {subagentTotalTokens
                        ? `主 ${formatTokens(mainTotalTokens ?? 0)} · 子 ${formatTokens(subagentTotalTokens)}`
                        : `${number(counts.llmCallCount)} 次调用`}
                    </dd>
                  ) : null}
                </div>
                <div
                  title={
                    cacheRate && cachedInput != null && measuredInput != null
                      ? `缓存读取 ${number(cachedInput)} / 有效输入 ${number(measuredInput)} token。${missingCacheCalls ? `另有 ${number(missingCacheCalls)} 次调用未记录缓存数据，不计入。` : ""}`
                      : missingCacheCalls
                        ? `${number(missingCacheCalls)} 次调用未记录缓存数据；这不代表未命中。`
                        : "只有记录了缓存读取和有效输入 token，才会计算命中率。"
                  }
                >
                  <dt>缓存命中率</dt>
                  <dd className="numeric">{metricStatus ?? cacheRate ?? "未记录"}</dd>
                  {!metricStatus && cacheRate && cachedInput != null && measuredInput != null && (
                    <dd className="usage-sub numeric">
                      命中 {formatTokens(cachedInput)} / {formatTokens(measuredInput)}
                    </dd>
                  )}
                </div>
              </dl>
            )}
            {sourceId && (
              <Badge tone="neutral">
                {sourceConnector?.connected
                  ? `${sourceConnector.name}${writable ? "" : " · 只读"}`
                  : "连接器离线"}
              </Badge>
            )}
          </div>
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
                        <div
                          className={`message-meta ${sameRunAsPrev ? "message-meta--compact" : ""}`}
                        >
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
                              setQuote(message);
                              composer.current?.focus();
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
                              const sizeLabel =
                                att.size != null
                                  ? att.size < 1024
                                    ? `${att.size} B`
                                    : att.size < 1024 * 1024
                                      ? `${(att.size / 1024).toFixed(1)} KB`
                                      : `${(att.size / (1024 * 1024)).toFixed(1)} MB`
                                  : null;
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
                    <Button onClick={() => composer.current?.focus()} disabled={!writable}>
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
            <textarea
              aria-label="输入消息"
              className="ui-input ui-textarea"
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
              <Checkbox
                label="@ Agent"
                checked={mention}
                onChange={(event) => setMention(event.target.checked)}
              />
              <details className="composer-tools">
                <summary>
                  <Wrench size={14} strokeWidth={1.75} aria-hidden="true" />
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
              <details className="composer-identity">
                <summary>身份 · {nickname.trim() || user.trim() || "未填写"}</summary>
                <div className="composer-identity-panel">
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
                  <Button shape="rounded" onClick={() => (window.location.hash = "identities")}>
                    管理平台角色
                  </Button>
                </div>
              </details>
              {text.length > 0 && (
                <span className="caption numeric">{number(text.length)} / 8,000</span>
              )}
              <Button
                type="submit"
                variant="primary"
                loading={action.pending}
                disabled={!writable || !text.trim() || !user.trim()}
              >
                <Send size={15} strokeWidth={1.75} aria-hidden="true" />
                {action.pending ? "发送中" : "发送"}
              </Button>
            </div>
            <ActionFeedback error={action.error} success={null} />
            {!writable && (
              <p className="caption">
                {selectionKey ? "当前会话为只读模式。" : "选择或新建会话后可输入消息。"}
              </p>
            )}
          </form>
        </section>
        {inspectedRun && (
          <ExecutionInspector
            key={inspectedRun}
            api={api}
            runId={inspectedRun}
            autoFollowing={autoFollowingLatest}
            wide={inspectorWide}
            onToggleWide={() => setInspectorWide((prev) => !prev)}
            onClose={() => {
              const trigger = inspectorTrigger.current;
              setPinnedRun(null);
              setInspectorDismissed(true);
              requestAnimationFrame(() => trigger?.focus());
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
              if (!newGroup.trim() || !selectedMockOnline) return;
              const draft = { connectorId: newConnectorId, externalId: newGroup.trim() };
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
            <Select
              label="Mock 连接器"
              options={mockOptions}
              value={selectedMockOnline ? newConnectorId : ""}
              onValueChange={setNewConnectorId}
              disabled={!canCreate}
              placeholder={canCreate ? "请选择在线连接器" : "没有在线的 Mock 连接器"}
              {...(newConnectorId && !selectedMockOnline ? { error: "所选连接器已离线" } : {})}
            />
            <div className="form-actions">
              <Button onClick={() => setCreating(false)}>取消</Button>
              <Button
                variant="primary"
                type="submit"
                disabled={!selectedMockOnline || !newGroup.trim()}
              >
                进入会话
              </Button>
            </div>
          </form>
        </Dialog>
      )}
      {renameTarget && (
        <Dialog
          open
          busy={renaming.pending}
          onClose={() => setRenameTarget(null)}
          title="重命名会话"
          description="修改当前会话在控制台中的显示名称。"
        >
          <form className="compact-stack" onSubmit={(event) => void renameConversation(event)}>
            <Input
              label="会话名称"
              data-dialog-initial-focus
              value={renameValue}
              onChange={(event) => setRenameValue(event.target.value)}
              maxLength={100}
              required
            />
            <ActionFeedback error={renaming.error} success={null} />
            <div className="form-actions">
              <Button onClick={() => setRenameTarget(null)} disabled={renaming.pending}>
                取消
              </Button>
              <Button
                variant="primary"
                type="submit"
                loading={renaming.pending}
                disabled={!renameValue.trim()}
              >
                保存名称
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
          title={
            "id" in deleteTarget && deleteTarget.platform !== "mock"
              ? "删除外部会话本地数据？"
              : "删除会话？"
          }
          description={
            "id" in deleteTarget
              ? deleteTarget.platform !== "mock"
                ? `将永久删除「${deleteTarget.name}」在本平台的本地归档消息、执行记录、研究落盘索引和记忆，无法撤销；外部连接器上游历史不受影响。`
                : `将永久删除「${deleteTarget.name}」在本平台的消息、执行记录、研究落盘索引和记忆，无法撤销。`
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
      {batchDeleteTarget && (
        <Dialog
          open
          busy={deletion.pending}
          onClose={() => setBatchDeleteTarget(null)}
          title={`删除${batchDeleteTarget.label}？`}
          description="将永久删除所选会话在本平台的本地归档消息、执行记录、研究落盘索引和记忆（外部连接器上游历史不受影响；正在处理中的会话会自动跳过）。"
        >
          <div className="compact-stack">
            <ActionFeedback error={deletion.error} success={null} />
            <div className="form-actions">
              <Button
                data-dialog-initial-focus
                disabled={deletion.pending}
                onClick={() => setBatchDeleteTarget(null)}
              >
                取消
              </Button>
              <Button
                variant="danger"
                loading={deletion.pending}
                onClick={() => void deleteBatchConversations()}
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
