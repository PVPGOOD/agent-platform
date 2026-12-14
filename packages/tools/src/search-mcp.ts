import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { CallToolResultSchema } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";

export const webSearchName = "web_search";
export const webSearchDescription =
  "并行搜索 Exa 与 Tavily。仅用于查找未知来源、新闻动态或开放性检索；若用户已明确给出具体 GitHub 仓库（owner/repo）或具体网页 URL，不要先调用 web_search，直接调用对应的 GitHub、容器沙箱或网页抓取工具。有明确时间窗口时用日期参数，不要传会话资料或密钥。";
const date = z.iso.date();
export const searchInput = z
  .strictObject({
    query: z.string().trim().min(2).max(400).describe("公开检索词"),
    topic: z
      .enum(["general", "news", "finance", "publication"])
      .optional()
      .describe("内容类型：通用、新闻、财经、学术出版物"),
    startDate: date.optional().describe("最早发布日期 YYYY-MM-DD（UTC，含当天）"),
    endDate: date.optional().describe("最晚发布日期 YYYY-MM-DD（UTC，含当天）"),
    domains: z
      .array(
        z
          .string()
          .toLowerCase()
          .max(100)
          .regex(/^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z][a-z0-9-]*$/),
      )
      .max(5)
      .optional()
      .describe("仅限这些公开来源域名及其子域名，不传 URL"),
  })
  .refine(
    ({ startDate, endDate }) => !startDate || !endDate || startDate <= endDate,
    "开始日期不能晚于结束日期",
  );
export const searchInputSchema = z.toJSONSchema(searchInput, { io: "input" });
export type SearchInput = z.infer<typeof searchInput>;
export type SearchProvider = "exa" | "tavily";
export type SearchHealth = "ok" | "auth" | "limited" | "unavailable";
type Hit = { title: string; url: string; snippet: string; publishedAt: string | null };
type ProviderResult = { status: SearchHealth; hits: Hit[] };
type Keys = Partial<Record<SearchProvider, string | readonly string[]>>;
const providers = ["exa", "tavily"] as const;
const hitSchema = z.object({
  url: z.string().max(1500),
  title: z.string().nullish(),
  highlights: z.array(z.string()).nullish(),
  content: z.string().nullish(),
  publishedDate: z.string().nullish(),
  published_date: z.string().nullish(),
});
const responseSchema = z.object({ results: z.array(z.unknown()) });

export class HybridSearch {
  constructor(private readonly request: typeof fetch = fetch) {}

  async provider(
    id: SearchProvider,
    key: string,
    input: SearchInput,
    limit: number,
    signal?: AbortSignal,
  ): Promise<ProviderResult> {
    const deadline = AbortSignal.timeout(6_000);
    const { query, topic, startDate, endDate, domains } = input;
    const options =
      id === "exa"
        ? {
            query,
            type: "auto",
            numResults: limit,
            contents: { highlights: true },
            ...(topic === "news" || topic === "publication" ? { category: topic } : {}),
            ...(startDate ? { startPublishedDate: `${startDate}T00:00:00.000Z` } : {}),
            ...(endDate ? { endPublishedDate: `${endDate}T23:59:59.999Z` } : {}),
            ...(domains?.length ? { includeDomains: domains } : {}),
          }
        : {
            query,
            search_depth: "basic",
            max_results: limit,
            include_answer: false,
            include_published_date: true,
            ...(topic === "news" || topic === "finance" ? { topic } : {}),
            ...(startDate ? { start_date: startDate } : {}),
            ...(endDate ? { end_date: endDate } : {}),
            ...(domains?.length ? { include_domains: domains } : {}),
          };
    try {
      const response = await this.request(
        id === "exa" ? "https://api.exa.ai/search" : "https://api.tavily.com/search",
        {
          method: "POST",
          redirect: "error",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${key}` },
          body: JSON.stringify(options),
          signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
        },
      );
      if (!response.ok) {
        await response.body?.cancel();
        return {
          status: [401, 403].includes(response.status)
            ? "auth"
            : [402, 429, 432, 433].includes(response.status)
              ? "limited"
              : "unavailable",
          hits: [],
        };
      }
      if (!response.body) return { status: "unavailable", hits: [] };
      const chunks: Uint8Array[] = [];
      let bytes = 0;
      for await (const chunk of response.body) {
        bytes += chunk.length;
        if (bytes > 256_000) throw new Error("Search response too large");
        chunks.push(chunk);
      }
      const data = responseSchema.parse(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      const hits = data.results.slice(0, limit).flatMap((raw): Hit[] => {
        const hit = hitSchema.safeParse(raw);
        if (!hit.success || !URL.canParse(hit.data.url)) return [];
        const url = new URL(hit.data.url);
        if (!["https:", "http:"].includes(url.protocol) || url.username || url.password) return [];
        if (
          domains?.length &&
          !domains.some((domain) => url.hostname === domain || url.hostname.endsWith(`.${domain}`))
        )
          return [];
        const rawDate = hit.data.publishedDate ?? hit.data.published_date;
        const timestamp = rawDate ? Date.parse(rawDate) : NaN;
        const publishedAt = Number.isFinite(timestamp)
          ? new Date(timestamp).toISOString().slice(0, 10)
          : null;
        if (
          publishedAt &&
          ((startDate && publishedAt < startDate) || (endDate && publishedAt > endDate))
        )
          return [];
        url.hash = "";
        for (const param of [...url.searchParams.keys()])
          if (/^(utm_.+|gclid|fbclid)$/i.test(param)) url.searchParams.delete(param);
        url.searchParams.sort();
        if (url.pathname !== "/") url.pathname = url.pathname.replace(/\/+$/, "");
        return [
          {
            url: url.href,
            title: (hit.data.title || url.hostname).slice(0, 160),
            snippet: (hit.data.highlights?.join(" ") ?? hit.data.content ?? "").slice(0, 280),
            publishedAt,
          },
        ];
      });
      return { status: "ok", hits };
    } catch {
      signal?.throwIfAborted();
      return { status: "unavailable", hits: [] };
    }
  }

  async search(input: SearchInput, keys: Keys, signal: AbortSignal) {
    const responses = await Promise.all(
      providers.map(async (id) => {
        const configured = keys[id];
        const candidates = typeof configured === "string" ? [configured] : (configured ?? []);
        let result: ProviderResult | null = null;
        for (const key of candidates.slice(0, 2)) {
          signal.throwIfAborted();
          result = await this.provider(id, key, input, 5, signal);
          if (result.status !== "auth" && result.status !== "limited") break;
        }
        return result;
      }),
    );
    signal.throwIfAborted();
    if (!responses.some((entry) => entry?.status === "ok"))
      throw new Error("Search providers unavailable");
    const hits = new Map<string, Hit & { providers: SearchProvider[]; score: number }>();
    responses.forEach((entry, index) =>
      entry?.hits.forEach((hit, rank) => {
        const id = providers[index]!;
        const existing = hits.get(hit.url);
        if (existing?.providers.includes(id)) return;
        if (existing) {
          existing.providers.push(id);
          existing.score += 1 / (rank + 4);
          existing.snippet ||= hit.snippet;
          existing.publishedAt ??= hit.publishedAt;
        } else hits.set(hit.url, { ...hit, providers: [id], score: 1 / (rank + 4) });
      }),
    );
    return {
      untrusted: true,
      retrievedAt: new Date().toISOString(),
      filters: {
        topic: input.topic ?? "general",
        startDate: input.startDate ?? null,
        endDate: input.endDate ?? null,
        domains: input.domains ?? [],
      },
      sources: [...hits.values()]
        .sort((a, b) => {
          if (input.startDate || input.endDate || input.topic === "news") {
            const freshness = (hit: Hit) => {
              if (!hit.publishedAt) return -0.2;
              const age = Math.max(
                0,
                (Date.parse(input.endDate ?? new Date().toISOString()) -
                  Date.parse(hit.publishedAt)) /
                  86_400_000,
              );
              return 0.12 / (1 + age / 14);
            };
            return b.score + freshness(b) - a.score - freshness(a);
          }
          return b.score - a.score;
        })
        .slice(0, 6)
        .map(({ score: _, ...hit }) => hit),
      providers: Object.fromEntries(
        providers.map((id, index) => [id, responses[index]?.status ?? "not_configured"]),
      ),
    };
  }
}

// Use MCP in-process; do not expose a separate HTTP listener or bypass ToolRegistry.
export async function callSearchMcp(
  search: HybridSearch,
  keys: Keys,
  input: SearchInput,
  signal: AbortSignal,
) {
  const server = new McpServer({ name: "hybrid-web-search", version: "1.0.0" });
  const client = new Client({ name: "agent-platform", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  server.registerTool(
    webSearchName,
    {
      description: webSearchDescription,
      inputSchema: searchInput,
      annotations: { readOnlyHint: true },
    },
    async (args, extra) => ({
      content: [
        {
          type: "text",
          text: JSON.stringify(
            await search.search(
              searchInput.parse(args),
              keys,
              AbortSignal.any([signal, extra.signal]),
            ),
          ),
        },
      ],
    }),
  );
  try {
    await server.connect(serverTransport);
    await client.connect(clientTransport, { signal });
    const result = await client.request(
      { method: "tools/call", params: { name: webSearchName, arguments: input } },
      CallToolResultSchema,
      { signal },
    );
    if (result.isError) throw new Error("混合搜索失败，请检查供应商健康状态");
    return {
      source: "hybrid-web-search",
      untrusted: true,
      text: result.content.flatMap((entry) => (entry.type === "text" ? [entry.text] : [])),
    };
  } finally {
    await client.close();
    await server.close();
  }
}
