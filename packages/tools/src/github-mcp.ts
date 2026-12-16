import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { CallToolResultSchema } from "@modelcontextprotocol/sdk/types.js";
import type { z } from "zod";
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
} from "./github-schemas.js";

export * from "./github-schemas.js";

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

function truncateText(text: string | null | undefined, maxChars: number): string {
  if (!text) return "";
  if (text.length <= maxChars) return text;
  return `${text.slice(0, maxChars)}\n...(truncated)`;
}

function encodeRepoPath(rawPath: string | undefined): string {
  const cleaned = (rawPath ?? "").trim().replace(/^\/+|\/+$/g, "");
  if (!cleaned) return "";
  return cleaned
    .split("/")
    .filter(Boolean)
    .map((segment) => encodeURIComponent(segment))
    .join("/");
}

export class GitHubClient {
  constructor(private readonly request: typeof fetch = fetch) {}

  private headers(token?: string, accept = "application/vnd.github+json"): Record<string, string> {
    return {
      accept,
      "user-agent": "agent-platform-github-mcp",
      "x-github-api-version": "2022-11-28",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    };
  }

  private async getJson<T>(
    path: string,
    token?: string,
    signal?: AbortSignal,
    accept?: string,
  ): Promise<{ ok: true; data: T } | { ok: false; status: number; message: string }> {
    const deadline = AbortSignal.timeout(12_000);
    const merged = signal ? AbortSignal.any([signal, deadline]) : deadline;
    const response = await this.request(`${API_BASE}${path}`, {
      method: "GET",
      headers: this.headers(token, accept),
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
        return {
          ok: false,
          status: 401,
          message: token
            ? "GitHub Token 无效或已过期"
            : "该 GitHub API 需要配置 Token（请在「工具与 MCP → GitHub」填写）",
        };
      }
      if (response.status === 404) {
        return {
          ok: false,
          status: 404,
          message: "未找到对应的 GitHub 资源（组织、仓库、路径或编号）",
        };
      }
      return {
        ok: false,
        status: response.status,
        message: `GitHub API 返回 HTTP ${response.status}`,
      };
    }
    return { ok: true, data: (await response.json()) as T };
  }

  async createPullRequest(
    input: {
      owner: string;
      repo: string;
      title: string;
      body: string;
      head: string;
      base: string;
      draft?: boolean | undefined;
    },
    token?: string,
    signal?: AbortSignal,
  ): Promise<{
    number: number;
    title: string;
    htmlUrl: string;
    draft: boolean;
    state: string;
  }> {
    if (!token?.trim()) {
      throw new Error(
        "创建 GitHub PR 需要配置带 Contents/Pull requests 写权限的 GitHub Token（请在「工具与 MCP → GitHub」填写）",
      );
    }
    const owner = encodeURIComponent(input.owner);
    const repo = encodeURIComponent(input.repo);
    const deadline = AbortSignal.timeout(20_000);
    const merged = signal ? AbortSignal.any([signal, deadline]) : deadline;
    const response = await this.request(`${API_BASE}/repos/${owner}/${repo}/pulls`, {
      method: "POST",
      headers: {
        ...this.headers(token),
        "content-type": "application/json",
      },
      body: JSON.stringify({
        title: input.title,
        body: input.body,
        head: input.head,
        base: input.base,
        draft: input.draft ?? false,
      }),
      signal: merged,
    });
    if (!response.ok) {
      let detail = "";
      try {
        const err = (await response.json()) as {
          message?: string;
          errors?: { message?: string }[];
        };
        detail = [err.message, ...(err.errors ?? []).map((e) => e.message)]
          .filter(Boolean)
          .join("; ");
      } catch {
        // Ignore body parse errors.
      }
      if (response.status === 401 || response.status === 403) {
        throw new Error(
          `GitHub Token 认证或权限不足（HTTP ${response.status}）：请确认 Token 拥有目标仓库的 Contents 与 Pull requests 写权限`,
        );
      }
      if (response.status === 422) {
        throw new Error(
          `GitHub 拒绝创建 PR（HTTP 422）：${detail || "可能已存在同分支 PR 或与目标分支无差异提交"}`,
        );
      }
      throw new Error(
        `创建 GitHub PR 失败（HTTP ${response.status}）${detail ? `：${detail}` : ""}`,
      );
    }
    const data = (await response.json()) as {
      number: number;
      title: string;
      html_url: string;
      draft?: boolean;
      state: string;
    };
    return {
      number: data.number,
      title: data.title,
      htmlUrl: data.html_url,
      draft: Boolean(data.draft),
      state: data.state,
    };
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
      readme = truncateText(decoded, 6000);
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

  async getFileContents(
    input: z.infer<typeof githubGetFileContentsInput>,
    token?: string,
    signal?: AbortSignal,
  ) {
    const owner = encodeURIComponent(input.owner);
    const repo = encodeURIComponent(input.repo);
    const encodedPath = encodeRepoPath(input.path);
    const params = new URLSearchParams();
    if (input.ref) params.set("ref", input.ref);
    const query = params.size ? `?${params.toString()}` : "";
    const endpoint = encodedPath
      ? `/repos/${owner}/${repo}/contents/${encodedPath}${query}`
      : `/repos/${owner}/${repo}/contents${query}`;

    type RawEntry = {
      type: "file" | "dir" | "symlink" | "submodule";
      name: string;
      path: string;
      size?: number;
      sha?: string;
      html_url?: string;
      encoding?: string;
      content?: string;
      target?: string;
      submodule_git_url?: string;
    };

    const res = await this.getJson<RawEntry | RawEntry[]>(endpoint, token, signal);
    if (!res.ok) throw new Error(res.message);

    if (Array.isArray(res.data)) {
      const sorted = [...res.data].sort((a, b) => {
        if (a.type === "dir" && b.type !== "dir") return -1;
        if (a.type !== "dir" && b.type === "dir") return 1;
        return a.name.localeCompare(b.name);
      });
      const limit = 200;
      return {
        repo: `${input.owner}/${input.repo}`,
        path: (input.path ?? "").trim().replace(/^\/+|\/+$/g, "") || "/",
        ref: input.ref ?? "default",
        type: "dir" as const,
        total: sorted.length,
        truncated: sorted.length > limit,
        entries: sorted.slice(0, limit).map((item) => ({
          name: item.name,
          path: item.path,
          type: item.type,
          size: item.size ?? 0,
        })),
      };
    }

    const file = res.data;
    if (file.type === "symlink" || file.type === "submodule") {
      return {
        repo: `${input.owner}/${input.repo}`,
        path: file.path,
        ref: input.ref ?? "default",
        type: file.type,
        target: file.target ?? file.submodule_git_url ?? null,
        htmlUrl: file.html_url ?? null,
      };
    }

    if (!file.content) {
      return {
        repo: `${input.owner}/${input.repo}`,
        path: file.path,
        ref: input.ref ?? "default",
        type: "file" as const,
        size: file.size ?? 0,
        htmlUrl: file.html_url ?? null,
        content: null,
        note: "文件内容为空或超过 GitHub Contents API 单文件 1MB 限制",
      };
    }

    const buffer =
      file.encoding === "base64"
        ? Buffer.from(file.content.replace(/\s+/g, ""), "base64")
        : Buffer.from(file.content, "utf8");

    // Detect likely binary content via NUL byte check in the first 4KB
    const sample = buffer.subarray(0, 4096);
    if (sample.includes(0)) {
      return {
        repo: `${input.owner}/${input.repo}`,
        path: file.path,
        ref: input.ref ?? "default",
        type: "file" as const,
        size: file.size ?? buffer.length,
        binary: true,
        htmlUrl: file.html_url ?? null,
        note: "该文件为二进制文件，已跳过文本解码",
      };
    }

    const text = buffer.toString("utf8");
    const lines = text.split(/\r?\n/);
    const totalLines = lines.length;
    const startLine = Math.min(Math.max(1, input.startLine ?? 1), totalLines);
    const requestedEnd = input.endLine ? Math.min(input.endLine, totalLines) : totalLines;
    const endLine = Math.max(startLine, requestedEnd);

    const sliced = lines.slice(startLine - 1, endLine).join("\n");
    const maxChars = 12_000;
    const truncated = sliced.length > maxChars || endLine < totalLines;
    const content =
      sliced.length > maxChars ? `${sliced.slice(0, maxChars)}\n...(truncated)` : sliced;

    return {
      repo: `${input.owner}/${input.repo}`,
      path: file.path,
      ref: input.ref ?? "default",
      type: "file" as const,
      size: file.size ?? buffer.length,
      sha: file.sha ?? null,
      totalLines,
      startLine,
      endLine,
      truncated,
      htmlUrl: file.html_url ?? null,
      content,
    };
  }

  async listBranches(
    input: z.infer<typeof githubListBranchesInput>,
    token?: string,
    signal?: AbortSignal,
  ) {
    const owner = encodeURIComponent(input.owner);
    const repo = encodeURIComponent(input.repo);
    const limit = input.limit ?? 30;
    type RawBranch = {
      name: string;
      protected: boolean;
      commit?: { sha?: string };
    };
    const res = await this.getJson<RawBranch[]>(
      `/repos/${owner}/${repo}/branches?per_page=${limit}`,
      token,
      signal,
    );
    if (!res.ok) throw new Error(res.message);
    return {
      repo: `${input.owner}/${input.repo}`,
      total: res.data.length,
      branches: res.data.slice(0, limit).map((b) => ({
        name: b.name,
        sha: b.commit?.sha?.slice(0, 12) ?? null,
        protected: Boolean(b.protected),
      })),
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

  async getCommit(
    input: z.infer<typeof githubGetCommitInput>,
    token?: string,
    signal?: AbortSignal,
  ) {
    const owner = encodeURIComponent(input.owner);
    const repo = encodeURIComponent(input.repo);
    const sha = encodeURIComponent(input.sha);
    const includePatch = input.includePatch !== false;
    type RawCommitDetail = {
      sha: string;
      html_url: string;
      commit?: {
        message?: string;
        author?: { name?: string; date?: string };
      };
      author?: { login?: string } | null;
      stats?: { additions?: number; deletions?: number; total?: number };
      files?: {
        filename: string;
        status: string;
        additions: number;
        deletions: number;
        changes: number;
        patch?: string;
      }[];
    };
    const res = await this.getJson<RawCommitDetail>(
      `/repos/${owner}/${repo}/commits/${sha}`,
      token,
      signal,
    );
    if (!res.ok) throw new Error(res.message);
    const allFiles = res.data.files ?? [];
    let patchBudget = 8_000;
    const files = allFiles.slice(0, 40).map((f) => {
      let patch: string | undefined;
      if (includePatch && f.patch && patchBudget > 0) {
        const cap = Math.min(1200, patchBudget);
        patch = truncateText(f.patch, cap);
        patchBudget -= patch.length;
      }
      return {
        filename: f.filename,
        status: f.status,
        additions: f.additions,
        deletions: f.deletions,
        ...(patch !== undefined ? { patch } : {}),
      };
    });
    return {
      repo: `${input.owner}/${input.repo}`,
      sha: res.data.sha,
      htmlUrl: res.data.html_url,
      author: res.data.author?.login ?? res.data.commit?.author?.name ?? "unknown",
      date: res.data.commit?.author?.date ?? null,
      message: truncateText(res.data.commit?.message, 2000),
      stats: {
        additions: res.data.stats?.additions ?? 0,
        deletions: res.data.stats?.deletions ?? 0,
        total: res.data.stats?.total ?? 0,
      },
      totalFiles: allFiles.length,
      filesTruncated: allFiles.length > 40,
      files,
    };
  }

  async listReleases(
    input: z.infer<typeof githubListReleasesInput>,
    token?: string,
    signal?: AbortSignal,
  ) {
    const owner = encodeURIComponent(input.owner);
    const repo = encodeURIComponent(input.repo);
    const limit = input.limit ?? 10;
    type RawRelease = {
      tag_name: string;
      name: string | null;
      draft: boolean;
      prerelease: boolean;
      published_at: string | null;
      body: string | null;
      html_url: string;
      author?: { login?: string } | null;
      assets?: { name: string; size: number; download_count: number }[];
    };
    const res = await this.getJson<RawRelease[]>(
      `/repos/${owner}/${repo}/releases?per_page=${limit}`,
      token,
      signal,
    );
    if (!res.ok) throw new Error(res.message);
    return {
      repo: `${input.owner}/${input.repo}`,
      total: res.data.length,
      releases: res.data.slice(0, limit).map((rel) => ({
        tagName: rel.tag_name,
        name: rel.name ?? rel.tag_name,
        draft: rel.draft,
        prerelease: rel.prerelease,
        publishedAt: rel.published_at,
        author: rel.author?.login ?? null,
        body: truncateText(rel.body, 1500),
        assets: (rel.assets ?? []).slice(0, 10).map((a) => ({
          name: a.name,
          size: a.size,
          downloads: a.download_count,
        })),
        htmlUrl: rel.html_url,
      })),
    };
  }

  async searchRepositories(
    input: z.infer<typeof githubSearchRepositoriesInput>,
    token?: string,
    signal?: AbortSignal,
  ) {
    const limit = input.limit ?? 10;
    const params = new URLSearchParams({
      q: input.query,
      per_page: String(limit),
    });
    if (input.sort) params.set("sort", input.sort);
    type RawSearchRepos = {
      total_count: number;
      items: {
        full_name: string;
        description: string | null;
        language: string | null;
        default_branch: string;
        stargazers_count: number;
        forks_count: number;
        archived: boolean;
        pushed_at: string | null;
        html_url: string;
      }[];
    };
    const res = await this.getJson<RawSearchRepos>(
      `/search/repositories?${params.toString()}`,
      token,
      signal,
    );
    if (!res.ok) throw new Error(res.message);
    return {
      query: input.query,
      totalCount: res.data.total_count,
      items: res.data.items.slice(0, limit).map((repo) => ({
        fullName: repo.full_name,
        description: repo.description ?? "",
        language: repo.language,
        defaultBranch: repo.default_branch,
        stars: repo.stargazers_count,
        forks: repo.forks_count,
        archived: repo.archived,
        pushedAt: repo.pushed_at,
        htmlUrl: repo.html_url,
      })),
    };
  }

  async searchCode(
    input: z.infer<typeof githubSearchCodeInput>,
    token?: string,
    signal?: AbortSignal,
  ) {
    const limit = input.limit ?? 10;
    const params = new URLSearchParams({
      q: input.query,
      per_page: String(limit),
    });
    type RawSearchCode = {
      total_count: number;
      items: {
        name: string;
        path: string;
        html_url: string;
        repository: { full_name: string };
        text_matches?: { fragment?: string }[];
      }[];
    };
    const res = await this.getJson<RawSearchCode>(
      `/search/code?${params.toString()}`,
      token,
      signal,
      "application/vnd.github.text-match+json",
    );
    if (!res.ok) throw new Error(res.message);
    return {
      query: input.query,
      totalCount: res.data.total_count,
      items: res.data.items.slice(0, limit).map((item) => ({
        repo: item.repository.full_name,
        path: item.path,
        name: item.name,
        htmlUrl: item.html_url,
        fragments: (item.text_matches ?? [])
          .map((m) => truncateText(m.fragment, 300))
          .filter(Boolean)
          .slice(0, 2),
      })),
    };
  }

  async listIssues(
    input: z.infer<typeof githubListIssuesInput>,
    token?: string,
    signal?: AbortSignal,
  ) {
    const owner = encodeURIComponent(input.owner);
    const repo = encodeURIComponent(input.repo);
    const limit = input.limit ?? 20;
    const params = new URLSearchParams({
      state: input.state ?? "open",
      sort: input.sort ?? "updated",
      per_page: String(Math.min(100, limit * 2)),
    });
    if (input.labels) params.set("labels", input.labels);
    type RawIssue = {
      number: number;
      title: string;
      state: string;
      user?: { login?: string } | null;
      labels?: ({ name?: string } | string)[];
      comments: number;
      created_at: string;
      updated_at: string;
      html_url: string;
      pull_request?: unknown;
    };
    const res = await this.getJson<RawIssue[]>(
      `/repos/${owner}/${repo}/issues?${params.toString()}`,
      token,
      signal,
    );
    if (!res.ok) throw new Error(res.message);
    const issues = res.data.filter((item) => !item.pull_request).slice(0, limit);
    return {
      repo: `${input.owner}/${input.repo}`,
      state: input.state ?? "open",
      total: issues.length,
      issues: issues.map((item) => ({
        number: item.number,
        title: item.title,
        state: item.state,
        author: item.user?.login ?? null,
        labels: (item.labels ?? [])
          .map((l) => (typeof l === "string" ? l : (l.name ?? "")))
          .filter(Boolean),
        comments: item.comments,
        createdAt: item.created_at,
        updatedAt: item.updated_at,
        htmlUrl: item.html_url,
      })),
    };
  }

  async getIssue(input: z.infer<typeof githubGetIssueInput>, token?: string, signal?: AbortSignal) {
    const owner = encodeURIComponent(input.owner);
    const repo = encodeURIComponent(input.repo);
    const includeComments = input.includeComments !== false;
    type RawIssueDetail = {
      number: number;
      title: string;
      state: string;
      body: string | null;
      user?: { login?: string } | null;
      labels?: ({ name?: string } | string)[];
      assignees?: { login?: string }[];
      comments: number;
      created_at: string;
      updated_at: string;
      closed_at: string | null;
      html_url: string;
    };
    type RawComment = {
      id: number;
      user?: { login?: string } | null;
      body: string | null;
      created_at: string;
    };
    const [issueRes, commentsRes] = await Promise.all([
      this.getJson<RawIssueDetail>(
        `/repos/${owner}/${repo}/issues/${input.issueNumber}`,
        token,
        signal,
      ),
      includeComments
        ? this.getJson<RawComment[]>(
            `/repos/${owner}/${repo}/issues/${input.issueNumber}/comments?per_page=20`,
            token,
            signal,
          )
        : Promise.resolve(null),
    ]);
    if (!issueRes.ok) throw new Error(issueRes.message);
    return {
      repo: `${input.owner}/${input.repo}`,
      number: issueRes.data.number,
      title: issueRes.data.title,
      state: issueRes.data.state,
      author: issueRes.data.user?.login ?? null,
      labels: (issueRes.data.labels ?? [])
        .map((l) => (typeof l === "string" ? l : (l.name ?? "")))
        .filter(Boolean),
      assignees: (issueRes.data.assignees ?? []).map((a) => a.login).filter(Boolean),
      body: truncateText(issueRes.data.body, 4000),
      commentsCount: issueRes.data.comments,
      createdAt: issueRes.data.created_at,
      updatedAt: issueRes.data.updated_at,
      closedAt: issueRes.data.closed_at,
      htmlUrl: issueRes.data.html_url,
      ...(commentsRes && commentsRes.ok
        ? {
            comments: commentsRes.data.map((c) => ({
              author: c.user?.login ?? null,
              createdAt: c.created_at,
              body: truncateText(c.body, 800),
            })),
          }
        : {}),
    };
  }

  async listPullRequests(
    input: z.infer<typeof githubListPullRequestsInput>,
    token?: string,
    signal?: AbortSignal,
  ) {
    const owner = encodeURIComponent(input.owner);
    const repo = encodeURIComponent(input.repo);
    const limit = input.limit ?? 20;
    const params = new URLSearchParams({
      state: input.state ?? "open",
      sort: input.sort ?? "updated",
      direction: "desc",
      per_page: String(limit),
    });
    if (input.base) params.set("base", input.base);
    type RawPr = {
      number: number;
      title: string;
      state: string;
      draft?: boolean;
      user?: { login?: string } | null;
      head?: { ref?: string };
      base?: { ref?: string };
      created_at: string;
      updated_at: string;
      merged_at: string | null;
      html_url: string;
    };
    const res = await this.getJson<RawPr[]>(
      `/repos/${owner}/${repo}/pulls?${params.toString()}`,
      token,
      signal,
    );
    if (!res.ok) throw new Error(res.message);
    return {
      repo: `${input.owner}/${input.repo}`,
      state: input.state ?? "open",
      total: res.data.length,
      pullRequests: res.data.slice(0, limit).map((pr) => ({
        number: pr.number,
        title: pr.title,
        state: pr.state,
        draft: Boolean(pr.draft),
        author: pr.user?.login ?? null,
        head: pr.head?.ref ?? null,
        base: pr.base?.ref ?? null,
        createdAt: pr.created_at,
        updatedAt: pr.updated_at,
        mergedAt: pr.merged_at,
        htmlUrl: pr.html_url,
      })),
    };
  }

  async getPullRequest(
    input: z.infer<typeof githubGetPullRequestInput>,
    token?: string,
    signal?: AbortSignal,
  ) {
    const owner = encodeURIComponent(input.owner);
    const repo = encodeURIComponent(input.repo);
    const includeFiles = input.includeFiles !== false;
    const includePatch = input.includePatch !== false;
    const includeComments = input.includeComments !== false;
    type RawPrDetail = {
      number: number;
      title: string;
      state: string;
      draft?: boolean;
      merged?: boolean;
      mergeable_state?: string;
      body: string | null;
      user?: { login?: string } | null;
      head?: { ref?: string; sha?: string };
      base?: { ref?: string; sha?: string };
      commits?: number;
      additions?: number;
      deletions?: number;
      changed_files?: number;
      created_at: string;
      updated_at: string;
      merged_at: string | null;
      html_url: string;
    };
    type RawPrFile = {
      filename: string;
      status: string;
      additions: number;
      deletions: number;
      patch?: string;
    };
    type RawComment = {
      user?: { login?: string } | null;
      body: string | null;
      created_at: string;
    };
    const [prRes, filesRes, commentsRes] = await Promise.all([
      this.getJson<RawPrDetail>(`/repos/${owner}/${repo}/pulls/${input.pullNumber}`, token, signal),
      includeFiles
        ? this.getJson<RawPrFile[]>(
            `/repos/${owner}/${repo}/pulls/${input.pullNumber}/files?per_page=40`,
            token,
            signal,
          )
        : Promise.resolve(null),
      includeComments
        ? this.getJson<RawComment[]>(
            `/repos/${owner}/${repo}/issues/${input.pullNumber}/comments?per_page=20`,
            token,
            signal,
          )
        : Promise.resolve(null),
    ]);
    if (!prRes.ok) throw new Error(prRes.message);
    return {
      repo: `${input.owner}/${input.repo}`,
      number: prRes.data.number,
      title: prRes.data.title,
      state: prRes.data.state,
      draft: Boolean(prRes.data.draft),
      merged: Boolean(prRes.data.merged),
      author: prRes.data.user?.login ?? null,
      head: prRes.data.head?.ref ?? null,
      base: prRes.data.base?.ref ?? null,
      commits: prRes.data.commits ?? 0,
      additions: prRes.data.additions ?? 0,
      deletions: prRes.data.deletions ?? 0,
      changedFiles: prRes.data.changed_files ?? 0,
      body: truncateText(prRes.data.body, 4000),
      createdAt: prRes.data.created_at,
      updatedAt: prRes.data.updated_at,
      mergedAt: prRes.data.merged_at,
      htmlUrl: prRes.data.html_url,
      ...(filesRes && filesRes.ok
        ? {
            files: (() => {
              let patchBudget = 10_000;
              return filesRes.data.map((f) => {
                let patch: string | undefined;
                if (includePatch && f.patch && patchBudget > 0) {
                  const cap = Math.min(1500, patchBudget);
                  patch = truncateText(f.patch, cap);
                  patchBudget -= patch.length;
                }
                return {
                  filename: f.filename,
                  status: f.status,
                  additions: f.additions,
                  deletions: f.deletions,
                  ...(patch !== undefined ? { patch } : {}),
                };
              });
            })(),
          }
        : {}),
      ...(commentsRes && commentsRes.ok
        ? {
            comments: commentsRes.data.map((c) => ({
              author: c.user?.login ?? null,
              createdAt: c.created_at,
              body: truncateText(c.body, 800),
            })),
          }
        : {}),
    };
  }

  async listWorkflows(
    input: z.infer<typeof githubListWorkflowsInput>,
    token?: string,
    signal?: AbortSignal,
  ) {
    const owner = encodeURIComponent(input.owner);
    const repo = encodeURIComponent(input.repo);
    const limit = input.limit ?? 30;
    type RawWorkflows = {
      total_count: number;
      workflows: {
        id: number;
        name: string;
        path: string;
        state: string;
        html_url: string;
      }[];
    };
    const res = await this.getJson<RawWorkflows>(
      `/repos/${owner}/${repo}/actions/workflows?per_page=${limit}`,
      token,
      signal,
    );
    if (!res.ok) throw new Error(res.message);
    return {
      repo: `${input.owner}/${input.repo}`,
      totalCount: res.data.total_count,
      workflows: res.data.workflows.slice(0, limit).map((wf) => ({
        id: wf.id,
        name: wf.name,
        path: wf.path,
        state: wf.state,
        htmlUrl: wf.html_url,
      })),
    };
  }

  async listWorkflowRuns(
    input: z.infer<typeof githubListWorkflowRunsInput>,
    token?: string,
    signal?: AbortSignal,
  ) {
    const owner = encodeURIComponent(input.owner);
    const repo = encodeURIComponent(input.repo);
    const limit = input.limit ?? 15;
    const params = new URLSearchParams({ per_page: String(limit) });
    if (input.branch) params.set("branch", input.branch);
    if (input.status) params.set("status", input.status);
    const endpoint = input.workflowId
      ? `/repos/${owner}/${repo}/actions/workflows/${encodeURIComponent(input.workflowId)}/runs?${params.toString()}`
      : `/repos/${owner}/${repo}/actions/runs?${params.toString()}`;
    type RawRuns = {
      total_count: number;
      workflow_runs: {
        id: number;
        name: string | null;
        run_number: number;
        event: string;
        status: string | null;
        conclusion: string | null;
        head_branch: string | null;
        head_sha: string;
        created_at: string;
        updated_at: string;
        html_url: string;
      }[];
    };
    const res = await this.getJson<RawRuns>(endpoint, token, signal);
    if (!res.ok) throw new Error(res.message);
    return {
      repo: `${input.owner}/${input.repo}`,
      totalCount: res.data.total_count,
      runs: res.data.workflow_runs.slice(0, limit).map((run) => ({
        id: run.id,
        name: run.name ?? "workflow",
        runNumber: run.run_number,
        event: run.event,
        status: run.status,
        conclusion: run.conclusion,
        branch: run.head_branch,
        sha: run.head_sha.slice(0, 7),
        createdAt: run.created_at,
        updatedAt: run.updated_at,
        htmlUrl: run.html_url,
      })),
    };
  }
}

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
