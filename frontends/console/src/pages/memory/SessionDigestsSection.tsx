import { BookOpen, Trash2 } from "lucide-react";
import type { SessionDigestView } from "@agent-platform/api-contracts";
import { Button } from "../../components/ui/Button.js";
import { Badge, EmptyState } from "../../components/ui/Feedback.js";
import { number } from "../../lib/format.js";

export function SessionDigestsSection({
  digests,
  deleting,
  onDelete,
}: {
  digests: readonly SessionDigestView[];
  deleting: boolean;
  onDelete: (digest: SessionDigestView) => void;
}) {
  if (digests.length === 0) {
    return (
      <EmptyState
        icon={BookOpen}
        title="暂无滚动话题摘要"
        description="Compact v2 压缩历史会话时会自动提炼阶段结论；纯寒暄、表情和一次性探针输出会被直接跳过。"
      />
    );
  }
  return (
    <div className="memory-grid memory-grid--standalone" aria-label="Compact v2 滚动摘要">
      {digests.map((digest) => (
        <article className="memory-card" key={digest.id}>
          <div className="memory-row-head">
            <div className="inline-heading">
              <h3 className="word-wrap">{digest.topic}</h3>
              <Badge tone="neutral">Compact v2</Badge>
            </div>
            <div className="memory-row-actions">
              <Button
                variant="ghost"
                shape="rounded"
                iconOnly
                className="workbench-directory-delete"
                aria-label={`删除滚动摘要：${digest.topic}`}
                title="删除滚动摘要"
                disabled={deleting}
                onClick={() => onDelete(digest)}
              >
                <Trash2 size={14} strokeWidth={1.75} aria-hidden="true" />
              </Button>
            </div>
          </div>
          <p className="memory-row-content word-wrap">{digest.summary}</p>
          <div className="caption memory-row-meta word-wrap">
            <span className="numeric">{number(digest.messageCount)} 条</span>
            {digest.speakers.length > 0 && (
              <>
                <span aria-hidden="true">·</span>
                <span>{digest.speakers.slice(0, 6).join("、")}</span>
              </>
            )}
            <span aria-hidden="true">·</span>
            <span className="numeric">{digest.startAt.slice(5, 16)}</span>
          </div>
        </article>
      ))}
    </div>
  );
}
