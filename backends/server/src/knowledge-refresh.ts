import type { PlatformStore } from "@agent-platform/store";
import { InfoFeedsClient } from "@agent-platform/tools";
import { knowledgeSources } from "./knowledge-sources.js";

const dayMs = 86_400_000;

export class KnowledgeRefresh {
  private readonly client = new InfoFeedsClient();
  private readonly abort = new AbortController();
  private timer: ReturnType<typeof setInterval> | undefined;
  private active: Promise<void> | undefined;

  constructor(private readonly store: PlatformStore) {}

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
    const statuses = this.store.knowledge.feedStatuses();
    const cutoff = Date.now() - dayMs;
    const due = knowledgeSources.filter(([id]) => {
      const status = statuses.get(id);
      return !status || Date.parse(status.checkedAt) <= cutoff;
    });
    const signal = this.abort.signal;
    let index = 0;
    const worker = async () => {
      while (!signal.aborted && index < due.length) {
        const [id, name, url, tags] = due[index++]!;
        const source = { id, name, url, tags: [...tags] };
        const result = await this.client.fetchRss(source, signal).then(
          (items) => ({ items }),
          () => ({ error: "无法读取或解析订阅源" }),
        );
        if (!signal.aborted)
          this.store.knowledge.recordFeed(source, new Date().toISOString(), result);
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
