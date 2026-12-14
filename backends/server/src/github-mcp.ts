import type { GitHubMcpPatch, GitHubMcpView } from "@agent-platform/api-contracts";
import type { PlatformStore } from "@agent-platform/store";
import {
  callGitHubMcp,
  GitHubClient,
  githubListReposDescription,
  githubListReposInput,
  githubListReposName,
  githubListReposSchema,
  githubRepoCommitsDescription,
  githubRepoCommitsInput,
  githubRepoCommitsName,
  githubRepoCommitsSchema,
  githubRepoInfoDescription,
  githubRepoInfoInput,
  githubRepoInfoName,
  githubRepoInfoSchema,
  ToolPolicyError,
  type GitHubToolName,
  type ToolCatalogEntry,
} from "@agent-platform/tools";
import type { CredentialVault } from "./credentials.js";
import { HttpError } from "./errors.js";

type State = {
  revision: number;
  enabled: boolean;
  encryptedToken?: string;
  status: GitHubMcpView["status"];
  remaining: number | null;
  limit: number | null;
  resetAt: string | null;
  checkedAt: string | null;
};

const setting = "builtin-github:configuration";

const toolSpecs: readonly {
  name: GitHubToolName;
  description: string;
  schema: Record<string, unknown>;
  validate: (input: unknown) => unknown;
  timeoutMs: number;
}[] = [
  {
    name: githubListReposName,
    description: githubListReposDescription,
    schema: (() => {
      const { $schema: _, ...rest } = githubListReposSchema;
      return rest;
    })(),
    validate: (input) => githubListReposInput.parse(input),
    timeoutMs: 15_000,
  },
  {
    name: githubRepoInfoName,
    description: githubRepoInfoDescription,
    schema: (() => {
      const { $schema: _, ...rest } = githubRepoInfoSchema;
      return rest;
    })(),
    validate: (input) => githubRepoInfoInput.parse(input),
    timeoutMs: 18_000,
  },
  {
    name: githubRepoCommitsName,
    description: githubRepoCommitsDescription,
    schema: (() => {
      const { $schema: _, ...rest } = githubRepoCommitsSchema;
      return rest;
    })(),
    validate: (input) => githubRepoCommitsInput.parse(input),
    timeoutMs: 35_000,
  },
];

export class GitHubMcpConfiguration {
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

  view(): GitHubMcpView {
    const state = this.read();
    return {
      revision: state.revision,
      enabled: state.enabled,
      hasToken: Boolean(state.encryptedToken),
      status: state.status,
      remaining: state.remaining,
      limit: state.limit,
      resetAt: state.resetAt,
      checkedAt: state.checkedAt,
      tools: toolSpecs.map(({ name, description }) => ({ name, description })),
    };
  }

  patch(input: GitHubMcpPatch): GitHubMcpView {
    const state = this.read();
    if (state.revision !== input.revision)
      throw new HttpError(409, "REVISION_CONFLICT", "GitHub 配置已变化，请重新加载");
    if (input.token === null) {
      delete state.encryptedToken;
      state.status = "unchecked";
      state.remaining = null;
      state.limit = null;
      state.resetAt = null;
      state.checkedAt = null;
    } else if (input.token !== undefined) {
      state.encryptedToken = this.vault.encrypt(input.token);
      state.status = "unchecked";
      state.remaining = null;
      state.limit = null;
      state.resetAt = null;
      state.checkedAt = null;
    }
    state.enabled = input.enabled;
    state.revision++;
    this.store.settings.set(setting, state);
    this.store.settings.audit("github.mcp.updated", {
      enabled: state.enabled,
      hasToken: Boolean(state.encryptedToken),
    });
    return this.view();
  }

  async check(): Promise<GitHubMcpView> {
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
      return this.view();
    } finally {
      this.checking = false;
    }
  }

  tools(): ToolCatalogEntry[] {
    if (!this.read().enabled) return [];
    return toolSpecs.map((spec) => ({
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
        },
        inputSchema: spec.schema,
        parseInput: spec.validate,
        handler: async (input, context) => {
          const state = this.read();
          if (!state.enabled) throw new ToolPolicyError("GitHub MCP 已禁用");
          return callGitHubMcp(this.client, this.token(state), spec.name, input, context.signal);
        },
      }),
    }));
  }
}
