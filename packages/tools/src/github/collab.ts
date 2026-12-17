import type { z } from "zod";
import type {
  githubGetIssueInput,
  githubGetPullRequestInput,
  githubListIssuesInput,
  githubListPullRequestsInput,
  githubListWorkflowRunsInput,
  githubListWorkflowsInput,
  githubSearchCodeInput,
  githubSearchRepositoriesInput,
} from "./schemas.js";
import { truncateText } from "./client-base.js";
import { GitHubReposClient } from "./repos.js";

export class GitHubClient extends GitHubReposClient {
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
