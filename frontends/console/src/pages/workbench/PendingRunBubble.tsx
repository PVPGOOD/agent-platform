import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Activity, Bot, ChevronRight, LoaderCircle } from "lucide-react";
import type { ApiClient, ExecutionNodeView, RunView } from "@agent-platform/api-contracts";
import { useResource } from "../../hooks/useResource.js";
import { Badge } from "../../components/ui/Feedback.js";
import { formatDuration, formatTokens, number } from "../../lib/format.js";
import { AnswerMarkdown } from "./AnswerMarkdown.js";
import { agentDisplayName, buildRunHierarchy, type SubagentGroup } from "./execution-tree.js";
import { summarizeToolRequest } from "./ToolCallTraceItem.js";
import { STATE_BADGE, cacheRate } from "./trace-helpers.js";

interface LiveLlmOutput {
  text: string;
  segments?: string[];
  segmentCurrent?: string;
  segmentPending?: boolean;
  segmentFallback?: string;
  segmentSplit?: boolean;
}

function readLlmOutput(node: ExecutionNodeView | undefined): LiveLlmOutput {
  if (!node?.output || typeof node.output !== "object") return { text: "" };
  const record = node.output as Record<string, unknown>;
  return {
    text: typeof record.text === "string" ? record.text : "",
    ...(Array.isArray(record.segments)
      ? { segments: record.segments.filter((item): item is string => typeof item === "string") }
      : {}),
    ...(typeof record.segmentCurrent === "string" ? { segmentCurrent: record.segmentCurrent } : {}),
    ...(typeof record.segmentPending === "boolean"
      ? { segmentPending: record.segmentPending }
      : {}),
    ...(typeof record.segmentFallback === "string"
      ? { segmentFallback: record.segmentFallback }
      : {}),
    ...(typeof record.segmentSplit === "boolean" ? { segmentSplit: record.segmentSplit } : {}),
  };
}

function describeSubagentAction(sub: SubagentGroup): string {
  const runningTool = sub.steps.findLast(
    (step) => step.kind === "tool" && step.state === "running",
  );
  if (runningTool) {
    const target = summarizeToolRequest(runningTool.request);
    return target ? `调用 ${runningTool.name}（${target}）…` : `调用 ${runningTool.name}…`;
  }
  const runningLlm = sub.steps.findLast((step) => step.kind === "llm" && step.state === "running");
  if (runningLlm) {
    return readLlmOutput(runningLlm).text ? "正在汇总…" : "正在思考…";
  }
  if (sub.state === "failed") return "执行失败";
  if (sub.state === "done") return "已完成";
  return `${number(sub.llmCalls)} LLM · ${number(sub.tools.length)} 工具`;
}

function describeStatus(
  run: RunView,
  nodes: ExecutionNodeView[],
  mainAgentId: string,
  subagents: readonly SubagentGroup[],
): string {
  const runningSubagents = subagents.filter((sub) => sub.state === "running");
  if (runningSubagents.length > 1) {
    return `并行运行 ${runningSubagents.length} 个子 Agent…`;
  }
  const running = nodes.filter((node) => node.state === "running");
  const runningTools = running.filter((node) => node.kind === "tool");
  if (runningTools.length > 1)
    return `并发调用 ${runningTools.length} 个工具（${runningTools.at(-1)!.name}）…`;
  if (runningTools.length === 1) {
    const tool = runningTools[0]!;
    const target = summarizeToolRequest(tool.request);
    if (tool.name === "skills_read") {
      return target ? `正在阅读 Skill（${target}）…` : "正在阅读 Skill…";
    }
    return target ? `正在调用 ${tool.name}（${target}）…` : `正在调用 ${tool.name}…`;
  }
  if (running.some((node) => node.agentId === "system.guard")) return "正在审核工具调用…";
  const runningSubagent = running.findLast(
    (node) =>
      node.kind === "agent" && node.agentId !== mainAgentId && node.agentId !== "system.guard",
  );
  if (runningSubagent) {
    const label = agentDisplayName(runningSubagent.agentId);
    const subLlm = running.findLast(
      (node) => node.kind === "llm" && node.agentId === runningSubagent.agentId,
    );
    if (subLlm) {
      const subOut = readLlmOutput(subLlm);
      return subOut.text ? `${label} 正在汇总…` : `${label} 正在思考…`;
    }
    return `${label}执行中…`;
  }
  const runningDispatch = running.findLast((node) => node.kind === "dispatch");
  if (runningDispatch) return "正在派发子 Agent…";
  const runningLlm = running.findLast(
    (node) => node.kind === "llm" && node.agentId === mainAgentId,
  );
  if (runningLlm) {
    const output = readLlmOutput(runningLlm);
    if (output.segments) {
      const doneCount = output.segments.length;
      if (output.segmentSplit && doneCount > 0)
        return `已发 ${doneCount} 段 · 第 ${doneCount + 1} 段生成中…`;
      if (output.segmentCurrent)
        return doneCount > 0 ? `第 ${doneCount + 1} 段生成中…` : "第 1 段生成中…";
      if (output.segmentPending && doneCount === 0) return "第 1 段生成中…";
    }
    return output.text ? "正在回答…" : "正在思考…";
  }
  if (run.state === "pending") return "排队中…";
  return "正在处理…";
}

export function PendingRunBubble({
  api,
  run,
  deliveredCount,
  inspected,
  onInspect,
  onProgress,
  onSegmentDelivered,
}: {
  api: ApiClient;
  run: RunView;
  deliveredCount: number;
  inspected: boolean;
  onInspect(runId: string, trigger: HTMLButtonElement): void;
  onProgress(): void;
  onSegmentDelivered(): void;
}) {
  const execution = useResource(
    useCallback(() => api.execution(run.id), [api, run.id]),
    750,
  );
  const [nowMs, setNowMs] = useState(() => Date.now());
  const prevSegmentCount = useRef(0);
  useEffect(() => {
    const timer = window.setInterval(() => setNowMs(Date.now()), 500);
    return () => window.clearInterval(timer);
  }, []);

  const nodes = execution.data?.nodes ?? [];
  const hierarchy = useMemo(() => buildRunHierarchy(nodes), [nodes]);
  const mainAgentId = hierarchy.mainAgentId;
  const mainLlmNodes = nodes.filter((node) => node.kind === "llm" && node.agentId === mainAgentId);
  const latestMainLlm =
    mainLlmNodes.findLast((node) => node.state === "running") ?? mainLlmNodes.at(-1);
  const llmOutput = readLlmOutput(latestMainLlm);
  const { text: liveText } = llmOutput;
  const segmentedMode = llmOutput.segments !== undefined;
  const completedCount = llmOutput.segments?.length ?? 0;

  useEffect(() => {
    if (segmentedMode && llmOutput.segmentSplit && completedCount > prevSegmentCount.current) {
      prevSegmentCount.current = completedCount;
      onSegmentDelivered();
    }
  }, [segmentedMode, llmOutput.segmentSplit, completedCount, onSegmentDelivered]);

  const inFlightSegments =
    segmentedMode && llmOutput.segmentSplit
      ? (llmOutput.segments?.slice(deliveredCount) ?? [])
      : (llmOutput.segments ?? []);
  const displayParts = segmentedMode
    ? llmOutput.segmentFallback
      ? [llmOutput.segmentFallback]
      : [...inFlightSegments, ...(llmOutput.segmentCurrent ? [llmOutput.segmentCurrent] : [])]
    : liveText
      ? [liveText]
      : [];
  const displayText = displayParts.join("\n\n");

  const statusLabel = describeStatus(run, nodes, mainAgentId, hierarchy.subagents);
  const elapsed = Math.max(0, nowMs - new Date(run.createdAt).getTime());
  const visibleSubagents = hierarchy.subagents;

  useEffect(() => {
    if (displayText || nodes.length) onProgress();
  }, [displayText.length, nodes.length, onProgress]);
  return (
    <article
      className={`workbench-message workbench-message--assistant workbench-message--streaming ${inspected ? "is-inspected" : ""}`}
    >
      <div className="workbench-bubble">
        <div className="message-meta">
          <Bot size={16} strokeWidth={1.75} aria-hidden="true" />
          <strong>bot</strong>
          <span className="live-status">
            <LoaderCircle
              size={13}
              strokeWidth={1.75}
              className="live-spinner"
              aria-hidden="true"
            />
            {statusLabel}
          </span>
          <span className="caption numeric live-elapsed">{formatDuration(elapsed)}</span>
        </div>
        {visibleSubagents.length > 0 && (
          <div className="live-subagent-list" aria-label="并发子 Agent 进度预览">
            {visibleSubagents.map((sub, index) => {
              const badge = STATE_BADGE[sub.state];
              const actionText = describeSubagentAction(sub);
              const metaParts = [
                `${number(sub.llmCalls)} LLM · ${number(sub.tools.length)} 工具`,
                ...(sub.usageCalls > 0
                  ? [
                      `${sub.usageEstimated ? "≈" : ""}${formatTokens(sub.inputTokens + sub.outputTokens)} tok`,
                    ]
                  : []),
                ...(sub.cacheReportedInputTokens > 0
                  ? [`Hit ${cacheRate(sub.cachedInputTokens, sub.cacheReportedInputTokens)}`]
                  : []),
              ];
              return (
                <button
                  key={sub.id}
                  type="button"
                  className={`live-subagent-row is-${sub.state}`}
                  onClick={(event) => onInspect(run.id, event.currentTarget)}
                >
                  <div className="live-subagent-top">
                    <span className="live-subagent-title">
                      <span className="caption numeric">#{index + 1}</span>
                      <strong>{sub.label}</strong>
                      <Badge tone={badge.tone}>{badge.label}</Badge>
                    </span>
                    <span className="caption numeric">
                      {sub.durationMs != null ? formatDuration(sub.durationMs) : ""}
                    </span>
                  </div>
                  {sub.task && (
                    <span className="live-subagent-task" title={sub.task}>
                      {sub.task}
                    </span>
                  )}
                  <div className="live-subagent-meta caption numeric">
                    <span className="live-subagent-action">{actionText}</span>
                    <span>{metaParts.join(" · ")}</span>
                  </div>
                </button>
              );
            })}
          </div>
        )}
        {displayText && (
          <div className="live-answer">
            <AnswerMarkdown text={displayText} />
            <span className="streaming-caret" aria-hidden="true" />
          </div>
        )}
        <button
          type="button"
          className="answer-inspect"
          aria-label={`查看进行中的执行详情 ${run.id.slice(0, 8)}`}
          onClick={(event) => onInspect(run.id, event.currentTarget)}
        >
          <Activity size={12} strokeWidth={1.75} aria-hidden="true" />
          请求详情
          <ChevronRight size={12} strokeWidth={1.75} aria-hidden="true" />
        </button>
      </div>
    </article>
  );
}
