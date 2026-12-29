import {
  computeDecodeDurationMs,
  type ExecutionNodeView,
  type ExecutionView,
} from "@agent-platform/api-contracts";
import { formatPercent, formatTokens } from "../../lib/format.js";
import { extractToolArgs } from "./ToolCallTraceItem.js";
import type { SubagentGroup } from "./execution-tree.js";

export const kinds = {
  agent: {
    label: "Agent",
    icon: "M12 2a2 2 0 0 1 2 2v2h4a3 3 0 0 1 3 3v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V9a3 3 0 0 1 3-3h4V4a2 2 0 0 1 2-2ZM6 8a1 1 0 0 0-1 1v9h14V9a1 1 0 0 0-1-1H6Zm2.5 3a1.5 1.5 0 1 1 0 3 1.5 1.5 0 0 1 0-3Zm7 0a1.5 1.5 0 1 1 0 3 1.5 1.5 0 0 1 0-3Z",
  },
  llm: {
    label: "LLM",
    icon: "M20 4H4a2 2 0 0 0-2 2v15l4-4h14a2 2 0 0 0 2-2V6a2 2 0 0 0-2-2Zm0 11H5l-1 1V6h16v9ZM7 8h10v2H7zm0 3h7v2H7z",
  },
  tool: {
    label: "工具",
    icon: "M22 18.6 13.1 9.7a6 6 0 0 0-7.8-7.8l3.8 3.8-3.4 3.4-3.8-3.8a6 6 0 0 0 7.8 7.8l8.9 8.9a1 1 0 0 0 1.4 0l2-2a1 1 0 0 0 0-1.4Z",
  },
  dispatch: {
    label: "派发",
    icon: "M15 5v2h2.6l-4.1 4.1 1.4 1.4L19 8.4V11h2V5h-6ZM5 5v2h2.6l3.4 3.4V20h2V9.6L8.4 5H5Z",
  },
};

export function TraceIcon({ path }: { path: string }) {
  return (
    <svg
      className="trace-icon"
      viewBox="0 0 24 24"
      width="16"
      height="16"
      fill="currentColor"
      aria-hidden="true"
    >
      <path d={path} />
    </svg>
  );
}

export const STATE_BADGE = {
  pending: { label: "排队中", tone: "neutral" as const },
  running: { label: "进行中", tone: "accent" as const },
  done: { label: "已完成", tone: "success" as const },
  failed: { label: "失败", tone: "danger" as const },
};

export type UserPrompt = NonNullable<ExecutionView["prompts"]>[number];

export interface ChainSelection {
  selectedId: string;
  onSelect(id: string): void;
  branches: ReadonlyMap<string, SubagentGroup[]>;
}

export function computeNodeTokPerSec(node: ExecutionNodeView): number | null {
  if (node.kind !== "llm" || !node.usage || node.usage.output <= 0) return null;
  if (typeof node.durationMs !== "number" || node.durationMs <= 0) return null;
  const hasThinking = Boolean(
    node.output &&
    typeof node.output === "object" &&
    typeof (node.output as { thinking?: unknown }).thinking === "string" &&
    (node.output as { thinking: string }).thinking.length > 0,
  );
  const decodeMs = computeDecodeDurationMs(
    node.durationMs,
    typeof node.ttftMs === "number" ? node.ttftMs : null,
    node.usage.output,
    {
      hasThinking,
      ...(node.ttftIncludesThinking !== undefined
        ? { ttftIncludesThinking: node.ttftIncludesThinking }
        : {}),
    },
  );
  if (decodeMs <= 0) return null;
  return Number((node.usage.output / (decodeMs / 1000)).toFixed(1));
}

export function formatBytes(value: unknown): string {
  if (value === undefined) return "";
  try {
    const bytes = new TextEncoder().encode(
      typeof value === "string" ? value : JSON.stringify(value),
    ).length;
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  } catch {
    return "";
  }
}

export function formatJsonBlock(value: unknown): string {
  if (value === undefined) return "";
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value, null, 2) ?? "";
  } catch {
    return String(value);
  }
}

export function recordedThinking(node: ExecutionNodeView): string | undefined {
  const output =
    node.kind === "llm" ? (node.output as { thinking?: unknown } | undefined) : undefined;
  return typeof output?.thinking === "string" && output.thinking ? output.thinking : undefined;
}

export function thinkingWasTruncated(node: ExecutionNodeView): boolean {
  const output = node.output as { thinkingTruncated?: boolean } | undefined;
  return output?.thinkingTruncated === true;
}

export function cacheRate(cachedInput: number | undefined, reportedInput: number): string {
  return cachedInput !== undefined && reportedInput > 0
    ? formatPercent(cachedInput / reportedInput)
    : "未记录";
}

export interface ModelDecisionSummary {
  label: string;
  tone: "neutral" | "accent" | "success" | "warning" | "danger";
  toolNames: string[];
  detail?: string;
  thinkingPreview?: string;
}

export function formatBudgetCompact(budget: Record<string, unknown> | undefined): string {
  if (!budget) return "";
  const parts: string[] = [];
  if (typeof budget.wallMs === "number") parts.push(`${Math.round(budget.wallMs / 1000)}s`);
  if (typeof budget.maxOutputTokens === "number")
    parts.push(`out≤${formatTokens(budget.maxOutputTokens)}`);
  if (typeof budget.reasoningEffort === "string") parts.push(budget.reasoningEffort);
  return parts.join(" · ");
}

/**
 * Distills an LLM execution node into its visible decision:
 * did the model reply directly, read skills, call tools, spawn/control subagents,
 * make an async progress decision, or fail?
 */
export function extractModelDecision(node: ExecutionNodeView): ModelDecisionSummary {
  const output =
    node.output && typeof node.output === "object"
      ? (node.output as Record<string, unknown>)
      : null;
  const rawCalls = Array.isArray(output?.toolCalls)
    ? output.toolCalls
    : Array.isArray(output?.tool_calls)
      ? output.tool_calls
      : [];
  const parsedCalls = rawCalls
    .map((call) => {
      if (!call || typeof call !== "object") return null;
      const rec = call as Record<string, unknown>;
      const fn =
        rec.function && typeof rec.function === "object"
          ? (rec.function as Record<string, unknown>)
          : null;
      const name =
        typeof rec.name === "string" && rec.name
          ? rec.name
          : typeof fn?.name === "string" && fn.name
            ? fn.name
            : "";
      if (!name) return null;
      const rawArgs = rec.arguments ?? rec.args ?? fn?.arguments;
      let args: Record<string, unknown> | undefined;
      if (rawArgs && typeof rawArgs === "object" && !Array.isArray(rawArgs)) {
        args = rawArgs as Record<string, unknown>;
      } else if (typeof rawArgs === "string") {
        try {
          const parsed = JSON.parse(rawArgs);
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
            args = parsed as Record<string, unknown>;
          }
        } catch {
          // ignore unparsed JSON args
        }
      }
      return { name, args };
    })
    .filter((entry): entry is { name: string; args: Record<string, unknown> | undefined } =>
      Boolean(entry),
    );
  const toolNames = parsedCalls.map((c) => c.name);

  const thinking = recordedThinking(node);
  const thinkingPreview = thinking ? thinking.replace(/\s+/g, " ").trim().slice(0, 120) : undefined;

  if (node.state === "failed") {
    return {
      label: "决策失败",
      tone: "danger",
      toolNames,
      ...(thinkingPreview ? { thinkingPreview } : {}),
    };
  }
  if (node.state === "running") {
    return {
      label: "推理中",
      tone: "accent",
      toolNames,
      ...(thinkingPreview ? { thinkingPreview } : {}),
    };
  }
  if (node.name === "subagent.progress_check") {
    const decision = output?.decision === "reply" ? "主动汇报" : "保持静默";
    return {
      label: `阶段决策 · ${decision}`,
      tone: output?.decision === "reply" ? "accent" : "neutral",
      toolNames: [],
      ...(thinkingPreview ? { thinkingPreview } : {}),
    };
  }
  if (node.name === "subagent.verify_silent") {
    const decision = output?.decision === "reply" ? "补充纠偏" : "核验无误";
    return {
      label: `静默核验 · ${decision}`,
      tone: output?.decision === "reply" ? "warning" : "success",
      toolNames: [],
      ...(thinkingPreview ? { thinkingPreview } : {}),
    };
  }
  if (node.name === "subagent.async_complete") {
    return {
      label: "异步回流汇总",
      tone: "success",
      toolNames: [],
      ...(thinkingPreview ? { thinkingPreview } : {}),
    };
  }
  const spawnCalls = parsedCalls.filter((c) => c.name === "subagent_spawn");
  if (spawnCalls.length > 0) {
    const detail = spawnCalls
      .map((c) => {
        const tier = typeof c.args?.tier === "string" ? c.args.tier : "fast";
        const mode = typeof c.args?.mode === "string" ? c.args.mode : "sync";
        const budget =
          c.args?.budget && typeof c.args.budget === "object"
            ? formatBudgetCompact(c.args.budget as Record<string, unknown>)
            : "";
        return `${tier}/${mode}${budget ? ` (${budget})` : ""}`;
      })
      .join(" · ");
    return {
      label: spawnCalls.length > 1 ? `并行派发 ${spawnCalls.length} 个 Subagent` : "派发 Subagent",
      tone: "accent",
      toolNames,
      ...(detail ? { detail } : {}),
      ...(thinkingPreview ? { thinkingPreview } : {}),
    };
  }
  const controlCall = parsedCalls.find((c) => c.name === "subagent_control");
  if (controlCall) {
    const action = typeof controlCall.args?.action === "string" ? controlCall.args.action : "";
    return {
      label: action ? `调控 Subagent (${action})` : "调控 Subagent",
      tone: "warning",
      toolNames,
      ...(thinkingPreview ? { thinkingPreview } : {}),
    };
  }
  if (toolNames.length > 0 && toolNames.every((n) => n === "skills_read")) {
    const names = parsedCalls.flatMap((c) =>
      Array.isArray(c.args?.names)
        ? c.args.names.filter((v): v is string => typeof v === "string")
        : [],
    );
    return {
      label: "读取技能",
      tone: "neutral",
      toolNames,
      ...(names.length ? { detail: names.join(", ") } : {}),
      ...(thinkingPreview ? { thinkingPreview } : {}),
    };
  }
  if (toolNames.length > 0) {
    return {
      label: `调用 ${toolNames.length} 个工具`,
      tone: "neutral",
      toolNames,
      ...(thinkingPreview ? { thinkingPreview } : {}),
    };
  }
  return {
    label: "直接回复",
    tone: "success",
    toolNames: [],
    ...(thinkingPreview ? { thinkingPreview } : {}),
  };
}

export function UsagePair({ input, output }: { input: string; output: string }) {
  return (
    <span className="trace-usage-pair">
      <span>
        <b className="trace-in">in</b> {input}
      </span>
      <span>
        <b className="trace-out">out</b> {output}
      </span>
    </span>
  );
}

export function StepUsage({ node }: { node: ExecutionNodeView }) {
  if (node.kind === "agent") return null;
  if (node.kind !== "llm") {
    return (
      <span className="cli-step-meta numeric" title="工具入参与原始返回的载荷大小">
        <UsagePair
          input={formatBytes(extractToolArgs(node.request)) || "未记录"}
          output={formatBytes(node.output) || "未记录"}
        />
      </span>
    );
  }
  if (!node.usage) return <span className="cli-step-meta">用量未记录</span>;
  const mark = node.usage.estimated || node.simulated ? "≈" : "";
  return (
    <span className="cli-step-meta numeric">
      <UsagePair
        input={`${mark}${formatTokens(node.usage.input)}`}
        output={`${mark}${formatTokens(node.usage.output)} token`}
      />
      <span>Cache hit {cacheRate(node.usage.cachedInput, node.usage.input)}</span>
    </span>
  );
}
