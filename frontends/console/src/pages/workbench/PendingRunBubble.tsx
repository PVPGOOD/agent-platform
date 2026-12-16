import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Activity,
  BookOpen,
  Bot,
  ChevronDown,
  ChevronRight,
  Layers,
  LoaderCircle,
  Sparkles,
  Wrench,
} from "lucide-react";
import type { ApiClient, ExecutionNodeView, RunView } from "@agent-platform/api-contracts";
import { Badge } from "../../components/ui/Feedback.js";
import { useResource } from "../../hooks/useResource.js";
import { formatDuration, formatTokens } from "../../lib/format.js";
import { AnswerMarkdown } from "./AnswerMarkdown.js";
import { agentDisplayName, buildRunHierarchy, type SubagentGroup } from "./execution-tree.js";
import { summarizeToolRequest, ToolCallTraceItem } from "./ToolCallTraceItem.js";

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

function describeStatus(run: RunView, nodes: ExecutionNodeView[], mainAgentId: string): string {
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
    100,
  );
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [workspaceOpen, setWorkspaceOpen] = useState(true);
  const workspaceBodyRef = useRef<HTMLDivElement>(null);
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

  const workspaceItems = useMemo(() => {
    type WorkspaceEntry =
      | {
          kind: "thinking";
          id: string;
          startedAt: string;
          label: string;
          text: string;
          active: boolean;
        }
      | { kind: "subagent"; id: string; startedAt: string; group: SubagentGroup }
      | { kind: "tool"; id: string; startedAt: string; node: ExecutionNodeView };
    const entries: WorkspaceEntry[] = [];
    let mainTurn = 0;
    for (const node of nodes) {
      if (node.kind === "llm" && node.agentId === mainAgentId) {
        mainTurn++;
        const out = readLlmOutput(node);
        if (out.thinking.trim()) {
          entries.push({
            kind: "thinking",
            id: `think-${node.id}`,
            startedAt: node.startedAt,
            label: `第 ${mainTurn} 轮思考`,
            text: out.thinking,
            active: node.state === "running",
          });
        }
      }
    }
    for (const group of hierarchy.subagents) {
      entries.push({ kind: "subagent", id: group.id, startedAt: group.startedAt, group });
    }
    for (const tool of hierarchy.mainTools) {
      entries.push({ kind: "tool", id: tool.id, startedAt: tool.startedAt, node: tool });
    }
    return entries.sort((a, b) => a.startedAt.localeCompare(b.startedAt));
  }, [nodes, mainAgentId, hierarchy.subagents, hierarchy.mainTools]);

  const allTools = useMemo(
    () => [...hierarchy.mainTools, ...hierarchy.subagents.flatMap((g) => g.tools)],
    [hierarchy.mainTools, hierarchy.subagents],
  );
  const totalThinkingLen = workspaceItems.reduce(
    (sum, item) => sum + (item.kind === "thinking" ? item.text.length : 0),
    0,
  );
  const skillToolsCount = allTools.filter((node) => node.name === "skills_read").length;
  const nonSkillTools = allTools.filter((node) => node.name !== "skills_read");
  const doneTools = nonSkillTools.filter((node) => node.state === "done").length;
  const runningToolsCount = nonSkillTools.filter((node) => node.state === "running").length;
  const statusLabel = describeStatus(run, nodes, mainAgentId);
  const elapsed = Math.max(0, nowMs - new Date(run.createdAt).getTime());

  useEffect(() => {
    if (displayText || totalThinkingLen || allTools.length || hierarchy.subagents.length)
      onProgress();
  }, [
    displayText.length,
    totalThinkingLen,
    allTools.length,
    hierarchy.subagents.length,
    onProgress,
  ]);

  useEffect(() => {
    const el = workspaceBodyRef.current;
    if (!el || !workspaceOpen) return;
    const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 64;
    if (nearBottom) el.scrollTop = el.scrollHeight;
  }, [workspaceOpen, workspaceItems.length, totalThinkingLen, allTools.length]);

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
        {workspaceItems.length > 0 && (
          <div className="live-workspace">
            <button
              type="button"
              className="live-workspace-header"
              onClick={() => setWorkspaceOpen((open) => !open)}
              aria-expanded={workspaceOpen}
            >
              {workspaceOpen ? (
                <ChevronDown size={13} strokeWidth={2} aria-hidden="true" />
              ) : (
                <ChevronRight size={13} strokeWidth={2} aria-hidden="true" />
              )}
              <Sparkles size={12} strokeWidth={1.75} aria-hidden="true" />
              <span>执行工作区</span>
              <span className="live-workspace-counters numeric">
                {hierarchy.subagents.length > 0 && (
                  <span>
                    <Layers size={11} strokeWidth={1.75} aria-hidden="true" /> 子 Agent{" "}
                    {hierarchy.subagents.filter((g) => g.state === "done").length}/
                    {hierarchy.subagents.length}
                  </span>
                )}
                {skillToolsCount > 0 && (
                  <span>
                    <BookOpen size={11} strokeWidth={1.75} aria-hidden="true" /> Skill{" "}
                    {skillToolsCount}
                  </span>
                )}
                {nonSkillTools.length > 0 && (
                  <span>
                    <Wrench size={11} strokeWidth={1.75} aria-hidden="true" /> {doneTools}/
                    {nonSkillTools.length}
                    {runningToolsCount > 0 ? `（进行中 ${runningToolsCount}）` : ""}
                  </span>
                )}
              </span>
            </button>
            {workspaceOpen && (
              <div ref={workspaceBodyRef} className="live-workspace-body">
                {workspaceItems.map((entry) => {
                  if (entry.kind === "thinking") {
                    return (
                      <div
                        key={entry.id}
                        className={`live-workspace-thinking ${entry.active ? "is-active" : ""}`}
                      >
                        <div className="live-workspace-step-label">{entry.label}</div>
                        <p className="live-thinking-body">{entry.text}</p>
                      </div>
                    );
                  }
                  if (entry.kind === "subagent") {
                    const { group } = entry;
                    const subElapsed =
                      group.durationMs ?? Math.max(0, nowMs - new Date(group.startedAt).getTime());
                    const tone =
                      group.state === "done"
                        ? "success"
                        : group.state === "failed"
                          ? "danger"
                          : "accent";
                    const stateText =
                      group.state === "done"
                        ? "已完成"
                        : group.state === "failed"
                          ? "失败"
                          : "执行中";
                    return (
                      <div key={entry.id} className="subagent-card subagent-card--live">
                        <div className="subagent-card-head">
                          <span className="subagent-card-title">
                            <Layers size={12} strokeWidth={1.75} aria-hidden="true" />
                            <strong>{group.label}</strong>
                            <code>{group.agentId}</code>
                          </span>
                          <span className="subagent-card-meta numeric">
                            <Badge tone={tone}>{stateText}</Badge>
                            <span>{formatDuration(subElapsed)}</span>
                            {(group.inputTokens > 0 || group.outputTokens > 0) && (
                              <span>
                                入 {formatTokens(group.inputTokens)} · 出{" "}
                                {formatTokens(group.outputTokens)}
                              </span>
                            )}
                          </span>
                        </div>
                        {group.task && <p className="subagent-card-task">{group.task}</p>}
                        {group.tools.length > 0 && (
                          <ul className="live-trace-list">
                            {group.tools.map((tool) => {
                              const toolElapsed =
                                tool.durationMs ??
                                Math.max(0, nowMs - new Date(tool.startedAt).getTime());
                              return (
                                <ToolCallTraceItem
                                  key={tool.id}
                                  node={tool}
                                  elapsedMs={toolElapsed}
                                  showStateLabel
                                />
                              );
                            })}
                          </ul>
                        )}
                      </div>
                    );
                  }
                  const toolElapsed =
                    entry.node.durationMs ??
                    Math.max(0, nowMs - new Date(entry.node.startedAt).getTime());
                  return (
                    <ul key={entry.id} className="live-trace-list live-workspace-tool-item">
                      <ToolCallTraceItem node={entry.node} elapsedMs={toolElapsed} showStateLabel />
                    </ul>
                  );
                })}
              </div>
            )}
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
