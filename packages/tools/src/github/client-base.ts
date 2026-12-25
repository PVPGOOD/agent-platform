import type { RawToolArtifact } from "../artifacts/store.js";

export interface GitHubRateStatus {
  status: "ok" | "auth" | "limited" | "unavailable";
  authenticated: boolean;
  remaining: number | null;
  limit: number | null;
  resetAt: string | null;
}

const API_BASE = "https://api.github.com";
const MAX_RAW_RESPONSE_BYTES = 1_000_000;

export function normalizeIso(value: string | undefined, endOfDay = false): string | undefined {
  if (!value) return undefined;
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    return `${value}T${endOfDay ? "23:59:59Z" : "00:00:00Z"}`;
  }
  return value;
}

export function truncateText(text: string | null | undefined, maxChars: number): string {
  if (!text) return "";
  if (text.length <= maxChars) return text;
  return `${text.slice(0, maxChars)}\n...(truncated)`;
}

export function encodeRepoPath(rawPath: string | undefined): string {
  const cleaned = (rawPath ?? "").trim().replace(/^\/+|\/+$/g, "");
  if (!cleaned) return "";
  return cleaned
    .split("/")
    .filter(Boolean)
    .map((segment) => encodeURIComponent(segment))
    .join("/");
}

export class GitHubClientBase {
  constructor(
    protected readonly request: typeof fetch = fetch,
    protected readonly captureJson?: (body: unknown) => void,
  ) {}

  async withRawJson<T>(
    invoke: (client: this) => Promise<T>,
  ): Promise<{ result: T; rawArtifact?: RawToolArtifact }> {
    const responses: string[] = [];
    let bytes = 0;
    let omittedResponses = 0;
    const Ctor = this.constructor as new (
      request?: typeof fetch,
      captureJson?: (body: unknown) => void,
    ) => this;
    const client = new Ctor(this.request, (body) => {
      const json = JSON.stringify(body);
      const size = Buffer.byteLength(json);
      if (bytes + size > MAX_RAW_RESPONSE_BYTES) {
        omittedResponses++;
        return;
      }
      bytes += size;
      responses.push(json);
    });
    const result = await invoke(client);
    if (!responses.length && !omittedResponses) return { result };
    const rawText = `{"responses":[${responses.join(",")}],"omittedResponses":${omittedResponses}}`;
    return {
      result,
      rawArtifact: {
        contentType: "application/json",
        rawBytes: Buffer.byteLength(rawText),
        rawText,
      },
    };
  }

  protected headers(
    token?: string,
    accept = "application/vnd.github+json",
  ): Record<string, string> {
    return {
      accept,
      "user-agent":
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
      "x-github-api-version": "2022-11-28",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    };
  }

  protected async getJson<T>(
    path: string,
    token?: string,
    signal?: AbortSignal,
    accept?: string,
  ): Promise<
    { ok: true; data: T; hasNextPage: boolean } | { ok: false; status: number; message: string }
  > {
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
    const data = (await response.json()) as T;
    this.captureJson?.(data);
    return {
      ok: true,
      data,
      hasNextPage: /\brel="next"/i.test(response.headers.get("link") ?? ""),
    };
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
}
