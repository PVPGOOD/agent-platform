import type { PlatformStore } from "@agent-platform/store";
import { createHostHttp, parseRssOrAtomItems } from "@agent-platform/tools/host";

export interface KnowledgeSourceEntry {
  readonly id: string;
  readonly name: string;
  readonly url: string;
  readonly tags: readonly string[];
  readonly catalog: string;
}

const dayMs = 86_400_000;

export class KnowledgeRefresh {
  private readonly http = createHostHttp();
  private readonly abort = new AbortController();
  private timer: ReturnType<typeof setInterval> | undefined;
  private active: Promise<void> | undefined;

  constructor(
    private readonly store: PlatformStore,
    private readonly getSources: () => readonly KnowledgeSourceEntry[] = () => [],
  ) {}

  start(): void {
    if (this.timer) return;
    const refresh = () => {
      if (this.active) return;
      this.active = this.refresh()
        .catch(() => {
          if (!this.abort.signal.aborted) console.warn("Knowledge refresh did not complete");
        })
        .finally(() => {
          this.active = undefined;
        });
    };
    this.timer = setInterval(refresh, 60 * 60_000);
    this.timer.unref();
    refresh();
  }

  private async refresh(): Promise<void> {
    const sources = this.getSources();
    if (!sources.length) return;
    const statuses = this.store.knowledge.feedStatuses();
    const cutoff = Date.now() - dayMs;
    const due = sources.filter((source) => {
      const status = statuses.get(source.id);
      return !status || Date.parse(status.checkedAt) <= cutoff;
    });
    const signal = this.abort.signal;
    let index = 0;
    const worker = async () => {
      while (!signal.aborted && index < due.length) {
        const source = due[index++]!;
        const result = await this.http
          .fetchPublic(source.url, { timeoutMs: 9_000, maxBytes: 3_000_000, signal })
          .then(
            (res) => {
              if (!res.ok) return { error: `HTTP ${res.status}` };
              const parsed = parseRssOrAtomItems(res.text, 25);
              return {
                items: parsed.map((item) => ({
                  id: `${source.id}:${item.id}`,
                  source: source.id,
                  sourceName: source.name,
                  adapter: "rss" as const,
                  category: "daily_digests" as const,
                  title: item.title,
                  url: item.url,
                  summary: item.summary,
                  ...(item.author ? { author: item.author } : {}),
                  publishedAt: item.publishedAt,
                  tags: [...source.tags],
                  untrusted: true as const,
                })),
              };
            },
            () => ({ error: "无法读取或解析订阅源" }),
          );
        if (!signal.aborted) {
          this.store.knowledge.recordFeed(
            { id: source.id, name: source.name },
            new Date().toISOString(),
            result,
          );
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(3, due.length) }, worker));
  }

  async stop(): Promise<void> {
    clearInterval(this.timer);
    this.abort.abort();
    await this.active;
  }
}
