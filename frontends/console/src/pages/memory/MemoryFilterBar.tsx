import type { MemoryView } from "@agent-platform/api-contracts";
import { ArrowUpDown, Layers, Tag } from "lucide-react";
import { number } from "../../lib/format.js";
import { kinds, v2LayerLabels, type MemoryV2Layer, type SortMode } from "./memory-helpers.js";

export function MemoryFilterBar({
  mode,
  layer,
  layerCounts,
  kindFilter,
  kindCounts,
  tagFilter,
  topTags,
  sortMode,
  includeRetired,
  updatedCount,
  onSelectLayer,
  onSelectKind,
  onSelectTag,
  onToggleSort,
  onToggleRetired,
}: {
  mode: "user" | "conversation";
  layer: MemoryV2Layer;
  layerCounts: Record<MemoryV2Layer, number>;
  kindFilter: MemoryView["kind"] | "all";
  kindCounts: Array<{ kind: MemoryView["kind"]; count: number }>;
  tagFilter: string;
  topTags: Array<{ tag: string; count: number }>;
  sortMode: SortMode;
  includeRetired: boolean;
  updatedCount: number;
  onSelectLayer: (next: MemoryV2Layer) => void;
  onSelectKind: (next: MemoryView["kind"] | "all") => void;
  onSelectTag: (next: string) => void;
  onToggleSort: () => void;
  onToggleRetired: () => void;
}) {
  const layers: MemoryV2Layer[] =
    mode === "conversation"
      ? ["all", "core", "index", "ephemeral", "group", "digests"]
      : ["all", "core", "index", "ephemeral"];

  return (
    <div className="memory-filter-stack" aria-label="Memory v2 分层与类型筛选">
      <div className="memory-tabs" role="tablist" aria-label="Memory v2 物理分层">
        {layers.map((key) => (
          <button
            key={key}
            type="button"
            role="tab"
            className="memory-tab"
            aria-selected={layer === key}
            onClick={() => onSelectLayer(key)}
          >
            <span>{v2LayerLabels[key]}</span>
            <span className="caption numeric">{number(layerCounts[key])}</span>
          </button>
        ))}
      </div>
      {layer !== "digests" && (
        <div className="memory-filter-strip" aria-label="归纳类型与主题筛选">
          {kindCounts.length > 0 && (
            <div className="memory-filter-group" role="group" aria-label="按归纳类型切换">
              <Layers size={13} strokeWidth={1.75} aria-hidden="true" />
              <button
                type="button"
                className="memory-member-pill"
                aria-pressed={kindFilter === "all"}
                onClick={() => onSelectKind("all")}
              >
                <span>全部类型</span>
              </button>
              {kindCounts.map(({ kind, count }) => (
                <button
                  key={kind}
                  type="button"
                  className="memory-member-pill"
                  aria-pressed={kindFilter === kind}
                  onClick={() => onSelectKind(kindFilter === kind ? "all" : kind)}
                >
                  <span>{kinds[kind]}</span>
                  <span className="caption numeric">{number(count)}</span>
                </button>
              ))}
            </div>
          )}
          {topTags.length > 0 && (
            <>
              <span className="memory-filter-divider" aria-hidden="true" />
              <div className="memory-filter-group" role="group" aria-label="按主题标签切换">
                <Tag size={13} strokeWidth={1.75} aria-hidden="true" />
                {topTags.map(({ tag, count }) => (
                  <button
                    key={tag}
                    type="button"
                    className="memory-member-pill"
                    aria-pressed={tagFilter === tag}
                    onClick={() => onSelectTag(tagFilter === tag ? "" : tag)}
                  >
                    <span>#{tag}</span>
                    <span className="caption numeric">{number(count)}</span>
                  </button>
                ))}
              </div>
            </>
          )}
          <span className="memory-filter-divider" aria-hidden="true" />
          <div className="memory-filter-group">
            <button
              type="button"
              className="memory-member-pill"
              aria-pressed={sortMode === "weight"}
              onClick={onToggleSort}
            >
              <ArrowUpDown size={12} strokeWidth={1.75} aria-hidden="true" />
              <span>{sortMode === "weight" ? "按权重" : "按最新"}</span>
            </button>
            <button
              type="button"
              className="memory-member-pill"
              aria-pressed={includeRetired}
              onClick={onToggleRetired}
            >
              <span>{includeRetired ? "已含退役" : "显示退役"}</span>
            </button>
            {updatedCount > 0 && (
              <span className="caption numeric" title="被纠错或多次修订过的条目数">
                · {number(updatedCount)} 条已修订
              </span>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
