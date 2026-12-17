import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { CallToolResultSchema } from "@modelcontextprotocol/sdk/types.js";
import {
  githubGetCommitDescription,
  githubGetCommitInput,
  githubGetCommitName,
  githubGetFileContentsDescription,
  githubGetFileContentsInput,
  githubGetFileContentsName,
  githubGetIssueDescription,
  githubGetIssueInput,
  githubGetIssueName,
  githubGetPullRequestDescription,
  githubGetPullRequestInput,
  githubGetPullRequestName,
  githubListBranchesDescription,
  githubListBranchesInput,
  githubListBranchesName,
  githubListIssuesDescription,
  githubListIssuesInput,
  githubListIssuesName,
  githubListPullRequestsDescription,
  githubListPullRequestsInput,
  githubListPullRequestsName,
  githubListReleasesDescription,
  githubListReleasesInput,
  githubListReleasesName,
  githubListReposDescription,
  githubListReposInput,
  githubListReposName,
  githubListWorkflowRunsDescription,
  githubListWorkflowRunsInput,
  githubListWorkflowRunsName,
  githubListWorkflowsDescription,
  githubListWorkflowsInput,
  githubListWorkflowsName,
  githubRepoCommitsDescription,
  githubRepoCommitsInput,
  githubRepoCommitsName,
  githubRepoDigestDescription,
  githubRepoDigestInput,
  githubRepoDigestName,
  githubRepoInfoDescription,
  githubRepoInfoInput,
  githubRepoInfoName,
  githubSearchCodeDescription,
  githubSearchCodeInput,
  githubSearchCodeName,
  githubSearchRepositoriesDescription,
  githubSearchRepositoriesInput,
  githubSearchRepositoriesName,
  type GitHubToolName,
} from "./schemas.js";
import type { GitHubClient } from "./collab.js";

function wrapJson(data: unknown) {
  return { content: [{ type: "text" as const, text: JSON.stringify(data) }] };
}

export async function callGitHubMcp(
  client: GitHubClient,
  token: string | undefined,
  name: GitHubToolName,
  rawArgs: unknown,
  signal?: AbortSignal,
): Promise<unknown> {
  const server = new McpServer({ name: "builtin-github", version: "2.0.0" });

  server.registerTool(
    githubListReposName,
    { description: githubListReposDescription, inputSchema: githubListReposInput },
    async (args) => wrapJson(await client.listRepos(args, token, signal)),
  );
  server.registerTool(
    githubRepoInfoName,
    { description: githubRepoInfoDescription, inputSchema: githubRepoInfoInput },
    async (args) => wrapJson(await client.repoInfo(args, token, signal)),
  );
  server.registerTool(
    githubRepoDigestName,
    { description: githubRepoDigestDescription, inputSchema: githubRepoDigestInput },
    async (args) => wrapJson(await client.repoDigest(args, token, signal)),
  );
  server.registerTool(
    githubGetFileContentsName,
    { description: githubGetFileContentsDescription, inputSchema: githubGetFileContentsInput },
    async (args) => wrapJson(await client.getFileContents(args, token, signal)),
  );
  server.registerTool(
    githubListBranchesName,
    { description: githubListBranchesDescription, inputSchema: githubListBranchesInput },
    async (args) => wrapJson(await client.listBranches(args, token, signal)),
  );
  server.registerTool(
    githubRepoCommitsName,
    { description: githubRepoCommitsDescription, inputSchema: githubRepoCommitsInput },
    async (args) => wrapJson(await client.repoCommits(args, token, signal)),
  );
  server.registerTool(
    githubGetCommitName,
    { description: githubGetCommitDescription, inputSchema: githubGetCommitInput },
    async (args) => wrapJson(await client.getCommit(args, token, signal)),
  );
  server.registerTool(
    githubListReleasesName,
    { description: githubListReleasesDescription, inputSchema: githubListReleasesInput },
    async (args) => wrapJson(await client.listReleases(args, token, signal)),
  );
  server.registerTool(
    githubSearchRepositoriesName,
    {
      description: githubSearchRepositoriesDescription,
      inputSchema: githubSearchRepositoriesInput,
    },
    async (args) => wrapJson(await client.searchRepositories(args, token, signal)),
  );
  server.registerTool(
    githubSearchCodeName,
    { description: githubSearchCodeDescription, inputSchema: githubSearchCodeInput },
    async (args) => wrapJson(await client.searchCode(args, token, signal)),
  );
  server.registerTool(
    githubListIssuesName,
    { description: githubListIssuesDescription, inputSchema: githubListIssuesInput },
    async (args) => wrapJson(await client.listIssues(args, token, signal)),
  );
  server.registerTool(
    githubGetIssueName,
    { description: githubGetIssueDescription, inputSchema: githubGetIssueInput },
    async (args) => wrapJson(await client.getIssue(args, token, signal)),
  );
  server.registerTool(
    githubListPullRequestsName,
    { description: githubListPullRequestsDescription, inputSchema: githubListPullRequestsInput },
    async (args) => wrapJson(await client.listPullRequests(args, token, signal)),
  );
  server.registerTool(
    githubGetPullRequestName,
    { description: githubGetPullRequestDescription, inputSchema: githubGetPullRequestInput },
    async (args) => wrapJson(await client.getPullRequest(args, token, signal)),
  );
  server.registerTool(
    githubListWorkflowsName,
    { description: githubListWorkflowsDescription, inputSchema: githubListWorkflowsInput },
    async (args) => wrapJson(await client.listWorkflows(args, token, signal)),
  );
  server.registerTool(
    githubListWorkflowRunsName,
    { description: githubListWorkflowRunsDescription, inputSchema: githubListWorkflowRunsInput },
    async (args) => wrapJson(await client.listWorkflowRuns(args, token, signal)),
  );

  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const mcpClient = new Client({ name: "agent-platform-github-client", version: "2.0.0" });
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
    if (result.isError) throw new Error(text || "GitHub MCP 调用失败");
    return JSON.parse(text);
  } finally {
    await Promise.allSettled([mcpClient.close(), server.close()]);
  }
}
