import { useState } from "react";
import { ChevronRight, GitBranch, Wrench } from "lucide-react";
import type { ApiClient, ExecutionNodeView } from "@agent-platform/api-contracts";
import { formatDuration } from "../../lib/format.js";

function summarizeRequest(request: unknown): string {
  if (typeof request === "string")
    return request.length > 64 ? `${request.slice(0, 64)}…` : request;
  if (!request || typeof request !== "object") return "";
  const raw = request as Record<string, unknown>;
  const record =
    raw.args && typeof raw.args === "object" ? (raw.args as Record<string, unknown>) : raw;
  if (typeof record.owner === "string" && typeof record.repo === "string") {
    const path = typeof record.path === "string" && record.path ? `:${record.path}` : "";
    return `${record.owner}/${record.repo}${path}`;
  }
  for (const key of ["owner", "query", "input", "task", "template", "path", "expression", "url"]) {
    const val = record[key];
    if (typeof val === "string" && val.trim()) {
      return val.length > 56 ? `${val.slice(0, 56)}…` : val;
    }
  }
  const first = Object.entries(record).find(
    ([, val]) => typeof val === "string" || typeof val === "number",
  );
  if (!first) return "";
  const str = String(first[1]);
  return `${first[0]}=${str.length > 44 ? `${str.slice(0, 44)}…` : str}`;
}

export function MessageToolsSummary({
  api,
  runId,
  fallback,
}: {
  api: ApiClient;
  runId?: string | undefined;
  fallback: { detail: string }[];
}) {
  const [nodes, setNodes] = useState<ExecutionNodeView[] | null>(null);
  const [loading, setLoading] = useState(false);

  const handleToggle = (open: boolean) => {
    if (!open || !runId || nodes !== null || loading) return;
    setLoading(true);
    void api
      .execution(runId)
      .then((res) => setNodes(res.nodes))
      .catch(() => setNodes([]))
      .finally(() => setLoading(false));
  };

  const toolNodes = nodes?.filter((n) => n.kind === "tool") ?? [];
  const dispatches = nodes?.filter((n) => n.kind === "dispatch") ?? [];
  const totalTools = toolNodes.length || fallback.length;

  return (
    <details className="message-tools" onToggle={(event) => handleToggle(event.currentTarget.open)}>
      <summary>
        <ChevronRight
          size={12}
          strokeWidth={2}
          className="message-tools-chevron"
          aria-hidden="true"
        />
        <Wrench size={12} strokeWidth={1.75} aria-hidden="true" />
        <span>
          工具调用 · {totalTools}
          {dispatches.length > 0 ? ` · 子任务 ${dispatches.length}` : ""}
        </span>
      </summary>
      <ul className="live-trace-list">
        {loading && (
          <li className="live-trace-row">
            <span className="caption">加载详情…</span>
          </li>
        )}
        {!loading &&
          dispatches.map((node) => (
            <li key={node.id} className="live-trace-row">
              <GitBranch size={11} strokeWidth={1.75} aria-hidden="true" />
              <code>{node.agentId}</code>
              <span className="live-trace-arg">{summarizeRequest(node.request) || node.name}</span>
              <span className="caption">
                {node.durationMs != null ? formatDuration(node.durationMs) : ""}
              </span>
            </li>
          ))}
        {!loading && toolNodes.length > 0
          ? toolNodes.map((node) => (
              <li key={node.id} className="live-trace-row">
                <code>{node.name}</code>
                <span className="live-trace-arg">{summarizeRequest(node.request)}</span>
                <span className="caption">
                  {node.state === "failed"
                    ? "失败"
                    : node.durationMs != null
                      ? formatDuration(node.durationMs)
                      : ""}
                </span>
              </li>
            ))
          : !loading &&
            fallback.map((entry, index) => (
              <li key={`fallback-${index}`} className="live-trace-row">
                <code>{entry.detail}</code>
              </li>
            ))}
      </ul>
    </details>
  );
}
