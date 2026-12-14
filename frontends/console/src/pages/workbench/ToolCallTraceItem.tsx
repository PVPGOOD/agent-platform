import { ChevronRight } from "lucide-react";
import type { ExecutionNodeView } from "@agent-platform/api-contracts";
import { formatDuration } from "../../lib/format.js";

const MAX_JSON_PREVIEW_CHARS = 12_000;

export function extractToolArgs(request: unknown): unknown {
  if (!request || typeof request !== "object") return request;
  const raw = request as Record<string, unknown>;
  if ("args" in raw && raw.args !== undefined) return raw.args;
  return request;
}

export function summarizeToolRequest(request: unknown): string {
  const args = extractToolArgs(request);
  if (typeof args === "string") return args.length > 72 ? `${args.slice(0, 72)}…` : args;
  if (!args || typeof args !== "object") return "";
  const record = args as Record<string, unknown>;
  if (typeof record.owner === "string" && typeof record.repo === "string") {
    const path = typeof record.path === "string" && record.path ? `:${record.path}` : "";
    return `${record.owner}/${record.repo}${path}`;
  }
  if (typeof record.command === "string" && record.command.trim()) {
    const cwd = typeof record.cwd === "string" && record.cwd ? `[${record.cwd}] ` : "";
    const text = `${cwd}${record.command.trim()}`;
    return text.length > 72 ? `${text.slice(0, 72)}…` : text;
  }
  if (typeof record.cwd === "string" && typeof record.action === "string") {
    const q = typeof record.query === "string" && record.query ? ` · ${record.query}` : "";
    return `${record.cwd} · ${record.action}${q}`;
  }
  for (const key of [
    "url",
    "query",
    "pattern",
    "artifactId",
    "cwd",
    "owner",
    "slot",
    "category",
    "input",
    "task",
    "template",
    "path",
    "expression",
  ]) {
    const val = record[key];
    if (typeof val === "string" && val.trim()) {
      return val.length > 64 ? `${val.slice(0, 64)}…` : val;
    }
  }
  const first = Object.entries(record).find(
    ([, val]) => typeof val === "string" || typeof val === "number",
  );
  if (!first) return "";
  const str = String(first[1]);
  return `${first[0]}=${str.length > 48 ? `${str.slice(0, 48)}…` : str}`;
}

function formatJsonPreview(value: unknown): string {
  if (value === undefined) return "";
  if (typeof value === "string") {
    return value.length > MAX_JSON_PREVIEW_CHARS
      ? `${value.slice(0, MAX_JSON_PREVIEW_CHARS)}\n…(已截断，完整内容请查看右侧请求详情)`
      : value;
  }
  try {
    const text = JSON.stringify(value, null, 2);
    if (!text) return "";
    return text.length > MAX_JSON_PREVIEW_CHARS
      ? `${text.slice(0, MAX_JSON_PREVIEW_CHARS)}\n…(已截断，完整内容请查看右侧请求详情)`
      : text;
  } catch {
    return String(value);
  }
}

export function ToolCallTraceItem({
  node,
  elapsedMs,
  showStateLabel = false,
}: {
  node: ExecutionNodeView;
  elapsedMs?: number | undefined;
  showStateLabel?: boolean;
}) {
  const argSummary = summarizeToolRequest(node.request);
  const argsValue = extractToolArgs(node.request);
  const argsJson = formatJsonPreview(argsValue);
  const outputJson = node.error ? node.error : formatJsonPreview(node.output);
  const duration = elapsedMs ?? node.durationMs;
  const stateLabel =
    node.state === "running" ? "执行中" : node.state === "failed" ? "失败" : "已完成";

  return (
    <li className="live-trace-item">
      <details className="live-trace-details">
        <summary className="live-trace-row live-trace-row--expandable">
          <ChevronRight
            size={11}
            strokeWidth={2}
            className="live-trace-chevron"
            aria-hidden="true"
          />
          <code>{node.name}</code>
          {argSummary && <span className="live-trace-arg">{argSummary}</span>}
          <span className="caption numeric live-trace-meta">
            {showStateLabel
              ? `${stateLabel}${duration != null ? ` · ${formatDuration(duration)}` : ""}`
              : node.state === "failed"
                ? "失败"
                : duration != null
                  ? formatDuration(duration)
                  : ""}
          </span>
        </summary>
        <div className="live-trace-payload">
          {argsJson && argsJson !== "{}" && (
            <div className="live-trace-block">
              <span className="caption live-trace-block-label">入参 JSON</span>
              <pre className="live-trace-json">{argsJson}</pre>
            </div>
          )}
          <div className="live-trace-block">
            <span className="caption live-trace-block-label">
              {node.error ? "错误" : node.state === "running" ? "输出（等待返回…）" : "输出 JSON"}
            </span>
            {outputJson ? (
              <pre
                className={
                  node.error ? "live-trace-json live-trace-json--error" : "live-trace-json"
                }
              >
                {outputJson}
              </pre>
            ) : (
              <p className="caption">
                {node.state === "running" ? "工具执行中…" : "无输出内容"}
              </p>
            )}
          </div>
        </div>
      </details>
    </li>
  );
}
