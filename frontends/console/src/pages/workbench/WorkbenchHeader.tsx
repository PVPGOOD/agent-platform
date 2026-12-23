import { useCallback, useState } from "react";
import { Pause, Pencil, Play } from "lucide-react";
import type { ApiClient } from "@agent-platform/api-contracts";

import { Button } from "../../components/ui/Button.js";

import { Badge } from "../../components/ui/Feedback.js";
import { useResource } from "../../hooks/useResource.js";

import { formatPercent, formatTokens, number } from "../../lib/format.js";

import type { Conversations } from "./useConversations.js";
export function WorkbenchHeader({
  api,
  conversation,
}: {
  api: ApiClient;
  conversation: Conversations;
}) {
  const {
    currentId,
    current,
    activeDraft,
    emptyDraft,
    targetGroup,
    sourceId,
    sourceConnector,
    writable,
    onRename,
  } = conversation;
  const usage = useResource(
    useCallback(
      () => (currentId ? api.conversationUsage(currentId) : Promise.resolve(null)),
      [api, currentId],
    ),
    currentId ? 2000 : undefined,
  );
  const ingest = useResource(
    useCallback(
      () => (currentId ? api.conversationIngestState(currentId) : Promise.resolve(null)),
      [api, currentId],
    ),
    currentId ? 3000 : undefined,
  );
  const [togglingIngest, setTogglingIngest] = useState(false);
  const isPaused = Boolean(ingest.data?.conversationPaused || ingest.data?.connectorPaused);
  const toggleIngest = async () => {
    if (!currentId || togglingIngest) return;
    setTogglingIngest(true);
    try {
      await api.updateConversationIngestState(currentId, {
        conversationPaused: !ingest.data?.conversationPaused,
      });
      ingest.refresh();
    } finally {
      setTogglingIngest(false);
    }
  };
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
  return (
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
              onRename(target);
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
        {currentId && (
          <Button
            variant={isPaused ? "danger" : "ghost"}
            shape="rounded"
            loading={togglingIngest}
            title={
              isPaused
                ? "当前已暂停接收此连接器消息（仍会归档但不触发回复），点击恢复"
                : "暂停接收此连接器进来的消息（仍会归档但不触发回复）"
            }
            onClick={() => void toggleIngest()}
          >
            {isPaused ? (
              <Play size={14} strokeWidth={1.75} aria-hidden="true" />
            ) : (
              <Pause size={14} strokeWidth={1.75} aria-hidden="true" />
            )}
            {isPaused ? "恢复接收" : "暂停接收"}
          </Button>
        )}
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
                  / {counts?.contextBudget == null ? "未记录" : formatTokens(counts.contextBudget)}
                  {contextRatio && <span className="usage-sub-inline"> ({contextRatio})</span>}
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
  );
}
