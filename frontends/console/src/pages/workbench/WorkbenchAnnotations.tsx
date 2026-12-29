import {
  AlertTriangle,
  ArrowUpRight,
  Bell,
  CheckCircle2,
  ChevronRight,
  Clock,
  Sparkles,
} from "lucide-react";
import type { MessageMemoryCaptureView, SystemContextEvent } from "@agent-platform/api-contracts";
import { Badge } from "../../components/ui/Feedback.js";
import { formatDuration, time } from "../../lib/format.js";

const MEMORY_KIND_LABELS: Record<MessageMemoryCaptureView["items"][number]["kind"], string> = {
  profile: "用户画像",
  preference: "偏好与雷点",
  summary: "话题概览",
  consensus: "群共识",
  background: "群背景",
  decision: "群决定",
};

const HORIZON_LABELS: Record<MessageMemoryCaptureView["items"][number]["horizon"], string> = {
  short: "短期 48h",
  medium: "中期 14d",
  long: "长期 60d",
};

const SYSTEM_EVENT_KIND_LABELS: Record<SystemContextEvent["kind"], string> = {
  "platform.announcement": "系统公告",
  "platform.update": "版本更新",
  "identity.role_changed": "角色变动",
  "identity.merged": "身份合并",
  "identity.merge_undone": "撤回合并",
  "workspace.changed": "沙箱文件变更",
  "mcp.changed": "MCP 变更",
  "skills.changed": "Skills 变更",
  "context.compacted": "会话已压缩",
  "model.switched": "模型切换",
};

interface EventStep {
  step: string;
  status: string;
  detail?: string;
}

function parseEventSteps(payload: Record<string, unknown> | undefined): {
  outcome?: string;
  steps: EventStep[];
} {
  if (!payload) return { steps: [] };
  const outcome = typeof payload.outcome === "string" ? payload.outcome : undefined;
  const rawSteps = Array.isArray(payload.steps) ? payload.steps : [];
  const steps: EventStep[] = [];
  for (const item of rawSteps) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    if (typeof rec.step !== "string") continue;
    steps.push({
      step: rec.step,
      status: typeof rec.status === "string" ? rec.status : "done",
      ...(typeof rec.detail === "string" && rec.detail ? { detail: rec.detail } : {}),
    });
  }
  return { ...(outcome ? { outcome } : {}), steps };
}

function outcomeTone(outcome: string | undefined): "success" | "warning" | "danger" | "neutral" {
  if (outcome === "completed" || outcome === "done") return "success";
  if (outcome === "partial") return "warning";
  if (outcome === "failed") return "danger";
  return "neutral";
}

function outcomeLabel(outcome: string | undefined): string | null {
  if (outcome === "completed") return "已完成";
  if (outcome === "partial") return "部分完成";
  if (outcome === "failed") return "失败";
  return null;
}

export function MessageMemoryCapture({
  capture,
  awaitingReply,
}: {
  capture?: MessageMemoryCaptureView | undefined;
  awaitingReply: boolean;
}) {
  if (!capture && awaitingReply) {
    return (
      <div
        className="message-memory-row"
        title="当前回复完成后，后台记忆模型会自动检视本条消息是否包含需要静默收录的偏好或画像"
      >
        <span className="message-memory-pill message-memory-pill--waiting">
          <Clock size={11} strokeWidth={1.75} aria-hidden="true" />
          回复完成后自动检视记忆
        </span>
      </div>
    );
  }
  if (!capture) return null;

  if (capture.status === "organizing") {
    return (
      <div className="message-memory-row" aria-live="polite">
        <span className="message-memory-pill message-memory-pill--organizing">
          <Sparkles size={11} strokeWidth={1.75} aria-hidden="true" />
          正在静默整理记忆…
        </span>
      </div>
    );
  }

  if (capture.status === "none") {
    const title =
      capture.durationMs !== undefined
        ? `后台记忆整理已完成（${formatDuration(capture.durationMs)}），本条无需要新增或更新的长期记忆`
        : "后台记忆整理已完成，本条无需要新增或更新的长期记忆";
    return (
      <div className="message-memory-row" title={title}>
        <span className="message-memory-pill message-memory-pill--muted">
          <CheckCircle2 size={11} strokeWidth={1.75} aria-hidden="true" />
          记忆已检视 · 无新增
          {capture.durationMs !== undefined && (
            <span className="numeric">({formatDuration(capture.durationMs)})</span>
          )}
        </span>
      </div>
    );
  }

  if (capture.status === "failed") {
    return (
      <div className="message-memory-row" title={capture.error ?? "后台记忆整理执行失败"}>
        <span className="message-memory-pill message-memory-pill--failed">
          <AlertTriangle size={11} strokeWidth={1.75} aria-hidden="true" />
          记忆整理失败
          {capture.error ? ` · ${capture.error.slice(0, 48)}` : ""}
        </span>
      </div>
    );
  }

  const slotPreview = capture.items.slice(0, 2).map((item) => item.slot);
  const extraCount = Math.max(0, capture.items.length - slotPreview.length);

  return (
    <details className="message-memory message-memory--captured">
      <summary>
        <ChevronRight
          size={12}
          strokeWidth={2}
          className="message-tools-chevron"
          aria-hidden="true"
        />
        <span className="memory-capture-badge">
          <Sparkles size={11} strokeWidth={1.75} aria-hidden="true" />
          已静默收录 {capture.accepted} 条记忆
        </span>
        {slotPreview.length > 0 && (
          <span className="memory-capture-slots">
            {slotPreview.map((slot) => (
              <span key={slot} className="memory-capture-slot-pill">
                {slot}
              </span>
            ))}
            {extraCount > 0 && <span className="caption numeric">+{extraCount}</span>}
          </span>
        )}
        {capture.durationMs !== undefined && (
          <span className="memory-capture-duration numeric">
            {formatDuration(capture.durationMs)}
          </span>
        )}
      </summary>
      <div className="memory-capture-panel">
        {capture.items.length > 0 ? (
          capture.items.map((item) => (
            <div key={item.id} className="memory-capture-card">
              <div className="memory-capture-card-head">
                <span className="memory-capture-card-title">
                  <Badge tone="neutral">{MEMORY_KIND_LABELS[item.kind]}</Badge>
                  <strong>{item.slot}</strong>
                </span>
                <span className="memory-capture-card-meta">
                  <Badge tone={item.activation === "global" ? "accent" : "neutral"}>
                    {item.activation === "global" ? "全局常驻" : "按需渐进"}
                  </Badge>
                  <span className="caption">{HORIZON_LABELS[item.horizon]}</span>
                </span>
              </div>
              <p className="memory-capture-card-body">{item.content}</p>
            </div>
          ))
        ) : (
          <p className="caption">已写入或更新记忆，请前往记忆页查看最新条目。</p>
        )}
        <div className="memory-capture-footer">
          <button
            type="button"
            className="memory-capture-link"
            onClick={() => {
              window.location.hash = "memory";
            }}
          >
            前往记忆页查看
            <ArrowUpRight size={12} strokeWidth={1.75} aria-hidden="true" />
          </button>
        </div>
      </div>
    </details>
  );
}

export function ConversationSystemEvents({ events }: { events: readonly SystemContextEvent[] }) {
  if (!events.length) return null;
  const latest = events[events.length - 1]!;
  const latestParsed = parseEventSteps(latest.payload);
  const latestOutcome = outcomeLabel(latestParsed.outcome);

  return (
    <details className="workbench-system-events">
      <summary>
        <ChevronRight
          size={12}
          strokeWidth={2}
          className="message-tools-chevron"
          aria-hidden="true"
        />
        <Bell size={12} strokeWidth={1.75} aria-hidden="true" />
        <span className="workbench-system-events-title">
          系统层事件 <span className="numeric">({events.length})</span>
        </span>
        <span className="workbench-system-events-latest">最新：{latest.title}</span>
        {latestOutcome && <Badge tone={outcomeTone(latestParsed.outcome)}>{latestOutcome}</Badge>}
      </summary>
      <div className="workbench-system-events-list">
        {[...events].reverse().map((ev) => {
          const parsed = parseEventSteps(ev.payload);
          const label = outcomeLabel(parsed.outcome);
          return (
            <div key={ev.id} className="memory-capture-card">
              <div className="memory-capture-card-head">
                <span className="memory-capture-card-title">
                  <Badge tone="accent">{SYSTEM_EVENT_KIND_LABELS[ev.kind]}</Badge>
                  <strong>{ev.title}</strong>
                  {label && <Badge tone={outcomeTone(parsed.outcome)}>{label}</Badge>}
                </span>
                <time className="caption numeric" dateTime={ev.at}>
                  {time(ev.at)}
                </time>
              </div>
              <p className="memory-capture-card-body">{ev.summary}</p>
              {parsed.steps.length > 0 && (
                <ul className="system-event-steps">
                  {parsed.steps.map((s, idx) => (
                    <li key={`${ev.id}-step-${idx}`}>
                      <span
                        className={`system-event-step-dot system-event-step-dot--${s.status}`}
                        aria-hidden="true"
                      />
                      <span>{s.step}</span>
                      {s.detail && <span className="caption">· {s.detail}</span>}
                    </li>
                  ))}
                </ul>
              )}
            </div>
          );
        })}
      </div>
    </details>
  );
}
