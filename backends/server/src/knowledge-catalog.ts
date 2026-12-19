import { knowledgeSources } from "./knowledge-sources.js";

const catalogUrl = "https://raw.githubusercontent.com/fuxiaoai/tidings-rss/HEAD/data/feeds.json";
const pack = process.argv[2] ?? "top200";
const response = await fetch(catalogUrl, {
  signal: AbortSignal.timeout(15_000),
  redirect: "error",
});
if (!response.ok) throw new Error(`Tidings catalog returned HTTP ${response.status}`);
const catalog = (await response.json()) as {
  modified_at: string;
  feeds: {
    title: string;
    feed_url: string;
    category: string;
    kind: string;
    language: string;
    packs: string[];
    validated_at: string;
  }[];
};
if (!Array.isArray(catalog.feeds) || !catalog.feeds.some(({ packs }) => packs.includes(pack)))
  throw new Error(`Unknown or unavailable Tidings pack: ${pack}`);
const normalize = (url: URL) => `${url.origin}${url.pathname.replace(/\/$/, "")}${url.search}`;
const enabled = new Set(knowledgeSources.map(([, , url]) => normalize(new URL(url))));
const seen = new Set<string>();
const candidates = catalog.feeds.flatMap((item) => {
  if (item.kind !== "article" || !item.packs.includes(pack)) return [];
  const url = URL.parse(item.feed_url);
  if (!url || url.protocol !== "https:" || url.username || url.password) return [];
  const key = normalize(url);
  if (seen.has(key)) return [];
  seen.add(key);
  return [
    {
      title: item.title,
      url: url.href,
      category: item.category,
      language: item.language,
      tags: [item.category, ...item.packs.filter((name) => name !== "all" && name !== pack)],
      validatedAt: item.validated_at,
      alreadyEnabled: enabled.has(key),
    },
  ];
});
console.log(JSON.stringify({ pack, catalogUpdatedAt: catalog.modified_at, candidates }, null, 2));
