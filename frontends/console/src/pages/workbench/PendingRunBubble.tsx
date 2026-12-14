import { useCallback, useEffect, useState } from "react";
import { Activity, Bot, ChevronRight, LoaderCircle, Wrench } from "lucide-react";
import type { ApiClient, ExecutionNodeView, RunView } from "@agent-platform/api-contracts";
import { useResource } from "../../hooks/useResource.js";
import { formatDuration } from "../../lib/format.js";
import { AnswerMarkdown } from "./AnswerMarkdown.js";

function readLlmOutput(node: ExecutionNodeView | undefined): { text: string; thinking: string } {
  if (!node?.output || typeof node.output !== "object") return { text: "", thinking: "" };
  const record = node.output as Record<string, unknown>;
  return {
    text: typeof record.text === "string" ? record.text : "",
    thinking: typeof record.thinking === "string" ? record.thinking : "",
  };
}

function describeStatus(run: RunView, nodes: ExecutionNodeView[], mainAgentId: string): string {
  const running = nodes.filter((node) => node.state === "running");
  const runningTool = running.findLast((node) => node.kind === "tool");
  if (runningTool) return `正在调用工具 ${runningTool.name}…`;
  const runningDispatch = running.findLast((node) => node.kind === "dispatch");
  if (runningDispatch) return "正在派发子任务…";
  if (running.some((node) => node.agentId === "system.guard")) return "正在审核工具调用…";
  const runningSubagent = running.findLast(
    (node) =>
      node.kind === "agent" && node.agentId !== mainAgentId && node.agentId !== "system.guard",
  );
  if (runningSubagent) return `子任务执行中（${runningSubagent.agentId}）…`;
  const runningLlm = running.findLast(
    (node) => node.kind === "llm" && node.agentId === mainAgentId,
  );
  if (runningLlm) {
    const { text } = readLlmOutput(runningLlm);
    return text ? "正在回答…" : "正在思考…";
  }
  if (run.state === "pending") return "排队中…";
  return "正在处理…";
}

export function PendingRunBubble({
  api,
  run,
  inspected,
  onInspect,
  onProgress,
}: {
  api: ApiClient;
  run: RunView;
  inspected: boolean;
  onInspect(runId: string, trigger: HTMLButtonElement): void;
  onProgress(): void;
}) {
  const execution = useResource(
    useCallback(() => api.execution(run.id), [api, run.id]),
    250,
  );
  const [nowMs, setNowMs] = useState(() => Date.now());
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
  const { text: liveText, thinking: liveThinking } = readLlmOutput(latestMainLlm);
  const toolNodes = nodes.filter((node) => node.kind === "tool");
  const statusLabel = describeStatus(run, nodes, mainAgentId);
  const elapsed = Math.max(0, nowMs - new Date(run.createdAt).getTime());

  useEffect(() => {
    if (liveText || liveThinking || toolNodes.length) onProgress();
  }, [liveText.length, liveThinking.length, toolNodes.length, onProgress]);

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
        {toolNodes.length > 0 && (
          <details
            className="message-tools"
            open={toolNodes.some((node) => node.state === "running")}
          >
            <summary>
              <Wrench size={12} strokeWidth={1.75} aria-hidden="true" />
              工具调用 · {toolNodes.length}
            </summary>
            <ul>
              {toolNodes.map((node) => (
                <li key={node.id}>
                  <code>{node.name}</code>{" "}
                  <span className="caption">
                    {node.state === "running"
                      ? "执行中"
                      : node.state === "done"
                        ? "已完成"
                        : "失败"}
                  </span>
                </li>
              ))}
            </ul>
          </details>
        )}
        {liveText && (
          <div className="live-answer">
            <AnswerMarkdown text={liveText} />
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
