import { useCallback, useState } from "react";
import type { ApiClient, KnowledgeQuery } from "@agent-platform/api-contracts";
import {
  ArrowUpRight,
  ChevronDown,
  FileText,
  Hash,
  Library,
  RefreshCw,
  Rss,
  Search,
} from "lucide-react";
import { PageHeader, Section } from "../components/Layout.js";
import { InfoFeedsPreviewPanel } from "../components/InfoFeedsPreview.js";
import { Button } from "../components/ui/Button.js";
import { Dialog } from "../components/ui/Dialog.js";
import { Badge, EmptyState, LoadError, Skeleton } from "../components/ui/Feedback.js";
import { Input } from "../components/ui/Fields.js";
import { Select } from "../components/ui/Select.js";
import { useResource } from "../hooks/useResource.js";
import { dateTime, number } from "../lib/format.js";
import { BuiltinMcpPanel } from "./Tools.js";

const pageSize = 6;
const visibleTopics = 8;
const publicScope = "public";

export function Knowledge({
  api,
  sourcesOpen,
  setSourcesOpen,
}: {
  api: ApiClient;
  sourcesOpen: boolean;
  setSourcesOpen(open: boolean): void;
}) {
  const [query, setQuery] = useState("");
  const [since, setSince] = useState("");
  const [conversation, setConversation] = useState(publicScope);
  const [filters, setFilters] = useState<KnowledgeQuery>({});
  const [limit, setLimit] = useState(pageSize);
  const [allTopics, setAllTopics] = useState(false);
  const results = useResource(useCallback(() => api.knowledge(filters), [api, filters]));
  const sources = useResource(useCallback(() => api.knowledgeSources(), [api]));
  const groups = useResource(useCallback(() => api.groups(), [api]));
  const sourceList = sources.data ?? [];
  const currentTag = filters.tag ?? "";
  const tagCounts = new Map<string, number>();
  for (const source of sourceList) {
    for (const tag of source.tags) tagCounts.set(tag, (tagCounts.get(tag) ?? 0) + 1);
  }
  const topics = [...tagCounts]
    .sort(([a, aCount], [b, bCount]) => bCount - aCount || a.localeCompare(b, "zh-CN"))
    .map(([tag]) => ({ value: tag, label: tag }));
  const shownTopics = allTopics
    ? topics
    : topics.filter(({ value }, index) => index < visibleTopics || value === currentTag);
  const shownItems = results.data?.slice(0, limit) ?? [];
  const remaining = (results.data?.length ?? 0) - shownItems.length;

  function search(tag: string) {
    setLimit(pageSize);
    setFilters({
      query: query.trim(),
      ...(tag ? { tag } : {}),
      ...(since ? { since } : {}),
      ...(conversation === publicScope ? {} : { conversationKey: conversation }),
    });
  }

  return (
    <>
      <PageHeader
        title="资讯库"
        description="查阅精选资料，复用有出处的历史回答。"
        action={
          <Button shape="rounded" onClick={() => setSourcesOpen(true)}>
            <Rss size={16} strokeWidth={1.75} aria-hidden="true" />
            订阅源
          </Button>
        }
      />
      <Section
        title="资料目录"
        description={`${currentTag || "全部主题"} · ${results.data ? `显示 ${number(shownItems.length)} / ${number(results.data.length)} 条资料` : "本地知识库"}`}
      >
        <form
          className="knowledge-filters"
          onSubmit={(event) => {
            event.preventDefault();
            search(currentTag);
          }}
        >
          <Input
            label="关键词"
            value={query}
            maxLength={160}
            placeholder="搜索标题与摘要"
            onChange={(event) => setQuery(event.target.value)}
          />
          <div className="knowledge-narrow-picker">
            <Select
              label="主题"
              value={currentTag || "all"}
              options={[{ value: "all", label: "全部主题" }, ...topics]}
              onValueChange={(tag) => search(tag === "all" ? "" : tag)}
            />
          </div>
          <Input
            label="起始日期"
            type="date"
            value={since}
            onChange={(event) => setSince(event.target.value)}
          />
          <Select
            label="会话范围"
            value={conversation}
            disabled={groups.loading || Boolean(groups.error)}
            options={[
              { value: publicScope, label: "仅公共资料" },
              ...(groups.data ?? []).map(({ conversationKey, name }) => ({
                value: conversationKey,
                label: name,
              })),
            ]}
            onValueChange={setConversation}
            {...(groups.error ? { description: "会话未加载，可继续检索公共资料。" } : {})}
          />
          <Button type="submit" variant="primary" shape="rounded">
            <Search size={16} strokeWidth={1.75} aria-hidden="true" /> 检索
          </Button>
        </form>
        {groups.error && (
          <div className="knowledge-feedback">
            <LoadError message={groups.error} retry={groups.refresh} />
          </div>
        )}
        <div className="knowledge-split">
          <nav className="model-group-nav knowledge-topic-nav" aria-label="资料主题">
            <p className="caption">主题</p>
            {[{ value: "", label: "全部主题" }, ...shownTopics].map(({ value: tag, label }) => (
              <Button
                key={tag}
                variant="ghost"
                aria-pressed={tag === currentTag}
                onClick={() => search(tag)}
              >
                <span className="model-group-brand">
                  {tag ? (
                    <Hash size={14} aria-hidden="true" />
                  ) : (
                    <Library size={14} aria-hidden="true" />
                  )}
                  {label}
                </span>
              </Button>
            ))}
            {topics.length > visibleTopics && (
              <Button
                variant="ghost"
                aria-expanded={allTopics}
                onClick={() => setAllTopics(!allTopics)}
              >
                <span className="model-group-brand">
                  <ChevronDown size={14} aria-hidden="true" />
                  {allTopics ? "收起主题" : "更多主题"}
                </span>
              </Button>
            )}
          </nav>
          <div
            className="knowledge-results"
            role="region"
            aria-label="资料检索结果"
            aria-busy={results.loading}
          >
            {results.loading && (
              <div className="knowledge-feedback">
                <Skeleton />
              </div>
            )}
            {results.error && (
              <div className="knowledge-feedback">
                <LoadError message={results.error} retry={results.refresh} />
              </div>
            )}
            {results.data?.length === 0 && (
              <EmptyState
                icon={Search}
                title="暂无匹配资料"
                description="缩短关键词，或放宽主题和日期后重试。"
              />
            )}
            {shownItems.length > 0 && (
              <ul className="knowledge-list">
                {shownItems.map((item) => {
                  const timestamp = item.publishedAt ?? item.indexedAt;
                  return (
                    <li key={`${item.kind}:${item.id}`}>
                      <FileText
                        className="knowledge-item-icon"
                        size={16}
                        strokeWidth={1.75}
                        aria-hidden="true"
                      />
                      <div className="knowledge-entry">
                        <h3>{item.title}</h3>
                        <p className="caption">
                          {item.sourceName ?? "会话历史回答"} ·{" "}
                          {timestamp ? (
                            <>
                              {item.kind === "answer"
                                ? "取证于 "
                                : item.publishedAt
                                  ? "发布于 "
                                  : "收录于 "}
                              <time dateTime={timestamp} title={timestamp}>
                                {dateTime(timestamp)}
                              </time>
                            </>
                          ) : (
                            "官方入口"
                          )}
                        </p>
                        {item.summary && (
                          <p
                            className={
                              item.kind === "answer" ? "knowledge-answer" : "knowledge-excerpt"
                            }
                          >
                            {item.summary}
                          </p>
                        )}
                        {item.tags.length > 0 && (
                          <div className="knowledge-tags">
                            {item.tags.map((tag) => (
                              <span key={tag}>{tag}</span>
                            ))}
                          </div>
                        )}
                      </div>
                      <div className="knowledge-links knowledge-entry-links">
                        {item.citations.map(({ url }, index) => (
                          <a
                            key={url}
                            className="text-button"
                            href={url}
                            target="_blank"
                            rel="noreferrer"
                            aria-label={`${item.title}：${item.citations.length > 1 ? `来源 ${index + 1}` : "原文"}`}
                          >
                            {item.citations.length > 1 ? `来源 ${index + 1}` : "原文"}{" "}
                            <ArrowUpRight size={14} aria-hidden="true" />
                          </a>
                        ))}
                      </div>
                    </li>
                  );
                })}
              </ul>
            )}
            {remaining > 0 && (
              <div className="knowledge-more">
                <Button onClick={() => setLimit(limit + pageSize)}>显示更多</Button>
              </div>
            )}
          </div>
        </div>
      </Section>
      <KnowledgeSources
        api={api}
        open={sourcesOpen}
        onClose={() => setSourcesOpen(false)}
        sources={sources}
      />
    </>
  );
}

function KnowledgeSources({
  api,
  open,
  onClose,
  sources,
}: {
  api: ApiClient;
  open: boolean;
  onClose(): void;
  sources: ReturnType<typeof useResource<Awaited<ReturnType<ApiClient["knowledgeSources"]>>>>;
}) {
  const [mode, setMode] = useState<"daily" | "live">("daily");
  const [sourceId, setSourceId] = useState<string>();
  const items = sources.data ?? [];
  const source = items.find(({ id }) => id === sourceId) ?? items[0];
  const succeeded = items.filter(({ succeededAt, error }) => succeededAt && !error).length;
  const failed = items.filter(({ error }) => error).length;
  return (
    <Dialog
      open={open}
      onClose={onClose}
      title="订阅源"
      description="查看每日入库的精选订阅，或管理按需抓取的联网资讯。"
      wide={mode === "live"}
    >
      <div className="ui-dialog-body knowledge-source-dialog">
        <div className="row wrap" role="group" aria-label="订阅源类型">
          <Button variant="ghost" aria-pressed={mode === "daily"} onClick={() => setMode("daily")}>
            精选订阅
          </Button>
          <Button variant="ghost" aria-pressed={mode === "live"} onClick={() => setMode("live")}>
            联网资讯与配置
          </Button>
        </div>
        {mode === "live" && open && <LiveFeeds api={api} />}
        {mode === "daily" && (
          <div className="compact-stack">
            {sources.loading && <Skeleton rows={2} />}
            {sources.error && <LoadError message={sources.error} retry={sources.refresh} />}
            {sources.data && !source && (
              <EmptyState
                icon={Rss}
                title="暂无订阅源"
                description="请在平台的精选来源清单中添加订阅源。"
              />
            )}
            {source && (
              <>
                <div className="knowledge-row-heading">
                  <p className="caption">
                    {number(items.length)} 个来源 · {number(succeeded)} 个已刷新
                    {failed ? ` · ${number(failed)} 个刷新失败` : ""}
                  </p>
                  <Button
                    variant="ghost"
                    iconOnly
                    aria-label="刷新订阅源状态"
                    onClick={sources.refresh}
                  >
                    <RefreshCw size={16} strokeWidth={1.75} aria-hidden="true" />
                  </Button>
                </div>
                <Select
                  label="订阅源"
                  value={source.id}
                  options={items.map(({ id, name }) => ({ value: id, label: name }))}
                  onValueChange={setSourceId}
                />
                <div className="knowledge-source-details">
                  <div className="inline-heading">
                    <h3>{source.name}</h3>
                    <Badge
                      tone={source.error ? "warning" : source.succeededAt ? "success" : "neutral"}
                    >
                      {source.error ? "刷新失败" : source.succeededAt ? "已刷新" : "等待刷新"}
                    </Badge>
                  </div>
                  <p className="caption">{source.tags.join(" · ")}</p>
                  <p className="caption">
                    最近检查：{source.checkedAt ? dateTime(source.checkedAt) : "尚未检查"}
                  </p>
                  {source.error && (
                    <p className="caption">
                      {source.error}
                      {source.succeededAt ? ` · 上次成功：${dateTime(source.succeededAt)}` : ""}
                    </p>
                  )}
                  <div className="knowledge-links">
                    <a className="text-button" href={source.url} target="_blank" rel="noreferrer">
                      订阅地址 <ArrowUpRight size={14} aria-hidden="true" />
                    </a>
                    <a
                      className="text-button"
                      href={source.catalog}
                      target="_blank"
                      rel="noreferrer"
                    >
                      来源目录 <ArrowUpRight size={14} aria-hidden="true" />
                    </a>
                  </div>
                </div>
              </>
            )}
          </div>
        )}
      </div>
    </Dialog>
  );
}

function LiveFeeds({ api }: { api: ApiClient }) {
  const resource = useResource(useCallback(() => api.builtinMcps(), [api]));
  const view = resource.data?.find(({ id }) => id === "info-feeds");
  return (
    <>
      {resource.loading && <Skeleton rows={2} />}
      {resource.error && <LoadError message={resource.error} retry={resource.refresh} />}
      {resource.data && !view && (
        <EmptyState icon={Rss} title="联网资讯不可用" description="当前服务未注册联网资讯工具。" />
      )}
      {view && (
        <>
          <BuiltinMcpPanel
            key={`config:${view.revision}`}
            view={view}
            api={api}
            refresh={resource.refresh}
          />
          {view.enabled && <InfoFeedsPreviewPanel key={`preview:${view.revision}`} api={api} />}
        </>
      )}
    </>
  );
}
