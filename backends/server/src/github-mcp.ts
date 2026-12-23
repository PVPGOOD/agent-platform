import type { BuiltinMcpPatch, BuiltinMcpView } from "@agent-platform/api-contracts";
import type { PlatformStore } from "@agent-platform/store";
import {
  callGitHubMcp,
  GitHubClient,
  githubToolsets,
  githubToolSpecs,
  ToolPolicyError,
  type GitHubToolset,
  type ToolCatalogEntry,
} from "@agent-platform/tools";
import type { BuiltinMcpPlugin } from "./builtin-mcp.js";
import type { CredentialVault } from "./credentials.js";
import { HttpError } from "./errors.js";

type State = {
  revision: number;
  enabled: boolean;
  toolsets?: GitHubToolset[];
  encryptedToken?: string;
  status: BuiltinMcpView["status"];
  remaining: number | null;
  limit: number | null;
  resetAt: string | null;
  checkedAt: string | null;
};

const setting = "builtin-github:configuration";

const toolsetLabels: Record<GitHubToolset, string> = {
  repos: "仓库与文件 (repos)",
  search: "跨库与代码搜索 (search)",
  issues: "议题与评论 (issues)",
  pull_requests: "PR 与改动 (pull_requests)",
  actions: "Actions 工作流 (actions)",
};

function resolveToolsets(value: readonly string[] | undefined): GitHubToolset[] {
  if (!value) return [...githubToolsets];
  const allowed = new Set<string>(githubToolsets);
  return value.filter((item): item is GitHubToolset => allowed.has(item));
}

export class GitHubMcpConfiguration implements BuiltinMcpPlugin {
  readonly id = "github";
  private checking = false;

  constructor(
    private readonly store: PlatformStore,
    private readonly vault: CredentialVault,
    private readonly client = new GitHubClient(),
  ) {}

  private read(): State {
    return (
      this.store.settings.get<State>(setting) ?? {
        revision: 1,
        enabled: false,
        toolsets: [...githubToolsets],
        status: "unchecked",
        remaining: null,
        limit: null,
        resetAt: null,
        checkedAt: null,
      }
    );
  }

  private token(state: State): string | undefined {
    return state.encryptedToken ? this.vault.decrypt(state.encryptedToken) : undefined;
  }

  getToken(): string | undefined {
    return this.token(this.read());
  }

  revealSecret(key: string): string | null {
    if (key === "token") return this.getToken() ?? null;
    return null;
  }

  createPullRequest(
    input: {
      owner: string;
      repo: string;
      title: string;
      body: string;
      head: string;
      base: string;
      draft?: boolean | undefined;
    },
    signal?: AbortSignal,
  ) {
    return this.client.createPullRequest(input, this.getToken(), signal);
  }

  builtinView(): BuiltinMcpView {
    const state = this.read();
    const activeToolsets = resolveToolsets(state.toolsets);
    const activeSet = new Set(activeToolsets);
    const hasToken = Boolean(state.encryptedToken);
    const quotaText =
      state.remaining !== null && state.limit !== null
        ? `${state.remaining} / ${state.limit}`
        : null;
    const authText = hasToken
      ? "已配置 Token（5,000 次/小时）"
      : "未配置 Token（匿名公开 60 次/小时）";
    return {
      id: this.id,
      title: "GitHub MCP（内置只读）",
      navLabel: "GitHub",
      icon: "git-branch",
      description:
        "按 Toolset 分组提供仓库文件、搜索、Issue、PR 与 Actions 只读查询。配置后在 Agent 配置页勾选分配。",
      revision: state.revision,
      enabled: state.enabled,
      supportsCheck: true,
      status: state.status,
      statusSummary: quotaText ? `${quotaText} · ${authText}` : authText,
      checkedAt: state.checkedAt,
      fields: [
        {
          kind: "secret",
          key: "token",
          label: "GitHub Personal Access Token（可选）",
          description:
            "推荐 Fine-grained PAT（仅公开只读即可，申请页：github.com/settings/personal-access-tokens/new）。代码搜索需配置 Token。",
          placeholder: hasToken ? "已加密保存，输入新值可替换" : "github_pat_... 或 ghp_...",
          hasValue: hasToken,
          clearLabel: "清除已保存的 GitHub Token（切回匿名公开 API）",
        },
      ],
      toolsets: githubToolsets.map((group) => ({
        id: group,
        label: toolsetLabels[group],
        enabled: activeSet.has(group),
      })),
      tools: githubToolSpecs.map(({ name, toolset, description }) => ({
        name,
        toolset,
        description,
      })),
    };
  }

  patchBuiltin(input: BuiltinMcpPatch): BuiltinMcpView {
    const state = this.read();
    if (state.revision !== input.revision)
      throw new HttpError(409, "REVISION_CONFLICT", "GitHub 配置已变化，请重新加载");
    const tokenChange = input.secrets && "token" in input.secrets ? input.secrets.token : undefined;
    if (tokenChange === null) {
      delete state.encryptedToken;
      state.status = "unchecked";
      state.remaining = null;
      state.limit = null;
      state.resetAt = null;
      state.checkedAt = null;
    } else if (tokenChange !== undefined) {
      state.encryptedToken = this.vault.encrypt(tokenChange);
      state.status = "unchecked";
      state.remaining = null;
      state.limit = null;
      state.resetAt = null;
      state.checkedAt = null;
    }
    state.enabled = input.enabled;
    if (input.toolsets !== undefined) {
      state.toolsets = resolveToolsets(input.toolsets);
    }
    state.revision++;
    this.store.settings.set(setting, state);
    this.store.settings.audit("github.mcp.updated", {
      enabled: state.enabled,
      hasToken: Boolean(state.encryptedToken),
      toolsets: resolveToolsets(state.toolsets),
    });
    return this.builtinView();
  }

  resetDefaults(): BuiltinMcpView {
    const existing = this.store.settings.get<State>(setting);
    if (!existing) return this.builtinView();
    const next: State = {
      ...existing,
      revision: existing.revision + 1,
      toolsets: [...githubToolsets],
    };
    this.store.settings.set(setting, next);
    this.store.settings.audit("github.mcp.defaults_reset", { enabled: next.enabled });
    return this.builtinView();
  }

  async checkBuiltin(): Promise<BuiltinMcpView> {
    if (this.checking) throw new HttpError(409, "CHECK_IN_PROGRESS", "GitHub 连通检查正在进行");
    this.checking = true;
    try {
      const state = this.read();
      const result = await this.client.checkRateLimit(this.token(state));
      const latest = this.read();
      if (latest.revision === state.revision) {
        latest.status = result.status;
        latest.remaining = result.remaining;
        latest.limit = result.limit;
        latest.resetAt = result.resetAt;
        latest.checkedAt = new Date().toISOString();
        this.store.settings.set(setting, latest);
      }
      return this.builtinView();
    } finally {
      this.checking = false;
    }
  }

  tools(): ToolCatalogEntry[] {
    const current = this.read();
    if (!current.enabled) return [];
    const activeToolsets = new Set(resolveToolsets(current.toolsets));
    return githubToolSpecs
      .filter((spec) => activeToolsets.has(spec.toolset))
      .map((spec) => ({
        contract: {
          name: spec.name,
          description: spec.description,
          capability: "github.read",
          risk: "read" as const,
          requiredRole: "member" as const,
          sideEffects: false,
          idempotent: true,
          scope: "conversation" as const,
          timeoutMs: spec.timeoutMs,
          category: "research" as const,
          archiveResult: true,
        },
        inputSchema: spec.schema,
        assigned: true,
        bind: () => ({
          contract: {
            name: spec.name,
            description: spec.description,
            capability: "github.read",
            risk: "read" as const,
            requiredRole: "member" as const,
            sideEffects: false,
            idempotent: true,
            scope: "conversation" as const,
            timeoutMs: spec.timeoutMs,
            category: "research" as const,
            archiveResult: true,
          },
          inputSchema: spec.schema,
          parseInput: spec.validate,
          handler: async (input, context) => {
            const state = this.read();
            if (!state.enabled) throw new ToolPolicyError("GitHub MCP 已禁用");
            if (!resolveToolsets(state.toolsets).includes(spec.toolset))
              throw new ToolPolicyError(`GitHub MCP 工具集 ${spec.toolset} 未启用`);
            const token = this.token(state);
            const { result, rawArtifact } = await this.client.withRawJson((client) =>
              callGitHubMcp(client, token, spec.name, input, context.signal),
            );
            return rawArtifact ? { ...(result as object), __rawArtifact: rawArtifact } : result;
          },
        }),
      }));
  }
}
