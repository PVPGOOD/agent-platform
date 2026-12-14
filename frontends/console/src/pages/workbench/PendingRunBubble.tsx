import { useCallback, useEffect, useRef, useState } from "react";
import { Activity, Bot, ChevronRight, Layers, LoaderCircle, Wrench } from "lucide-react";
import type { ApiClient, ExecutionNodeView, RunView } from "@agent-platform/api-contracts";
import { useResource } from "../../hooks/useResource.js";
import { formatDuration } from "../../lib/format.js";
import { AnswerMarkdown } from "./AnswerMarkdown.js";

interface LiveLlmOutput {
  text: string;
  thinking: string;
  segments?: string[];
  segmentCurrent?: string;
  segmentPending?: boolean;
  segmentFallback?: string;
  segmentSplit?: boolean;
}

function readLlmOutput(node: ExecutionNodeView | undefined): LiveLlmOutput {
  if (!node?.output || typeof node.output !== "object") return { text: "", thinking: "" };
  const record = node.output as Record<string, unknown>;
  return {
    text: typeof record.text === "string" ? record.text : "",
    thinking: typeof record.thinking === "string" ? record.thinking : "",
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

function summarizeToolArgs(request: unknown): string {
  if (!request || typeof request !== "object") return "";
  const rec = request as Record<string, unknown>;
  const args =
    rec.args && typeof rec.args === "object" ? (rec.args as Record<string, unknown>) : rec;
  if (typeof args.owner === "string" && typeof args.repo === "string")
    return `${args.owner}/${args.repo}`;
  if (typeof args.owner === "string") return args.owner;
  if (typeof args.query === "string") return args.query.slice(0, 48);
  if (typeof args.slot === "string") return args.slot;
  return "";
}

function summarizeSubagentTask(request: unknown): string {
  if (typeof request === "string") return request.slice(0, 72);
  if (!request || typeof request !== "object") return "";
  const rec = request as Record<string, unknown>;
  if (typeof rec.input === "string") return rec.input.slice(0, 72);
  return "";
}

function describeStatus(run: RunView, nodes: ExecutionNodeView[], mainAgentId: string): string {
  const running = nodes.filter((node) => node.state === "running");
  const runningTools = running.filter((node) => node.kind === "tool");
  if (runningTools.length > 1)
    return `并发调用 ${runningTools.length} 个工具（${runningTools.at(-1)!.name}）…`;
  if (runningTools.length === 1) {
    const target = summarizeToolArgs(runningTools[0]!.request);
    return target
      ? `正在调用 ${runningTools[0]!.name}（${target}）…`
      : `正在调用 ${runningTools[0]!.name}…`;
  }
  if (running.some((node) => node.agentId === "system.guard")) return "正在审核工具调用…";
  const runningSubagent = running.findLast(
    (node) =>
      node.kind === "agent" && node.agentId !== mainAgentId && node.agentId !== "system.guard",
  );
  if (runningSubagent) {
    const subLlm = running.findLast(
      (node) => node.kind === "llm" && node.agentId === runningSubagent.agentId,
    );
    if (subLlm) {
      const subOut = readLlmOutput(subLlm);
      return subOut.text
        ? `子任务 ${runningSubagent.agentId} 正在汇总…`
        : `子任务 ${runningSubagent.agentId} 正在思考…`;
    }
    return `子任务执行中（${runningSubagent.agentId}）…`;
  }
  const runningDispatch = running.findLast((node) => node.kind === "dispatch");
  if (runningDispatch) return "正在派发子任务…";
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
    100,
  );
  const [nowMs, setNowMs] = useState(() => Date.now());
  const prevSegmentCount = useRef(0);
  useEffect(() => {
    const timer = window.setInterval(() => setNowMs(Date.now()), 500);
    return () => window.clearInterval(timer);
  }, []);

  const nodes = execution.data?.nodes ?? [];
  const mainAgentId =
    nodes.find((node) => node.kind === "agent" && node.parentId === null)?.agentId ?? "chat.main";
  const mainLlmNodes = nodes.filter((node) => node.kind === "llm" && node.agentId === mainAgentId);
  const latestMainLlm =
    mainLlmNodes.findLast((node) => node.state === "running") ?? mainLlmNodes.at(-1);
  const llmOutput = readLlmOutput(latestMainLlm);
  const { text: liveText, thinking: liveThinking } = llmOutput;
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
  const toolNodes = nodes.filter((node) => node.kind === "tool");
  const subagentNodes = nodes.filter(
    (node) =>
      node.kind === "agent" && node.agentId !== mainAgentId && node.agentId !== "system.guard",
  );
  const doneTools = toolNodes.filter((node) => node.state === "done").length;
  const runningToolsCount = toolNodes.filter((node) => node.state === "running").length;
  const statusLabel = describeStatus(run, nodes, mainAgentId);
  const elapsed = Math.max(0, nowMs - new Date(run.createdAt).getTime());

  useEffect(() => {
    if (displayText || liveThinking || toolNodes.length || subagentNodes.length) onProgress();
  }, [displayText.length, liveThinking.length, toolNodes.length, subagentNodes.length, onProgress]);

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
        {liveThinking && (
          <details className="live-thinking" open={!liveText}>
            <summary>思考过程</summary>
            <p className="live-thinking-body">{liveThinking}</p>
          </details>
        )}
        {subagentNodes.length > 0 && (
          <details
            className="message-tools live-subagents"
            open={subagentNodes.some((node) => node.state === "running")}
          >
            <summary>
              <Layers size={12} strokeWidth={1.75} aria-hidden="true" />
              Subagent · {subagentNodes.filter((node) => node.state === "done").length}/
              {subagentNodes.length}
            </summary>
            <ul className="live-trace-list">
              {subagentNodes.map((node) => {
                const subElapsed =
                  node.durationMs ?? Math.max(0, nowMs - new Date(node.startedAt).getTime());
                const taskPreview = summarizeSubagentTask(node.request);
                return (
                  <li key={node.id} className="live-trace-row">
                    <code>{node.agentId}</code>
                    {taskPreview && <span className="live-trace-arg">{taskPreview}</span>}
                    <span className="caption numeric">
                      {node.state === "running"
                        ? "执行中"
                        : node.state === "done"
                          ? "已完成"
                          : "失败"}{" "}
                      · {formatDuration(subElapsed)}
                    </span>
                  </li>
                );
              })}
            </ul>
          </details>
        )}
        {toolNodes.length > 0 && (
          <details className="message-tools" open={runningToolsCount > 0}>
            <summary>
              <Wrench size={12} strokeWidth={1.75} aria-hidden="true" />
              工具调用 · {doneTools}/{toolNodes.length}
              {runningToolsCount > 0 ? `（并发中 ${runningToolsCount}）` : ""}
            </summary>
            <ul className="live-trace-list">
              {toolNodes.map((node) => {
                const arg = summarizeToolArgs(node.request);
                const toolElapsed =
                  node.durationMs ?? Math.max(0, nowMs - new Date(node.startedAt).getTime());
                return (
                  <li key={node.id} className="live-trace-row">
                    <code>{node.name}</code>
                    {arg && <span className="live-trace-arg">{arg}</span>}
                    <span className="caption numeric">
                      {node.state === "running"
                        ? "执行中"
                        : node.state === "done"
                          ? "已完成"
                          : "失败"}{" "}
                      · {formatDuration(toolElapsed)}
                    </span>
                  </li>
                );
              })}
            </ul>
          </details>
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
