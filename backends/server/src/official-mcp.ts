export const officialMcpServers = {
  avalonia: {
    url: "https://docs-mcp.avaloniaui.net/mcp",
    docsOrigin: "https://docs.avaloniaui.net",
    fixedArguments: { context: "general Avalonia documentation lookup" },
    tools: {
      search_avalonia_docs: {
        description: "搜索 Avalonia 官方指南、教程和 API 文档。只传公开技术关键词。",
        fingerprint: "cfcfa4cabd233f853793e5b664ddea1d61df5e43a8a5ff08e5704f0a04b647d3",
        required: ["query", "context"],
        properties: {
          query: { type: "string", minLength: 1 },
          max_results: { type: "number", minimum: 1, maximum: 20 },
          context: { type: "string" },
        },
      },
      lookup_avalonia_api: {
        description: "按类名、属性或方法查找 Avalonia API；未命中时改查官方文档。",
        fingerprint: "e62d62f1f6761bd27da5667ce4f7cda72b3ff422c3dd8428b335734d0872dbc9",
        required: ["type_name", "context"],
        properties: {
          type_name: { type: "string", minLength: 1 },
          context: { type: "string" },
        },
      },
    },
  },
} satisfies Record<string, OfficialMcpServer>;

export interface OfficialMcpServer {
  url: string;
  docsOrigin: string;
  fixedArguments: Readonly<Record<string, string | number | boolean>>;
  tools: Readonly<
    Record<
      string,
      {
        description: string;
        fingerprint: string;
        required: string[];
        properties: Record<string, unknown>;
      }
    >
  >;
}

export function officialMcpEvidence(
  preset: OfficialMcpServer,
  text: readonly string[],
  query: unknown,
) {
  const terms =
    typeof query === "string"
      ? query
          .toLowerCase()
          .split(/\s+/)
          .filter((term) => term.length > 3)
          .sort((a, b) => b.length - a.length)
      : [];
  return text
    .join("\n")
    .split(/\r?\n(?=### Result \d+: )/)
    .flatMap((section) => {
      const source = /^Source:\s+(https:\/\/[^\s]+)\s*$/m.exec(section);
      if (!source) return [];
      const url = URL.parse(source[1]!);
      if (!url || url.origin !== preset.docsOrigin || url.username || url.password) return [];
      const topic = /^### Result \d+: (.+)$/m.exec(section)?.[1] ?? "";
      const body = section.slice(0, source.index).replace(/\s+/g, " ").trim();
      const lowerBody = body.toLowerCase();
      const match = terms.map((term) => lowerBody.indexOf(term)).find((position) => position >= 0);
      const start = Math.max(0, (match ?? 0) - 130);
      return [{ url: url.href, title: topic, snippet: body.slice(start, start + 800) }];
    })
    .slice(0, 8);
}
