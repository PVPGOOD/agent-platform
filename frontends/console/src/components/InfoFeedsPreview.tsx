import { useCallback, useState } from "react";
import type { ApiClient, InfoFeedsPreview } from "@agent-platform/api-contracts";
import { ExternalLink, MessageSquare, RefreshCw, Rss } from "lucide-react";
import { Section } from "./Layout.js";
import { Button } from "./ui/Button.js";
import { Badge, LoadError, Skeleton } from "./ui/Feedback.js";
import { useResource } from "../hooks/useResource.js";
import { dateTime } from "../lib/format.js";

type FeedCategory =
  | "all"
  | "daily_digests"
  | "ai"
  | "official_blogs"
  | "papers"
  | "engineering"
  | "security"
  | "world";

const categoryTabs: Array<{ id: FeedCategory; label: string }> = [
  { id: "all", label: "全部精选" },
  { id: "daily_digests", label: "每日日报" },
  { id: "official_blogs", label: "AI 官方博客" },
  { id: "ai", label: "AI 综合" },
  { id: "papers", label: "论文前沿" },
  { id: "engineering", label: "工程与社区" },
  { id: "security", label: "CVE 与安全" },
  { id: "world", label: "国际要闻" },
];

const toolsetTitles: Record<string, string> = {
  daily_digests: "每日科技与 AI 日报",
  community: "科技社区热榜",
  ai_blogs: "AI 官方技术博客",
  papers: "AI 论文前沿",
  engineering_blogs: "工程技术博客",
  security: "CVE 与安全情报",
  world_news: "国际与全球要闻",
};

export function InfoFeedsPreviewPanel({ api, enabled }: { api: ApiClient; enabled: boolean }) {
  const [viewTab, setViewTab] = useState<"items" | "sources">("items");
  const [category, setCategory] = useState<FeedCategory>("all");
  const [timeRange, setTimeRange] = useState<"24h" | "7d" | "30d">("7d");
  const [forceRefreshTick, setForceRefreshTick] = useState(0);

  const resource = useResource<InfoFeedsPreview>(
    useCallback(
      () =>
        api.infoFeedsPreview({
          category,
          timeRange,
          refresh: forceRefreshTick > 0,
        }),
      [api, category, timeRange, forceRefreshTick],
    ),
    undefined,
    { scope: api, key: `info-feeds-preview:${category}:${timeRange}:${forceRefreshTick}` },
  );

  if (!enabled) return null;

  const data = resource.data;
  const groupedSources = new Map<string, InfoFeedsPreview["sources"]>();
  for (const src of data?.sources ?? []) {
    const list = groupedSources.get(src.toolset) ?? [];
    list.push(src);
    groupedSources.set(src.toolset, list);
  }

  return (
    <div style={{ marginTop: "var(--space-4)" }}>
      <Section
        title="资讯预览与源状态"
        action={
          <div className="row wrap">
            <div className="memory-tabs" role="tablist" aria-label="资讯视图">
              <button
                type="button"
                role="tab"
                className="memory-tab"
                aria-selected={viewTab === "items"}
                onClick={() => setViewTab("items")}
              >
                资讯流
              </button>
              <button
                type="button"
                role="tab"
                className="memory-tab"
                aria-selected={viewTab === "sources"}
                onClick={() => setViewTab("sources")}
              >
                已接入源{data ? ` (${data.sources.length})` : ""}
              </button>
            </div>
            <Button
              variant="ghost"
              onClick={() => setForceRefreshTick((v) => v + 1)}
              disabled={resource.loading}
            >
              <RefreshCw size={14} strokeWidth={1.75} aria-hidden="true" />
              刷新
            </Button>
          </div>
        }
      >
        {resource.error && (
          <div className="surface-body">
            <LoadError message={resource.error} retry={resource.refresh} />
          </div>
        )}
        {viewTab === "sources" ? (
          <div className="surface-body">
            {!data && resource.loading ? (
              <Skeleton rows={3} />
            ) : (
              <div className="info-source-groups">
                {[...groupedSources.entries()].map(([toolset, sources]) => (
                  <div className="info-source-group" key={toolset}>
                    <p className="caption info-source-group-title">
                      {toolsetTitles[toolset] ?? toolset} · {sources.length} 个
                    </p>
                    <div className="info-source-pills">
                      {sources.map((src) => {
                        const status = data?.sourceStatus[src.id];
                        const isError = Boolean(status?.startsWith("error"));
                        const tone = !src.enabled
                          ? "neutral"
                          : isError
                            ? "warning"
                            : status
                              ? "success"
                              : "neutral";
                        return (
                          <a
                            key={src.id}
                            href={src.url}
                            target="_blank"
                            rel="noreferrer"
                            className="info-source-chip"
                            data-disabled={!src.enabled}
                            title={status ? `${src.name} (${status})` : src.url}
                          >
                            <Rss size={12} strokeWidth={1.75} aria-hidden="true" />
                            <span>{src.name}</span>
                            {src.cachedCount !== null && (
                              <Badge tone={tone}>{src.cachedCount}</Badge>
                            )}
                            {src.cachedCount === null && !src.enabled && (
                              <Badge tone="neutral">未启用</Badge>
                            )}
                          </a>
                        );
                      })}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        ) : (
          <>
            <div className="memory-toolbar">
              <div className="memory-tabs" role="tablist" aria-label="资讯分类">
                {categoryTabs.map((t) => (
                  <button
                    key={t.id}
                    type="button"
                    role="tab"
                    className="memory-tab"
                    aria-selected={category === t.id}
                    onClick={() => setCategory(t.id)}
                  >
                    {t.label}
                  </button>
                ))}
              </div>
              <div className="memory-tabs" role="group" aria-label="时间范围">
                {(["24h", "7d", "30d"] as const).map((range) => (
                  <button
                    key={range}
                    type="button"
                    className="memory-tab"
                    aria-selected={timeRange === range}
                    onClick={() => setTimeRange(range)}
                  >
                    {range === "24h" ? "24小时" : range === "7d" ? "近7天" : "近30天"}
                  </button>
                ))}
              </div>
            </div>
            {!data && resource.loading ? (
              <div className="surface-body">
                <Skeleton rows={4} />
              </div>
            ) : data?.items.length ? (
              <div className="memory-grid memory-grid--standalone" aria-busy={resource.loading}>
                {data.items.map((item) => (
                  <article className="memory-card info-feed-card" key={item.id}>
                    <div className="memory-row-head">
                      <div className="inline-heading">
                        <Badge tone="neutral">{item.sourceName}</Badge>
                        {typeof item.score === "number" && item.score > 0 && (
                          <span className="caption numeric">▲ {item.score}</span>
                        )}
                        {typeof item.comments === "number" && item.comments > 0 && (
                          <span className="caption numeric info-feed-comments">
                            <MessageSquare size={12} strokeWidth={1.75} aria-hidden="true" />
                            {item.comments}
                          </span>
                        )}
                      </div>
                      <a
                        href={item.url}
                        target="_blank"
                        rel="noreferrer"
                        className="caption info-feed-link"
                        aria-label={`打开原文：${item.title}`}
                      >
                        <ExternalLink size={13} strokeWidth={1.75} aria-hidden="true" />
                      </a>
                    </div>
                    <a
                      href={item.url}
                      target="_blank"
                      rel="noreferrer"
                      className="info-feed-title word-wrap"
                    >
                      {item.title}
                    </a>
                    {item.summary && (
                      <p className="memory-row-content info-feed-summary word-wrap">
                        {item.summary}
                      </p>
                    )}
                    <p className="caption memory-row-meta word-wrap">
                      {item.publishedAt && (
                        <time className="numeric" dateTime={item.publishedAt}>
                          {dateTime(item.publishedAt)}
                        </time>
                      )}
                      {item.discussionUrl && item.discussionUrl !== item.url && (
                        <>
                          <span aria-hidden="true">·</span>
                          <a
                            href={item.discussionUrl}
                            target="_blank"
                            rel="noreferrer"
                            className="info-feed-discuss"
                          >
                            社区讨论
                          </a>
                        </>
                      )}
                    </p>
                  </article>
                ))}
              </div>
            ) : (
              <div className="surface-body">
                <p className="caption">当前筛选条件下暂无资讯条目，可切换时间范围或点击刷新。</p>
              </div>
            )}
          </>
        )}
      </Section>
    </div>
  );
}
