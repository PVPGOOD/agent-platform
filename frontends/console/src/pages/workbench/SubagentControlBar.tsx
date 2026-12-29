import { useCallback, useState } from "react";
import { CheckCircle2, Pause, Play, Send, Square, Sparkles } from "lucide-react";
import type { ApiClient, SupervisedWorkerView } from "@agent-platform/api-contracts";
import { Button } from "../../components/ui/Button.js";
import { Badge } from "../../components/ui/Feedback.js";
import { useResource } from "../../hooks/useResource.js";

const ACTIVE_STATUSES = new Set<SupervisedWorkerView["status"]>(["queued", "running", "paused"]);

function formatElapsed(startedAt: string, endedAt?: string | null): string {
  const start = Date.parse(startedAt);
  const end = endedAt ? Date.parse(endedAt) : Date.now();
  if (!Number.isFinite(start)) return "";
  const secs = Math.max(0, Math.round((end - start) / 1000));
  return secs < 60 ? `${secs}s` : `${Math.floor(secs / 60)}m${secs % 60}s`;
}

function statusMeta(status: SupervisedWorkerView["status"]): {
  label: string;
  tone: "accent" | "success" | "warning" | "danger" | "neutral";
} {
  switch (status) {
    case "running":
      return { label: "运行中", tone: "accent" };
    case "queued":
      return { label: "排队中", tone: "neutral" };
    case "paused":
      return { label: "已暂停", tone: "warning" };
    case "done":
      return { label: "已完成", tone: "success" };
    case "failed":
    case "interrupted":
      return { label: status === "failed" ? "失败" : "中断", tone: "danger" };
    default:
      return { label: "已取消", tone: "neutral" };
  }
}

export function SubagentControlBar({
  api,
  conversationId,
  onInspectRun,
}: {
  api: ApiClient;
  conversationId: string | null;
  onInspectRun?: (runId: string, trigger: HTMLButtonElement) => void;
}) {
  const [busyWorker, setBusyWorker] = useState<string | null>(null);
  const [steeringId, setSteeringId] = useState<string | null>(null);
  const [steerText, setSteerText] = useState("");
  const [notice, setNotice] = useState<string | null>(null);

  const resource = useResource(
    useCallback(
      () => (conversationId ? api.conversationSubagents(conversationId) : Promise.resolve([])),
      [api, conversationId],
    ),
    conversationId ? 2500 : undefined,
  );

  const items = (resource.data ?? []).filter((w) => ACTIVE_STATUSES.has(w.status));
  if (!conversationId || items.length === 0) return null;

  const act = async (
    workerId: string,
    action: "pause" | "resume" | "finalize" | "cancel" | "steer",
    message?: string,
  ) => {
    setBusyWorker(workerId);
    setNotice(null);
    try {
      const res = await api.controlSubagent(workerId, {
        action,
        ...(message ? { message } : {}),
      });
      if (action === "steer") {
        setSteeringId(null);
        setSteerText("");
      }
      if (res.detail) setNotice(res.detail);
      resource.refresh();
    } catch (err) {
      setNotice(err instanceof Error ? err.message : "操作失败");
    } finally {
      setBusyWorker(null);
    }
  };

  return (
    <div
      style={{
        display: "flex",
        flexDirection: "column",
        gap: "6px",
        padding: "8px 14px",
        borderBottom: "1px solid var(--border-subtle)",
        background: "var(--surface-subtle)",
        fontSize: "12px",
      }}
      aria-label="后台子任务控制栏"
    >
      {items.map((w) => {
        const meta = statusMeta(w.status);
        const isBusy = busyWorker === w.workerId;
        const latestMilestone = w.milestones.at(-1)?.summary;
        return (
          <div key={w.workerId} style={{ display: "flex", flexDirection: "column", gap: "6px" }}>
            <div
              style={{
                display: "flex",
                alignItems: "center",
                gap: "8px",
                flexWrap: "wrap",
              }}
            >
              <Sparkles size={13} aria-hidden="true" />
              <Badge tone={meta.tone}>{meta.label}</Badge>
              <Badge tone="neutral">{w.tier}</Badge>
              <span className="numeric" style={{ color: "var(--text-muted)" }}>
                {formatElapsed(w.startedAt, w.endedAt)}
              </span>
              <button
                type="button"
                onClick={(e) => onInspectRun?.(w.runId, e.currentTarget)}
                style={{
                  background: "none",
                  border: "none",
                  padding: 0,
                  color: "var(--text-primary)",
                  cursor: onInspectRun ? "pointer" : "default",
                  textAlign: "left",
                  flex: "1 1 180px",
                  overflow: "hidden",
                  textOverflow: "ellipsis",
                  whiteSpace: "nowrap",
                }}
                title={w.task}
              >
                {w.task.replace(/\s+/g, " ").slice(0, 72)}
                {latestMilestone ? ` · ${latestMilestone.slice(0, 50)}` : ""}
              </button>
              <div style={{ display: "flex", gap: "4px", alignItems: "center" }}>
                {w.status === "running" && (
                  <>
                    <Button
                      variant="ghost"
                      shape="rounded"
                      disabled={isBusy}
                      title="发送纠偏或补充指令"
                      onClick={() =>
                        setSteeringId((prev) => (prev === w.workerId ? null : w.workerId))
                      }
                    >
                      <Send size={12} aria-hidden="true" />
                      纠偏
                    </Button>
                    <Button
                      variant="ghost"
                      shape="rounded"
                      disabled={isBusy}
                      title="暂停并保留检查点"
                      onClick={() => void act(w.workerId, "pause")}
                    >
                      <Pause size={12} aria-hidden="true" />
                      暂停
                    </Button>
                    <Button
                      variant="ghost"
                      shape="rounded"
                      disabled={isBusy}
                      title="按已有证据提前收尾交付"
                      onClick={() => void act(w.workerId, "finalize")}
                    >
                      <CheckCircle2 size={12} aria-hidden="true" />
                      收尾
                    </Button>
                  </>
                )}
                {w.status === "paused" && (
                  <Button
                    variant="ghost"
                    shape="rounded"
                    disabled={isBusy}
                    title="从检查点续接执行"
                    onClick={() => void act(w.workerId, "resume")}
                  >
                    <Play size={12} aria-hidden="true" />
                    续接
                  </Button>
                )}
                <Button
                  variant="danger"
                  shape="rounded"
                  disabled={isBusy}
                  title="中止并取消该后台任务"
                  onClick={() => void act(w.workerId, "cancel")}
                >
                  <Square size={12} aria-hidden="true" />
                  中止
                </Button>
              </div>
            </div>
            {steeringId === w.workerId && (
              <form
                style={{ display: "flex", gap: "6px", alignItems: "center" }}
                onSubmit={(e) => {
                  e.preventDefault();
                  const msg = steerText.trim();
                  if (!msg) return;
                  void act(w.workerId, "steer", msg);
                }}
              >
                <input
                  type="text"
                  value={steerText}
                  onChange={(e) => setSteerText(e.target.value)}
                  placeholder="输入纠偏或补充方向（例如：别看文档了，直接看 runner.ts 源码）"
                  style={{
                    flex: 1,
                    padding: "4px 8px",
                    borderRadius: "6px",
                    border: "1px solid var(--border-default)",
                    background: "var(--surface-base)",
                    color: "var(--text-primary)",
                    fontSize: "12px",
                  }}
                />
                <Button type="submit" variant="primary" shape="rounded" loading={isBusy}>
                  发送
                </Button>
              </form>
            )}
          </div>
        );
      })}
      {notice && <div style={{ color: "var(--text-muted)" }}>{notice}</div>}
    </div>
  );
}
