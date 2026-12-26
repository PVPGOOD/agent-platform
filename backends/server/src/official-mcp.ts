import { readFileSync } from "node:fs";
import { z } from "zod";

const httpsUrlSchema = z
  .url()
  .max(512)
  .refine((raw) => {
    const url = new URL(raw);
    return url.protocol === "https:" && !url.username && !url.password && !url.search && !url.hash;
  }, "Official MCP URL must be HTTPS without credentials, query, or hash");

const officialMcpToolSchema = z.strictObject({
  description: z.string().min(1).max(1024),
  fingerprint: z.string().regex(/^[a-f0-9]{64}$/),
  required: z.array(z.string().min(1).max(48)).max(16),
  properties: z.record(z.string().min(1).max(48), z.record(z.string(), z.unknown())),
});

export const officialMcpServerSchema = z
  .strictObject({
    url: httpsUrlSchema,
    docsOrigin: httpsUrlSchema,
    fixedArguments: z.record(
      z.string().min(1).max(48),
      z.union([z.string(), z.number(), z.boolean()]),
    ),
    tools: z.record(z.string().min(1).max(64), officialMcpToolSchema),
  })
  .refine((server) =>
    Object.values(server.tools).every((tool) =>
      tool.required.every((field) => Object.hasOwn(tool.properties, field)),
    ),
  );

export const officialMcpCatalogSchema = z.strictObject({
  schemaVersion: z.literal(1),
  servers: z.record(z.string().regex(/^[a-z][a-z0-9_-]{0,31}$/), officialMcpServerSchema),
});

/** Default bundled official presets (empty: canonical presets live in agent-platform-extensions/mcp/catalog.json). */
export const officialMcpServers: Record<string, OfficialMcpServer> = {};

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

export function parseOfficialMcpCatalog(raw: unknown): Record<string, OfficialMcpServer> {
  const parsed = officialMcpCatalogSchema.parse(raw);
  return parsed.servers;
}

export function loadOfficialMcpCatalogFile(filePath: string): Record<string, OfficialMcpServer> {
  const text = readFileSync(filePath, "utf8");
  return parseOfficialMcpCatalog(JSON.parse(text));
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
