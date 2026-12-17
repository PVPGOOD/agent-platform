import { ArchiveRestore, Pencil, Trash2 } from "lucide-react";
import type { MemoryView } from "@agent-platform/api-contracts";
import { Button } from "../../components/ui/Button.js";
import { Badge } from "../../components/ui/Feedback.js";
import { dateTime } from "../../lib/format.js";
import {
  activationLabels,
  heatLabels,
  horizonLabels,
  kinds,
  scopeModeLabels,
  tierOf,
} from "./memory-helpers.js";

export function MemoryCard({
  item,
  mode,
  hideSubject = false,
  selecting,
  checked,
  restoring,
  onToggleSelect,
  onRestore,
  onEdit,
  onDelete,
}: {
  item: MemoryView;
  mode: "user" | "conversation";
  hideSubject?: boolean;
  selecting: boolean;
  checked: boolean;
  restoring: boolean;
  onToggleSelect: (id: string) => void;
  onRestore: (item: MemoryView) => void;
  onEdit: (item: MemoryView) => void;
  onDelete: (item: MemoryView) => void;
}) {
  const tier = tierOf(item);
  const retired = Boolean(item.validTo);

  return (
    <article
      className={`memory-card ${checked ? "memory-card--selected" : ""} ${retired ? "memory-card--retired" : ""}`}
      onClick={selecting ? () => onToggleSelect(item.id) : undefined}
    >
      <div className="memory-row-head">
        <div className="inline-heading">
          {selecting && (
            <input
              type="checkbox"
              className="memory-card-check"
              aria-label={`选择记忆：${item.slot}`}
              checked={checked}
              onClick={(event) => event.stopPropagation()}
              onChange={() => onToggleSelect(item.id)}
            />
          )}
          <h3 className="word-wrap">{item.slot}</h3>
          <Badge tone="neutral">{kinds[item.kind]}</Badge>
          <Badge
            tone={
              item.horizon === "short"
                ? "warning"
                : item.horizon === "medium"
                  ? "accent"
                  : "neutral"
            }
          >
            {horizonLabels[item.horizon]}
          </Badge>
          <Badge tone="neutral">{activationLabels[item.activation]}</Badge>
          {item.subject !== "group" && (
            <Badge tone={item.scopeMode === "global" ? "accent" : "neutral"}>
              {scopeModeLabels[item.scopeMode]}
            </Badge>
          )}
          {item.status === "disputed" && <Badge tone="warning">有争议</Badge>}
          {retired && <Badge tone="neutral">已退役</Badge>}
          {item.legacy && <Badge tone="warning">旧版</Badge>}
        </div>
        {!selecting && (
          <div className="memory-row-actions">
            {retired && (
              <Button
                variant="ghost"
                shape="rounded"
                iconOnly
                aria-label={`恢复记忆：${item.slot}`}
                title="恢复为活跃记忆"
                disabled={restoring}
                onClick={() => onRestore(item)}
              >
                <ArchiveRestore size={14} strokeWidth={1.75} aria-hidden="true" />
              </Button>
            )}
            <Button
              variant="ghost"
              shape="rounded"
              iconOnly
              aria-label={`编辑记忆：${item.slot}`}
              title="编辑与版本历史"
              onClick={() => onEdit(item)}
            >
              <Pencil size={14} strokeWidth={1.75} aria-hidden="true" />
            </Button>
            <Button
              variant="ghost"
              shape="rounded"
              iconOnly
              className="workbench-directory-delete"
              aria-label={`删除记忆：${item.slot}`}
              title="删除记忆"
              onClick={() => onDelete(item)}
            >
              <Trash2 size={14} strokeWidth={1.75} aria-hidden="true" />
            </Button>
          </div>
        )}
      </div>
      <p className="memory-row-content word-wrap">{item.content}</p>
      {item.tags.length > 0 && (
        <div className="memory-tags" aria-label="语义标签">
          {item.tags.map((tag) => (
            <span className="memory-tag" key={tag}>
              #{tag}
            </span>
          ))}
        </div>
      )}
      <div className="caption memory-row-meta word-wrap">
        {!retired && (
          <span className="memory-heat-meter numeric">
            <span className={`memory-heat-dot memory-heat-dot--${item.heat}`} aria-hidden="true" />
            {heatLabels[item.heat]} {Math.round(item.weight * 100)}%
          </span>
        )}
        <span className="numeric">{item.ageLabel}</span>
        <span aria-hidden="true">·</span>
        <span className="numeric">v{item.revision}</span>
        {mode === "user" && item.conversationName && (
          <>
            <span aria-hidden="true">·</span>
            <span>来源：{item.conversationName}</span>
          </>
        )}
        {mode === "conversation" && !hideSubject && (
          <>
            <span aria-hidden="true">·</span>
            <span>{item.subjectName ?? (tier === "member" ? item.subject : "当前会话")}</span>
          </>
        )}
        <span aria-hidden="true">·</span>
        <time className="numeric" dateTime={item.validFrom}>
          {dateTime(item.validFrom)}
        </time>
      </div>
    </article>
  );
}
