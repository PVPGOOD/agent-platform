import type { z } from "zod";
import { fetchGitHubRepoDigest } from "./digest.js";
import type {
  githubGetCommitInput,
  githubGetFileContentsInput,
  githubListBranchesInput,
  githubListReleasesInput,
  githubListReposInput,
  githubRepoCommitsInput,
  githubRepoDigestInput,
  githubRepoInfoInput,
} from "./schemas.js";
import { encodeRepoPath, GitHubClientBase, normalizeIso, truncateText } from "./client-base.js";

export class GitHubReposClient extends GitHubClientBase {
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
      created_at?: string;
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
      readme = decoded;
    }
    return {
      fullName: meta.data.full_name,
      createdAt: meta.data.created_at ?? null,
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
      totalLines,
      startLine,
      endLine,
      truncated,
      htmlUrl: file.html_url ?? null,
      content,
    };
  }

  async repoDigest(
    input: z.infer<typeof githubRepoDigestInput>,
    token?: string,
    signal?: AbortSignal,
  ) {
    return fetchGitHubRepoDigest(
      { getJson: (path, tok, sig, accept) => this.getJson(path, tok, sig, accept) },
      input,
      token,
      signal,
    );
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
        sha: b.commit?.sha?.slice(0, 7) ?? null,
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
      html_url?: string;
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
      // Changing per_page changes GitHub's offset for page 2 and duplicates rows.
      const perPage = Math.min(100, maxCommits);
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
      collected.push(...res.data.slice(0, remaining));
      if (collected.length >= maxCommits) {
        truncated = res.data.length > remaining || res.hasNextPage;
        break;
      }
      if (res.data.length < perPage) break;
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
      repoUrl: `https://github.com/${owner}/${repo}`,
      branch: input.branch ?? "default",
      selection: {
        since: since ?? null,
        until: until ?? null,
        scope: since || until ? "window" : "branch",
        complete: !truncated,
      },
      coverage:
        since || until
          ? "仅筛选时段。最早命中和数量不能解释为首提交与全历史。"
          : truncated
            ? "只返回部分记录，不能推断历史起点。"
            : "所选分支可达历史，最早提交不等于建仓时间。",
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
      recentCommits: collected.slice(0, 8).map((item) => ({
        sha: item.sha.slice(0, 7),
        author: item.author?.login ?? item.commit?.author?.name ?? "unknown",
        date: item.commit?.author?.date?.slice(0, 16).replace("T", " ") ?? null,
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
      sha: res.data.sha.slice(0, 7),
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
      hasMore: res.hasNextPage || res.data.length > limit,
      releases: res.data.slice(0, limit).map((rel) => {
        const assets = rel.assets ?? [];
        return {
          tagName: rel.tag_name,
          name: rel.name ?? rel.tag_name,
          draft: rel.draft,
          prerelease: rel.prerelease,
          publishedAt: rel.published_at,
          author: rel.author?.login ?? null,
          // The research archive and tool_exec need the same complete text. Preview at the artifact layer only.
          body: rel.body ?? "",
          assetCount: assets.length,
          ...(assets.length > 0
            ? {
                assets: assets.slice(0, 5).map((a) => ({
                  name: a.name,
                  size: a.size,
                  downloads: a.download_count,
                })),
              }
            : {}),
          htmlUrl: rel.html_url,
        };
      }),
    };
  }
}
