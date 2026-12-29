import type { RegressionReportSummary, RunView } from "@agent-platform/api-contracts";
import type { Tone } from "../../components/ui/Feedback.js";
import { formatTokens } from "../../lib/format.js";

export const SUITE_LABELS: Record<string, string> = {
  all: "全部套件",
  domains: "日常垂直领域 (domains)",
  github: "GitHub 深度探究 (github)",
  basic: "基础能力 (basic)",
  "agentic-bench": "综合基准 (agentic-bench)",
  research: "深度调研 (research)",
  tools: "工具与文档 (tools)",
  group: "群聊协调 (group)",
  memory: "长期记忆 (memory)",
  persona: "人设表达 (persona)",
  skills: "按需技能 (skills)",
  leakage: "隐私边界 (leakage)",
};

export const RUN_STATES: Record<RunView["state"], { label: string; tone: Tone }> = {
  pending: { label: "排队中", tone: "neutral" },
  running: { label: "进行中", tone: "accent" },
  done: { label: "完成", tone: "success" },
  failed: { label: "失败", tone: "danger" },
};

export function fmtElapsed(startedAt: string, nowMs: number): string {
  const start = Date.parse(startedAt);
  if (!Number.isFinite(start)) return "—";
  const secs = Math.max(0, Math.round((nowMs - start) / 1000));
  if (secs < 60) return `${secs}s`;
  const mins = Math.floor(secs / 60);
  const rem = secs % 60;
  return `${mins}m ${rem}s`;
}

export function fmtBudget(budget: Record<string, unknown> | null | undefined): string {
  if (!budget) return "默认";
  const parts: string[] = [];
  if (typeof budget.wallMs === "number") parts.push(`wall=${Math.round(budget.wallMs / 1000)}s`);
  if (typeof budget.maxOutputTokens === "number")
    parts.push(`out≤${formatTokens(budget.maxOutputTokens)}`);
  if (typeof budget.maxContextTokens === "number")
    parts.push(`ctx≤${formatTokens(budget.maxContextTokens)}`);
  if (typeof budget.reasoningEffort === "string") parts.push(`effort=${budget.reasoningEffort}`);
  return parts.length ? parts.join(" · ") : "默认";
}

export function reportProgressCount(report: RegressionReportSummary): number {
  return report.total + report.blocked + report.executionErrors;
}
