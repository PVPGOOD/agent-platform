import type { StoreDatabase } from "./database.js";
import { officialKnowledge } from "./knowledge-official.js";
import type { RunRecord } from "./records.js";

const dayMs = 86_400_000;
const segmenter = new Intl.Segmenter("zh", { granularity: "word" });

function publicLink(raw: string): string | undefined {
  const url = URL.parse(raw);
  if (!url || !["https:", "http:"].includes(url.protocol) || url.username || url.password)
    return undefined;
  url.hash = "";
  return url.href;
}

export interface KnowledgeFeedItem {
  url: string;
  title: string;
  summary: string;
  tags: readonly string[];
  publishedAt: string | null;
}

export class KnowledgeRepository {
  constructor(private readonly db: StoreDatabase) {
    db.sql.function("knowledge_match", { deterministic: true }, (text, term) => {
      const haystack = String(text).normalize("NFKC").toLowerCase();
      const keyword = String(term);
      if (/^[a-z0-9]+$/.test(keyword)) return Number(new RegExp(`\\b${keyword}\\b`).test(haystack));
      return Number(haystack.includes(keyword));
    });
  }

  feedStatuses() {
    return new Map(
      this.db.sql
        .prepare("SELECT * FROM knowledge_feed_status")
        .all()
        .map((row) => [
          String(row.source_id),
          {
            checkedAt: String(row.checked_at),
            succeededAt: row.succeeded_at === null ? null : String(row.succeeded_at),
            error: row.error === null ? null : String(row.error),
          },
        ]),
    );
  }

  recordFeed(
    source: { id: string; name: string },
    checkedAt: string,
    result: { items: readonly KnowledgeFeedItem[] } | { error: string },
  ): void {
    this.db.transaction(() => {
      if ("items" in result) {
        const insert = this.db.sql.prepare(`
          INSERT INTO knowledge_articles VALUES (?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(url) DO UPDATE SET title=excluded.title, summary=excluded.summary,
            tags=excluded.tags, published_at=COALESCE(excluded.published_at, knowledge_articles.published_at)
          WHERE knowledge_articles.source_id=excluded.source_id
        `);
        for (const item of result.items) {
          const url = publicLink(item.url);
          if (url)
            insert.run(
              url,
              source.id,
              source.name,
              item.title,
              item.summary,
              JSON.stringify(item.tags),
              item.publishedAt,
              checkedAt,
            );
        }
      }
      this.db.sql
        .prepare(
          `
        INSERT INTO knowledge_feed_status VALUES (?, ?, ?, ?)
        ON CONFLICT(source_id) DO UPDATE SET checked_at=excluded.checked_at,
          succeeded_at=COALESCE(excluded.succeeded_at, knowledge_feed_status.succeeded_at),
          error=excluded.error
      `,
        )
        .run(
          source.id,
          checkedAt,
          "items" in result ? checkedAt : null,
          "error" in result ? result.error : null,
        );
    });
  }

  recordAnswer(run: RunRecord, question: string): void {
    if (!run.output || !question.trim()) return;
    const cited = new Set(
      [...run.output.matchAll(/https?:\/\/[^\s<>()"“”[\]，。]+/g)]
        .map(([url]) => publicLink(url.replace(/[.,;]+$/, "")))
        .filter(Boolean),
    );
    if (!cited.size) return;
    const citations = this.db.sql
      .prepare(
        `
      SELECT evidence.value AS url, max(research_records.created_at) AS verified_at
      FROM research_records, json_each(research_records.urls) AS evidence
      WHERE run_id = ? AND conversation_key = ?
      GROUP BY evidence.value ORDER BY verified_at DESC
    `,
      )
      .all(run.id, run.conversationKey)
      .flatMap((row) => {
        const url = publicLink(String(row.url));
        return url && cited.has(url) ? [{ url, verifiedAt: String(row.verified_at) }] : [];
      })
      .slice(0, 8);
    if (!citations.length) return;
    this.db.sql
      .prepare("INSERT OR IGNORE INTO knowledge_answers VALUES (?, ?, ?, ?, ?, ?)")
      .run(
        run.id,
        run.conversationKey,
        question.trim().slice(0, 500),
        run.output.slice(0, 1600),
        JSON.stringify(citations),
        citations[0]!.verifiedAt,
      );
  }

  search(input: {
    query?: string | undefined;
    tag?: string | undefined;
    since?: string | undefined;
    kind?: "official" | "article" | "answer" | undefined;
    conversationKey?: string | undefined;
    limit?: number;
  }) {
    const query = input.query?.trim().normalize("NFKC").toLowerCase() ?? "";
    const terms = [
      ...new Set(
        [...segmenter.segment(query)]
          .filter(({ isWordLike }) => isWordLike)
          .map(({ segment, index }) => {
            const suffix = query.slice(index + segment.length);
            if (suffix.startsWith("#")) return `${segment}#`;
            if (suffix.startsWith("++")) return `${segment}++`;
            return segment;
          }),
      ),
    ].slice(0, 12);
    if (query && !terms.length) terms.push(query);
    const tag = input.tag?.trim().normalize("NFKC").toLowerCase() || null;
    const since = input.since ?? null;
    const mustMatch = terms
      .map(() => "knowledge_match(title || ' ' || summary || ' ' || aliases, ?) = 1")
      .join(" AND ");
    const titleScore = terms.map(() => "knowledge_match(title, ?)").join(" + ");
    const rows = this.db.sql
      .prepare(
        `
      WITH entries AS (
        SELECT url AS id, 'article' AS kind, source_name, title, summary, tags,
          published_at, indexed_at, json_array(json_object('url', url, 'verifiedAt', NULL)) AS citations,
          '' AS aliases, NULL AS tool_group
        FROM knowledge_articles
        UNION ALL
        SELECT answer.run_id, 'answer', NULL, answer.question, answer.summary, '[]',
          NULL, answer.indexed_at, answer.citations, '', NULL
        FROM knowledge_answers AS answer JOIN runs ON runs.id = answer.run_id
        WHERE answer.conversation_key = ? AND json_extract(runs.data, '$.state') = 'done'
          AND EXISTS (
            SELECT 1 FROM deliveries WHERE json_extract(data, '$.runId') = answer.run_id
          )
          AND NOT EXISTS (
            SELECT 1 FROM deliveries WHERE json_extract(data, '$.runId') = answer.run_id
              AND json_extract(data, '$.state') <> 'sent'
           )
        UNION ALL
        SELECT value ->> 'url', 'official', value ->> 'publisher', value ->> 'title',
          value ->> 'summary', value -> 'tags', NULL, NULL,
          json_array(json_object('url', value ->> 'url', 'verifiedAt', NULL)),
          (value ->> 'publisher') || ' ' || (value ->> 'aliases'), value ->> 'toolGroup'
        FROM json_each(?)
      )
      SELECT *, (${titleScore || "0"}) AS relevance FROM entries
      WHERE (? IS NULL OR kind = ?)
        AND (? IS NULL OR (CASE WHEN kind = 'article' THEN published_at ELSE indexed_at END) >= ?)
        AND (? IS NULL OR (kind <> 'official' AND knowledge_match(title || ' ' || summary, ?))
          OR EXISTS (SELECT 1 FROM json_each(tags) WHERE knowledge_match(value, ?) = 1))
      ${mustMatch ? `AND ${mustMatch}` : ""}
      ORDER BY relevance DESC, COALESCE(published_at, indexed_at) DESC LIMIT 100
    `,
      )
      .all(
        input.conversationKey ?? null,
        query || tag || input.kind === "official" ? officialKnowledge : "[]",
        ...terms,
        input.kind ?? null,
        input.kind ?? null,
        since,
        since,
        tag,
        tag,
        tag,
        ...terms,
      );
    const now = Date.now();
    return rows
      .map((row) => {
        const kind = row.kind as "article" | "answer" | "official";
        const indexedAt = row.indexed_at === null ? null : String(row.indexed_at);
        const publishedAt = row.published_at === null ? null : String(row.published_at);
        const evidenceDate = kind === "answer" ? indexedAt : publishedAt;
        const ageDays = evidenceDate ? Math.max(0, (now - Date.parse(evidenceDate)) / dayMs) : 0;
        const freshness =
          kind === "official"
            ? 1
            : evidenceDate
              ? 2 ** (-ageDays / (kind === "answer" ? 30 : 90))
              : 0;
        const rank = (1 + Number(row.relevance)) * (0.5 + 0.5 * freshness);
        return {
          rank,
          id: String(row.id),
          kind,
          title: String(row.title),
          summary: String(row.summary),
          sourceName: row.source_name === null ? null : String(row.source_name),
          tags: JSON.parse(String(row.tags)) as string[],
          citations: JSON.parse(String(row.citations)) as {
            url: string;
            verifiedAt: string | null;
          }[],
          publishedAt,
          indexedAt,
          ...(typeof row.tool_group === "string" ? { toolGroup: row.tool_group } : {}),
        };
      })
      .sort((a, b) => b.rank - a.rank)
      .slice(0, input.limit ?? 20)
      .map(({ rank: _, ...item }) => item);
  }
}
