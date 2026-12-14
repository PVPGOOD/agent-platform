import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { CallToolResultSchema } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";

const ownerSlug = z
  .string()
  .trim()
  .min(1)
  .max(100)
  .regex(/^[A-Za-z0-9_.-]+$/, "必须是合法的 GitHub 组织/用户名");
const repoSlug = z
  .string()
  .trim()
  .min(1)
  .max(120)
  .regex(/^[A-Za-z0-9_.-]+$/, "必须是合法的 GitHub 仓库名");

export const githubListReposName = "github_list_repos";
export const githubListReposDescription =
  "列出指定 GitHub 组织或用户下的公开仓库列表（含仓库名、简介、语言、最近推送时间与链接）。";
export const githubListReposInput = z.strictObject({
  owner: ownerSlug.describe("GitHub 组织名或用户名，例如 ShirokaProject"),
  type: z.enum(["auto", "org", "user"]).optional().describe("默认 auto，先按组织查再回退个人"),
  limit: z.number().int().min(1).max(100).optional().describe("返回仓库数量上限，默认 50"),
});
export const githubListReposSchema = z.toJSONSchema(githubListReposInput, { io: "input" });

export const githubRepoInfoName = "github_repo_info";
export const githubRepoInfoDescription =
  "获取指定 GitHub 仓库的详细信息、语言分布与 README 内容摘要。";
export const githubRepoInfoInput = z.strictObject({
  owner: ownerSlug.describe("GitHub 组织名或用户名"),
  repo: repoSlug.describe("仓库名，例如 ShiroBot"),
  includeReadme: z.boolean().optional().describe("是否抓取 README，默认 true"),
});
export const githubRepoInfoSchema = z.toJSONSchema(githubRepoInfoInput, { io: "input" });

export const githubRepoCommitsName = "github_repo_commits";
export const githubRepoCommitsDescription =
  "分页拉取指定 GitHub 仓库的 commit 记录（支持翻页，单次硬上限 500 条），并返回精确的提交者统计、最近提交时间与提交频率汇总。";
export const githubRepoCommitsInput = z.strictObject({
  owner: ownerSlug.describe("GitHub 组织名或用户名"),
  repo: repoSlug.describe("仓库名"),
  branch: z.string().trim().min(1).max(120).optional().describe("分支名或 SHA，默认使用默认分支"),
  since: z.string().trim().min(10).max(30).optional().describe("起始时间（YYYY-MM-DD 或 ISO8601）"),
  until: z.string().trim().min(10).max(30).optional().describe("结束时间（YYYY-MM-DD 或 ISO8601）"),
  maxCommits: z
    .number()
    .int()
    .min(1)
    .max(500)
    .optional()
    .describe("最多拉取的 commit 条数（硬上限 500），默认 100"),
});
export const githubRepoCommitsSchema = z.toJSONSchema(githubRepoCommitsInput, { io: "input" });

export const githubToolNames = [
  githubListReposName,
  githubRepoInfoName,
  githubRepoCommitsName,
] as const;
export type GitHubToolName = (typeof githubToolNames)[number];

export interface GitHubRateStatus {
  status: "ok" | "auth" | "limited" | "unavailable";
  authenticated: boolean;
  remaining: number | null;
  limit: number | null;
  resetAt: string | null;
}

const API_BASE = "https://api.github.com";

function normalizeIso(value: string | undefined, endOfDay = false): string | undefined {
  if (!value) return undefined;
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    return `${value}T${endOfDay ? "23:59:59Z" : "00:00:00Z"}`;
  }
  return value;
}

export class GitHubClient {
  constructor(private readonly request: typeof fetch = fetch) {}

  private headers(token?: string): Record<string, string> {
    return {
      accept: "application/vnd.github+json",
      "user-agent": "agent-platform-github-mcp",
      "x-github-api-version": "2022-11-28",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    };
  }

  private async getJson<T>(
    path: string,
    token?: string,
    signal?: AbortSignal,
  ): Promise<{ ok: true; data: T } | { ok: false; status: number; message: string }> {
    const deadline = AbortSignal.timeout(12_000);
    const merged = signal ? AbortSignal.any([signal, deadline]) : deadline;
    const response = await this.request(`${API_BASE}${path}`, {
      method: "GET",
      headers: this.headers(token),
      signal: merged,
    });
    if (!response.ok) {
      const remaining = response.headers.get("x-ratelimit-remaining");
      if (response.status === 403 && remaining === "0") {
        return {
          ok: false,
          status: 403,
          message: token
            ? "GitHub API 额度已耗尽，请稍后再试"
            : "GitHub 匿名 API 额度已耗尽（60次/小时），请在「工具与 MCP → GitHub」配置 Token",
        };
      }
      if (response.status === 401) {
        return { ok: false, status: 401, message: "GitHub Token 无效或已过期" };
      }
      if (response.status === 404) {
        return { ok: false, status: 404, message: "未找到对应的 GitHub 组织、用户或仓库" };
      }
      return {
        ok: false,
        status: response.status,
        message: `GitHub API 返回 HTTP ${response.status}`,
      };
    }
    return { ok: true, data: (await response.json()) as T };
  }

  async checkRateLimit(token?: string, signal?: AbortSignal): Promise<GitHubRateStatus> {
    try {
      const res = await this.getJson<{
        resources?: { core?: { limit?: number; remaining?: number; reset?: number } };
      }>("/rate_limit", token, signal);
      if (!res.ok) {
        return {
          status: res.status === 401 ? "auth" : res.status === 403 ? "limited" : "unavailable",
          authenticated: Boolean(token),
          remaining: null,
          limit: null,
          resetAt: null,
        };
      }
      const core = res.data.resources?.core;
      const remaining = typeof core?.remaining === "number" ? core.remaining : null;
      const limit = typeof core?.limit === "number" ? core.limit : null;
      const resetAt =
        typeof core?.reset === "number" ? new Date(core.reset * 1000).toISOString() : null;
      return {
        status: remaining === 0 ? "limited" : "ok",
        authenticated: Boolean(token),
        remaining,
        limit,
        resetAt,
      };
    } catch {
      return {
        status: "unavailable",
        authenticated: Boolean(token),
        remaining: null,
        limit: null,
        resetAt: null,
      };
    }
  }

  async listRepos(
    input: z.infer<typeof githubListReposInput>,
    token?: string,
    signal?: AbortSignal,
  ) {
    const type = input.type ?? "auto";
    const limit = input.limit ?? 50;
    const owner = encodeURIComponent(input.owner);
    type RawRepo = {
      name: string;
      full_name: string;
      description: string | null;
      language: string | null;
      default_branch: string;
      stargazers_count: number;
      forks_count: number;
      archived: boolean;
      pushed_at: string | null;
      updated_at: string | null;
      html_url: string;
    };
    let result =
      type === "user"
        ? await this.getJson<RawRepo[]>(
            `/users/${owner}/repos?per_page=${limit}&sort=pushed&direction=desc`,
            token,
            signal,
          )
        : await this.getJson<RawRepo[]>(
            `/orgs/${owner}/repos?per_page=${limit}&sort=pushed&direction=desc`,
            token,
            signal,
          );
    if (!result.ok && result.status === 404 && type === "auto") {
      result = await this.getJson<RawRepo[]>(
        `/users/${owner}/repos?per_page=${limit}&sort=pushed&direction=desc`,
        token,
        signal,
      );
    }
    if (!result.ok) throw new Error(result.message);
    return {
      owner: input.owner,
      total: result.data.length,
      repos: result.data.slice(0, limit).map((repo) => ({
        name: repo.name,
        fullName: repo.full_name,
        description: repo.description ?? "",
        language: repo.language,
        defaultBranch: repo.default_branch,
        stars: repo.stargazers_count,
        forks: repo.forks_count,
        archived: repo.archived,
        pushedAt: repo.pushed_at,
        updatedAt: repo.updated_at,
        htmlUrl: repo.html_url,
      })),
    };
  }

  async repoInfo(input: z.infer<typeof githubRepoInfoInput>, token?: string, signal?: AbortSignal) {
    const owner = encodeURIComponent(input.owner);
    const repo = encodeURIComponent(input.repo);
    type RawRepo = {
      full_name: string;
      description: string | null;
      default_branch: string;
      stargazers_count: number;
      forks_count: number;
      open_issues_count: number;
      archived: boolean;
      license?: { spdx_id?: string | null; name?: string | null } | null;
      pushed_at: string | null;
      updated_at: string | null;
      html_url: string;
    };
    const [meta, langs, readmeRes] = await Promise.all([
      this.getJson<RawRepo>(`/repos/${owner}/${repo}`, token, signal),
      this.getJson<Record<string, number>>(`/repos/${owner}/${repo}/languages`, token, signal),
      input.includeReadme === false
        ? Promise.resolve(null)
        : this.getJson<{ content?: string; encoding?: string }>(
            `/repos/${owner}/${repo}/readme`,
            token,
            signal,
          ),
    ]);
    if (!meta.ok) throw new Error(meta.message);
    let readme: string | null = null;
    if (readmeRes && readmeRes.ok && readmeRes.data.content) {
      const decoded =
        readmeRes.data.encoding === "base64"
          ? Buffer.from(readmeRes.data.content.replace(/\s+/g, ""), "base64").toString("utf8")
          : readmeRes.data.content;
      readme = decoded.length > 6000 ? `${decoded.slice(0, 6000)}\n...(truncated)` : decoded;
    }
    return {
      fullName: meta.data.full_name,
      description: meta.data.description ?? "",
      defaultBranch: meta.data.default_branch,
      stars: meta.data.stargazers_count,
      forks: meta.data.forks_count,
      openIssues: meta.data.open_issues_count,
      archived: meta.data.archived,
      license: meta.data.license?.spdx_id ?? meta.data.license?.name ?? null,
      pushedAt: meta.data.pushed_at,
      updatedAt: meta.data.updated_at,
      htmlUrl: meta.data.html_url,
      languages: langs.ok ? langs.data : {},
      ...(readme !== null ? { readme } : {}),
    };
  }

  async repoCommits(
    input: z.infer<typeof githubRepoCommitsInput>,
    token?: string,
    signal?: AbortSignal,
  ) {
    const owner = encodeURIComponent(input.owner);
    const repo = encodeURIComponent(input.repo);
    const maxCommits = Math.min(input.maxCommits ?? 100, 500);
    const since = normalizeIso(input.since, false);
    const until = normalizeIso(input.until, true);
    type RawCommit = {
      sha: string;
      commit?: {
        message?: string;
        author?: { name?: string; date?: string };
      };
      author?: { login?: string } | null;
    };

    const collected: RawCommit[] = [];
    let truncated = false;
    const maxPages = Math.ceil(maxCommits / 100);
    for (let page = 1; page <= maxPages; page++) {
      const remaining = maxCommits - collected.length;
      if (remaining <= 0) break;
      const perPage = Math.min(100, remaining);
      const params = new URLSearchParams({
        per_page: String(perPage),
        page: String(page),
      });
      if (input.branch) params.set("sha", input.branch);
      if (since) params.set("since", since);
      if (until) params.set("until", until);
      const res = await this.getJson<RawCommit[]>(
        `/repos/${owner}/${repo}/commits?${params.toString()}`,
        token,
        signal,
      );
      if (!res.ok) {
        // 409 means empty repository
        if (res.status === 409) break;
        throw new Error(res.message);
      }
      if (!res.data.length) break;
      collected.push(...res.data);
      if (res.data.length < perPage) break;
      if (collected.length >= maxCommits) {
        truncated = true;
        break;
      }
    }

    const authorMap = new Map<
      string,
      { author: string; login: string | null; commits: number; latestAt: string | null }
    >();
    const byMonth: Record<string, number> = {};
    let latestCommitAt: string | null = null;
    let earliestCommitAt: string | null = null;

    for (const item of collected) {
      const login = item.author?.login ?? null;
      const name = item.commit?.author?.name?.trim() || login || "unknown";
      const key = (login ?? name).toLowerCase();
      const date = item.commit?.author?.date ?? null;
      if (date) {
        if (!latestCommitAt || date > latestCommitAt) latestCommitAt = date;
        if (!earliestCommitAt || date < earliestCommitAt) earliestCommitAt = date;
        const month = date.slice(0, 7);
        byMonth[month] = (byMonth[month] ?? 0) + 1;
      }
      const existing = authorMap.get(key);
      if (existing) {
        existing.commits++;
        if (date && (!existing.latestAt || date > existing.latestAt)) existing.latestAt = date;
      } else {
        authorMap.set(key, { author: name, login, commits: 1, latestAt: date });
      }
    }

    const totalFetched = collected.length;
    const authors = [...authorMap.values()]
      .sort((a, b) => b.commits - a.commits)
      .slice(0, 25)
      .map((entry) => ({
        ...entry,
        sharePercent: totalFetched ? Math.round((entry.commits / totalFetched) * 1000) / 10 : 0,
      }));

    let spanDays = 0;
    let avgPerWeek = 0;
    if (latestCommitAt && earliestCommitAt && totalFetched > 0) {
      const diffMs = Math.max(0, Date.parse(latestCommitAt) - Date.parse(earliestCommitAt));
      spanDays = Math.max(1, Math.round(diffMs / 86_400_000));
      avgPerWeek = Math.round((totalFetched / spanDays) * 7 * 100) / 100;
    }

    return {
      repo: `${input.owner}/${input.repo}`,
      branch: input.branch ?? "default",
      totalFetched,
      truncated,
      cap: maxCommits,
      latestCommitAt,
      earliestCommitAt,
      frequency: {
        spanDays,
        avgPerWeek,
        byMonth,
      },
      authors,
      recentCommits: collected.slice(0, 5).map((item) => ({
        sha: item.sha.slice(0, 7),
        author: item.author?.login ?? item.commit?.author?.name ?? "unknown",
        date: item.commit?.author?.date ?? null,
        message: (item.commit?.message ?? "").split("\n")[0]?.slice(0, 100) ?? "",
      })),
    };
  }
}

export async function callGitHubMcp(
  client: GitHubClient,
  token: string | undefined,
  name: GitHubToolName,
  rawArgs: unknown,
  signal?: AbortSignal,
): Promise<unknown> {
  const server = new McpServer({ name: "builtin-github", version: "1.0.0" });
  server.registerTool(
    githubListReposName,
    { description: githubListReposDescription, inputSchema: githubListReposInput },
    async (args) => ({
      content: [
        { type: "text", text: JSON.stringify(await client.listRepos(args, token, signal)) },
      ],
    }),
  );
  server.registerTool(
    githubRepoInfoName,
    { description: githubRepoInfoDescription, inputSchema: githubRepoInfoInput },
    async (args) => ({
      content: [{ type: "text", text: JSON.stringify(await client.repoInfo(args, token, signal)) }],
    }),
  );
  server.registerTool(
    githubRepoCommitsName,
    { description: githubRepoCommitsDescription, inputSchema: githubRepoCommitsInput },
    async (args) => ({
      content: [
        { type: "text", text: JSON.stringify(await client.repoCommits(args, token, signal)) },
      ],
    }),
  );

  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const mcpClient = new Client({ name: "agent-platform-github-client", version: "1.0.0" });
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
