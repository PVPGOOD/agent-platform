import type { SearchMcpCheck, SearchMcpPatch, SearchMcpView } from "@agent-platform/api-contracts";
import { searchProviders } from "@agent-platform/api-contracts";
import type { PlatformStore } from "@agent-platform/store";
import {
  callSearchMcp,
  HybridSearch,
  searchInput,
  searchInputSchema,
  type SearchInput,
  ToolPolicyError,
  webSearchDescription,
  webSearchName,
  type SearchProvider,
  type ToolCatalogEntry,
} from "@agent-platform/tools";
import type { CredentialVault } from "./credentials.js";
import { HttpError } from "./errors.js";

type CredentialView = SearchMcpView["providers"][SearchProvider]["credentials"][number];
type Credential = CredentialView & { encrypted: string };
type State = {
  revision: number;
  enabled: boolean;
  credentials: Record<SearchProvider, Credential[]>;
};
type LegacyState = Omit<State, "credentials"> & {
  keys: Partial<Record<SearchProvider, string>>;
  health: Partial<Record<SearchProvider, Pick<CredentialView, "status" | "checkedAt">>>;
};
const setting = "builtin-search:configuration";
export const searchMcpToolId = "web_search";
const contract = {
  name: webSearchName,
  description: webSearchDescription,
  capability: "web.search",
  risk: "read",
  requiredRole: "member",
  sideEffects: false,
  idempotent: false,
  scope: "conversation",
  timeoutMs: 14_000,
  category: "research",
  archiveResult: true,
} as const;
const { $schema: _, ...inputSchema } = searchInputSchema;

export class SearchMcpConfiguration {
  private checking = false;
  constructor(
    private readonly store: PlatformStore,
    private readonly vault: CredentialVault,
    private readonly search = new HybridSearch(),
  ) {}

  private read(): State {
    const state = this.store.settings.get<State | LegacyState>(setting);
    if (!state) return { revision: 1, enabled: false, credentials: { exa: [], tavily: [] } };
    if ("credentials" in state) return state;
    const migrate = (provider: SearchProvider): Credential[] => {
      const encrypted = state.keys[provider];
      return encrypted
        ? [
            {
              id: `${provider}-legacy`,
              encrypted,
              status: "unchecked",
              checkedAt: null,
              ...state.health[provider],
            },
          ]
        : [];
    };
    return {
      revision: state.revision,
      enabled: state.enabled,
      credentials: { exa: migrate("exa"), tavily: migrate("tavily") },
    };
  }

  view(): SearchMcpView {
    const state = this.read();
    const view = (id: SearchProvider) => ({
      credentials: state.credentials[id].map(({ id, status, checkedAt }) => ({
        id,
        status,
        checkedAt,
      })),
    });
    return {
      revision: state.revision,
      enabled: state.enabled,
      providers: { exa: view("exa"), tavily: view("tavily") },
      tool: { name: webSearchName, description: webSearchDescription },
    };
  }

  patch(input: SearchMcpPatch): SearchMcpView {
    const state = this.read();
    if (state.revision !== input.revision)
      throw new HttpError(409, "REVISION_CONFLICT", "搜索配置已变化，请重新加载");
    for (const provider of searchProviders) {
      const edits = input.credentials?.[provider];
      if (!edits) continue;
      const current = new Map(state.credentials[provider].map((entry) => [entry.id, entry]));
      state.credentials[provider] = edits.map(({ id, key }) => {
        const previous = id ? current.get(id) : undefined;
        if (id && (!previous || !current.delete(id)))
          throw new HttpError(400, "SEARCH_CREDENTIAL_INVALID", "密钥 ID 无效或重复");
        if (key === undefined) return previous!;
        return {
          id: id ?? crypto.randomUUID(),
          encrypted: this.vault.encrypt(key),
          status: "unchecked",
          checkedAt: null,
        };
      });
    }
    if (input.enabled && !searchProviders.some((id) => state.credentials[id].length))
      throw new HttpError(400, "SEARCH_KEY_REQUIRED", "启用搜索前至少配置一个 API Key");
    state.enabled = input.enabled;
    state.revision++;
    this.store.settings.set(setting, state);
    this.store.settings.audit("mcp.search.configured", {
      enabled: state.enabled,
      revision: state.revision,
    });
    return this.view();
  }

  async check(input: SearchMcpCheck = {}): Promise<SearchMcpView> {
    if (this.checking) throw new HttpError(409, "SEARCH_CHECK_RUNNING", "健康检查正在进行");
    this.checking = true;
    try {
      const state = this.read();
      const targets = searchProviders.flatMap((provider) =>
        !input.provider || input.provider === provider
          ? state.credentials[provider]
              .filter(({ id }) => !input.credentialId || input.credentialId === id)
              .map((credential) => ({ provider, credential }))
          : [],
      );
      if (input.credentialId && !targets.length)
        throw new HttpError(404, "SEARCH_CREDENTIAL_NOT_FOUND", "找不到要检查的密钥");
      await Promise.all(
        targets.map(async ({ provider, credential }) => {
          let status: CredentialView["status"] = "unavailable";
          try {
            status = (
              await this.search.provider(
                provider,
                this.vault.decrypt(credential.encrypted),
                { query: "Wikimedia Foundation homepage" },
                1,
              )
            ).status;
          } catch {
            // Do not expose credential errors or provider response bodies.
          }
          credential.status = status;
          credential.checkedAt = new Date().toISOString();
        }),
      );
      if (targets.length && this.read().revision === state.revision) {
        this.store.settings.set(setting, state);
      }
      return this.view();
    } finally {
      this.checking = false;
    }
  }

  tools(): ToolCatalogEntry[] {
    if (!this.read().enabled) return [];
    return [
      {
        contract,
        inputSchema,
        assigned: true,
        bind: () => ({
          contract,
          inputSchema,
          parseInput: (input) => searchInput.parse(input),
          handler: async (input, { signal }) => {
            const state = this.read();
            if (!state.enabled) throw new ToolPolicyError("混合搜索已禁用");
            const keys: Partial<Record<SearchProvider, string[]>> = {};
            for (const id of searchProviders) {
              const priority = { ok: 0, unchecked: 1, unavailable: 2, limited: 3, auth: 4 };
              keys[id] = [...state.credentials[id]]
                .sort((a, b) => priority[a.status] - priority[b.status])
                .flatMap(({ encrypted }) => {
                  try {
                    return [this.vault.decrypt(encrypted)];
                  } catch {
                    return [];
                  }
                });
            }
            try {
              return await callSearchMcp(this.search, keys, input as SearchInput, signal);
            } catch {
              throw new Error("混合搜索不可用");
            }
          },
        }),
      },
    ];
  }
}
