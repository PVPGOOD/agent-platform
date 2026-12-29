import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { CallToolResultSchema } from "@modelcontextprotocol/sdk/types.js";
import type { DockerSandboxClient, SandboxOptions } from "./docker-client.js";
import {
  sandboxCallGraphDescription,
  sandboxCallGraphInput,
  sandboxCallGraphName,
  sandboxRenderDiagramDescription,
  sandboxRenderDiagramInput,
  sandboxRenderDiagramName,
  sandboxCodeInspectDescription,
  sandboxCodeInspectInput,
  sandboxCodeInspectName,
  sandboxExtractArchiveName,
  sandboxExtractArchiveInput,
  sandboxExtractArchiveDescription,
  sandboxExecDescription,
  sandboxExecInput,
  sandboxExecName,
  sandboxExportFileDescription,
  sandboxExportFileInput,
  sandboxExportFileName,
  sandboxGitInsightsDescription,
  sandboxGitInsightsInput,
  sandboxGitInsightsName,
  sandboxGitPrDescription,
  sandboxGitPrInput,
  sandboxGitPrName,
  sandboxGitPrepareDescription,
  sandboxGitPrepareInput,
  sandboxGitPrepareName,
  sandboxGrepDescription,
  sandboxGrepInput,
  sandboxGrepName,
  sandboxHostExecDescription,
  sandboxHostExecInput,
  sandboxHostExecName,
  sandboxImportFileDescription,
  sandboxImportFileInput,
  sandboxImportFileName,
  sandboxPatchFileDescription,
  sandboxPatchFileInput,
  sandboxPatchFileName,
  sandboxReadFileDescription,
  sandboxReadFileInput,
  sandboxReadFileName,
  sandboxReadFilesDescription,
  sandboxReadFilesInput,
  sandboxReadFilesName,
  sandboxRepoTopologyDescription,
  sandboxRepoTopologyInput,
  sandboxRepoTopologyName,
  sandboxStatusDescription,
  sandboxStatusInput,
  sandboxStatusName,
  sandboxWriteFileDescription,
  sandboxWriteFileInput,
  sandboxWriteFileName,
  type SandboxToolName,
} from "./schemas.js";

export async function callSandboxMcp(
  client: DockerSandboxClient,
  options: SandboxOptions,
  name: SandboxToolName,
  rawArgs: unknown,
  signal?: AbortSignal,
  conversationKey?: string,
): Promise<unknown> {
  const server = new McpServer({ name: "builtin-sandbox", version: "1.0.0" });
  server.registerTool(
    sandboxExecName,
    { description: sandboxExecDescription, inputSchema: sandboxExecInput },
    async (args) => ({
      content: [{ type: "text", text: JSON.stringify(await client.exec(args, options, signal)) }],
    }),
  );
  server.registerTool(
    sandboxHostExecName,
    { description: sandboxHostExecDescription, inputSchema: sandboxHostExecInput },
    async (args) => ({
      content: [
        { type: "text", text: JSON.stringify(await client.hostExec(args, options, signal)) },
      ],
    }),
  );
  server.registerTool(
    sandboxStatusName,
    { description: sandboxStatusDescription, inputSchema: sandboxStatusInput },
    async () => ({
      content: [{ type: "text", text: JSON.stringify(await client.status(options, signal)) }],
    }),
  );
  server.registerTool(
    sandboxExtractArchiveName,
    { description: sandboxExtractArchiveDescription, inputSchema: sandboxExtractArchiveInput },
    async (args) => ({
      content: [
        { type: "text", text: JSON.stringify(await client.extractArchive(args, options, signal)) },
      ],
    }),
  );
  server.registerTool(
    sandboxGrepName,
    { description: sandboxGrepDescription, inputSchema: sandboxGrepInput },
    async (args) => ({
      content: [{ type: "text", text: JSON.stringify(await client.grep(args, options, signal)) }],
    }),
  );
  server.registerTool(
    sandboxReadFileName,
    { description: sandboxReadFileDescription, inputSchema: sandboxReadFileInput },
    async (args) => ({
      content: [
        { type: "text", text: JSON.stringify(await client.readFile(args, options, signal)) },
      ],
    }),
  );
  server.registerTool(
    sandboxReadFilesName,
    { description: sandboxReadFilesDescription, inputSchema: sandboxReadFilesInput },
    async (args) => ({
      content: [
        { type: "text", text: JSON.stringify(await client.readFiles(args, options, signal)) },
      ],
    }),
  );
  server.registerTool(
    sandboxWriteFileName,
    { description: sandboxWriteFileDescription, inputSchema: sandboxWriteFileInput },
    async (args) => ({
      content: [
        { type: "text", text: JSON.stringify(await client.writeFile(args, options, signal)) },
      ],
    }),
  );
  server.registerTool(
    sandboxPatchFileName,
    { description: sandboxPatchFileDescription, inputSchema: sandboxPatchFileInput },
    async (args) => ({
      content: [
        { type: "text", text: JSON.stringify(await client.patchFile(args, options, signal)) },
      ],
    }),
  );
  server.registerTool(
    sandboxImportFileName,
    { description: sandboxImportFileDescription, inputSchema: sandboxImportFileInput },
    async (args) => ({
      content: [
        { type: "text", text: JSON.stringify(await client.importFile(args, options, signal)) },
      ],
    }),
  );
  server.registerTool(
    sandboxExportFileName,
    { description: sandboxExportFileDescription, inputSchema: sandboxExportFileInput },
    async (args) => ({
      content: [
        {
          type: "text",
          text: JSON.stringify(
            await client.exportFile(args, options, signal, fetch, conversationKey),
          ),
        },
      ],
    }),
  );
  server.registerTool(
    sandboxRepoTopologyName,
    { description: sandboxRepoTopologyDescription, inputSchema: sandboxRepoTopologyInput },
    async (args) => ({
      content: [
        { type: "text", text: JSON.stringify(await client.repoTopology(args, options, signal)) },
      ],
    }),
  );
  server.registerTool(
    sandboxCallGraphName,
    { description: sandboxCallGraphDescription, inputSchema: sandboxCallGraphInput },
    async (args) => ({
      content: [
        { type: "text", text: JSON.stringify(await client.callGraph(args, options, signal)) },
      ],
    }),
  );
  server.registerTool(
    sandboxRenderDiagramName,
    { description: sandboxRenderDiagramDescription, inputSchema: sandboxRenderDiagramInput },
    async (args) => ({
      content: [
        { type: "text", text: JSON.stringify(await client.renderDiagram(args, options, signal)) },
      ],
    }),
  );
  server.registerTool(
    sandboxCodeInspectName,
    { description: sandboxCodeInspectDescription, inputSchema: sandboxCodeInspectInput },
    async (args) => ({
      content: [
        { type: "text", text: JSON.stringify(await client.codeInspect(args, options, signal)) },
      ],
    }),
  );
  server.registerTool(
    sandboxGitInsightsName,
    { description: sandboxGitInsightsDescription, inputSchema: sandboxGitInsightsInput },
    async (args) => ({
      content: [
        { type: "text", text: JSON.stringify(await client.gitInsights(args, options, signal)) },
      ],
    }),
  );
  server.registerTool(
    sandboxGitPrepareName,
    { description: sandboxGitPrepareDescription, inputSchema: sandboxGitPrepareInput },
    async (args) => ({
      content: [
        { type: "text", text: JSON.stringify(await client.gitPrepare(args, options, signal)) },
      ],
    }),
  );
  server.registerTool(
    sandboxGitPrName,
    { description: sandboxGitPrDescription, inputSchema: sandboxGitPrInput },
    async (args) => ({
      content: [
        { type: "text", text: JSON.stringify(await client.gitPushAndPr(args, options, signal)) },
      ],
    }),
  );

  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const mcpClient = new Client({ name: "agent-platform-sandbox-client", version: "1.0.0" });
  await server.connect(serverTransport);
  await mcpClient.connect(clientTransport);
  try {
    const result = await mcpClient.callTool(
      { name, arguments: (rawArgs ?? {}) as Record<string, unknown> },
      CallToolResultSchema,
      signal ? { signal } : undefined,
    );
    const text = (result.content as { type: string; text?: string }[])
      .filter((item) => item.type === "text" && typeof item.text === "string")
      .map((item) => item.text!)
      .join("\n");
    if (result.isError) throw new Error(text || "沙箱 MCP 调用失败");
    return JSON.parse(text);
  } finally {
    await Promise.allSettled([mcpClient.close(), server.close()]);
  }
}
