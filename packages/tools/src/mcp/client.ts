import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { CallToolResultSchema, ListToolsResultSchema } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";

const maxResponseBytes = 2 * 1024 * 1024;
const timeout = 10_000;
const key = z.string().regex(/^[A-Za-z][A-Za-z0-9_]{0,47}$/);
const field = z
  .object({
    type: z.enum(["string", "number", "integer", "boolean"]),
    description: z.string().max(2_048).optional(),
    title: z.string().max(100).optional(),
    minLength: z.number().int().min(0).max(512).optional(),
    maxLength: z.number().int().min(0).max(512).optional(),
    minimum: z.number().optional(),
    maximum: z.number().optional(),
    default: z.union([z.string().max(512), z.number(), z.boolean()]).optional(),
  })
  .strict();
const inputSchema = z
  .object({
    type: z.literal("object"),
    properties: z.record(key, field).default({}),
    required: z.array(key).max(16).default([]),
    additionalProperties: z.boolean().optional(),
    $schema: z
      .enum([
        "https://json-schema.org/draft/2020-12/schema",
        "http://json-schema.org/draft-07/schema#",
      ])
      .optional(),
    description: z.string().max(500).optional(),
  })
  .strict()
  .refine(
    ({ properties, required }) =>
      Object.keys(properties).length <= 16 &&
      required.every((name) => Object.hasOwn(properties, name)),
  );

export function projectMcpInput(
  raw: unknown,
  allowed: readonly string[],
  fixed: Readonly<Record<string, string | number | boolean>> = {},
) {
  const schema = inputSchema.parse(raw);
  const fixedNames = Object.keys(fixed);
  const names = new Set(allowed);
  const sentNames = new Set([...allowed, ...fixedNames]);
  if (
    sentNames.size !== allowed.length + fixedNames.length ||
    [...sentNames].some((name) => !Object.hasOwn(schema.properties, name)) ||
    schema.required.some((name) => !sentNames.has(name))
  )
    throw new Error("MCP 参数白名单无效");
  const shape = Object.fromEntries(
    [...sentNames].map((name) => {
      const rule = schema.properties[name]!;
      let parser: z.ZodType;
      if (rule.type === "string")
        parser = z
          .string()
          .min(rule.minLength ?? 0)
          .max(rule.maxLength ?? 512);
      else if (rule.type === "boolean") parser = z.boolean();
      else {
        let number = rule.type === "integer" ? z.number().int() : z.number();
        if (rule.minimum !== undefined) number = number.min(rule.minimum);
        if (rule.maximum !== undefined) number = number.max(rule.maximum);
        parser = number;
      }
      if (Object.hasOwn(fixed, name)) parser.parse(fixed[name]);
      if (names.has(name) && rule.description) parser = parser.describe(rule.description);
      return [name, schema.required.includes(name) ? parser : parser.optional()];
    }),
  );
  const parser = z.strictObject(
    Object.fromEntries(Object.entries(shape).filter(([name]) => names.has(name))),
  );
  const { $schema: _, ...modelSchema } = z.toJSONSchema(parser, { io: "input" });
  return { modelSchema, parse: (input: unknown) => parser.parse(input), fixed };
}

export function canImportMcpInput(raw: unknown): boolean {
  return inputSchema.safeParse(raw).success;
}

async function withClient<T>(
  endpoint: URL,
  parentSignal: AbortSignal | undefined,
  run: (client: Client, signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const deadline = AbortSignal.timeout(timeout);
  const signal = parentSignal ? AbortSignal.any([deadline, parentSignal]) : deadline;
  const client = new Client({ name: "agent-platform", version: "1.0.0" });
  const transport = new StreamableHTTPClientTransport(endpoint, {
    fetch: async (input, options) => {
      const requestUrl = new URL(input instanceof Request ? input.url : input);
      if (requestUrl.href !== endpoint.href) throw new Error("MCP endpoint changed");
      const response = await fetch(input, {
        ...options,
        redirect: "error",
        signal: options?.signal ? AbortSignal.any([signal, options.signal]) : signal,
      });
      if (!response.body) return response;
      let size = 0;
      return new Response(
        response.body.pipeThrough(
          new TransformStream<Uint8Array, Uint8Array>({
            transform(chunk, controller) {
              size += chunk.byteLength;
              if (size > maxResponseBytes) throw new Error("MCP response too large");
              controller.enqueue(chunk);
            },
          }),
        ),
        { headers: response.headers, status: response.status, statusText: response.statusText },
      );
    },
  });
  try {
    await client.connect(transport, { signal });
    return await run(client, signal);
  } finally {
    if (transport.sessionId) await transport.terminateSession().catch(() => undefined);
    await client.close();
  }
}

async function list(client: Client, signal: AbortSignal) {
  const tools: z.infer<typeof ListToolsResultSchema>["tools"] = [];
  const cursors = new Set<string>();
  let cursor: string | undefined;
  do {
    // Read metadata without compiling untrusted output schemas.
    const page = await client.request(
      { method: "tools/list", params: cursor ? { cursor } : {} },
      ListToolsResultSchema,
      { signal },
    );
    tools.push(...page.tools);
    cursor = page.nextCursor;
    if (tools.length > 64 || (cursor && (cursors.size >= 7 || cursors.has(cursor))))
      throw new Error("MCP catalog exceeds limits");
    if (cursor) cursors.add(cursor);
  } while (cursor);
  if (new Set(tools.map(({ name }) => name)).size !== tools.length)
    throw new Error("Duplicate MCP tool name");
  return tools;
}

export type RemoteMcpTool = Awaited<ReturnType<typeof list>>[number];

export function discoverMcpTools(endpoint: URL) {
  return withClient(endpoint, undefined, list);
}

export function invokeMcpTool(
  endpoint: URL,
  name: string,
  args: Record<string, unknown>,
  signal: AbortSignal,
  verify: (tool: RemoteMcpTool | undefined) => void,
) {
  return withClient(endpoint, signal, async (client, callSignal) => {
    const current = (await list(client, callSignal)).find((tool) => tool.name === name);
    verify(current);
    callSignal.throwIfAborted();
    const result = await client.request(
      { method: "tools/call", params: { name, arguments: args } },
      CallToolResultSchema,
      { signal: callSignal },
    );
    if (result.isError) throw new Error("MCP tool returned an error");
    const text = result.content.flatMap((item) => (item.type === "text" ? [item.text] : []));
    if (text.length === 0) throw new Error("MCP tool returned empty text result");
    return { source: "mcp", untrusted: true, text };
  });
}
