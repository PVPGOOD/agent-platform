import {
  chatEndpoint,
  isOpenRouterConnection,
  providerCreateSchema,
  providerPatchSchema,
  providerDeleteSchema,
  modelCreateSchema,
  modelPatchSchema,
  agentBindingSchema,
  type ProviderView,
  type ProviderProbe,
  type ModelView,
  type AgentBinding,
  type AgentView,
} from "@agent-platform/api-contracts";
import {
  AnthropicProvider,
  DeepSeekProvider,
  GoogleProvider,
  MockProvider,
  ModelRouter,
  OpenAIProvider,
  OpenRouterProvider,
  listOpenRouterEndpoints,
  deepSeekBaseUrl,
  type ModelProvider,
} from "@agent-platform/models";
import {
  DEFAULT_CHAT_PERSONA,
  DEFAULT_RESPONSE_SEGMENT,
  LEGACY_AGENT_ID_ALIASES,
  chatAgentRegistration,
  composeChatInstruction,
  configurableAgents,
  isBuiltInDefaultPersona,
  isDefaultResponseSegment,
  isSameAgentBudget,
  migrateStoredAgentBudget,
  normalizeAgentBudget,
  resolveAgentIdAlias,
  resolvePersonaTier,
  type AgentDefinition,
} from "@agent-platform/domains";
import type { PlatformStore } from "@agent-platform/store";
import { CredentialVault } from "./credentials.js";
import { HttpError } from "./errors.js";
import { ProviderDiscovery } from "./provider-discovery.js";

interface StoredProvider {
  view: ProviderView;
  encryptedKey?: string;
}
type StoredBinding = Omit<AgentBinding, "budget"> & {
  budget?: AgentBinding["budget"];
};
interface Configuration {
  providers: StoredProvider[];
  models: ModelView[];
  binding: StoredBinding;
  specialistBindings?: Record<string, StoredBinding>;
}

function sameStringArray(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((item, index) => item === b[index]);
}

export class ConfigurationService {
  private readonly discovery = new ProviderDiscovery();
  onMainModelSwitch?: (event: {
    fromModelId: string;
    toModelId: string;
    previousRouter: ModelRouter;
  }) => void;

  probeProvider(input: ProviderProbe) {
    return this.discovery.probe(input);
  }
  constructor(
    private readonly store: PlatformStore,
    private readonly vault: CredentialVault,
  ) {
    if (!store.settings.get("configuration"))
      this.save({
        providers: [
          {
            view: {
              id: "mock",
              name: "本地 Mock",
              adapter: "mock",
              enabled: true,
              hasCredential: false,
              revision: 1,
            },
          },
        ],
        models: [
          {
            id: "mock-chat",
            name: "Mock Chat",
            connectionId: "mock",
            remoteModelId: "mock-chat",
            contextWindow: 256_000,
            revision: 1,
          },
        ],
        binding: {
          revision: 1,
          models: ["mock-chat"],
          temperature: null,
        },
      });
  }
  private read(): Configuration {
    const config = this.store.settings.get<Configuration>("configuration")!;
    let migrated = false;
    if (config.specialistBindings) {
      const staleIds = Object.keys(LEGACY_AGENT_ID_ALIASES).filter(
        (legacyId) => legacyId in config.specialistBindings!,
      );
      if (staleIds.length) {
        for (const legacyId of staleIds) delete config.specialistBindings[legacyId];
        if (!Object.keys(config.specialistBindings).length) delete config.specialistBindings;
        migrated = true;
        this.store.settings.audit("agent.binding.migrated_to_default", { removed: staleIds });
      }
    }
    const migrateBindingBudget = (binding: StoredBinding | undefined, agentId: string) => {
      if (!binding?.budget) return;
      const entry = configurableAgents.find(({ agent }) => agent.id === agentId);
      if (!entry) return;
      const { budget, changed } = migrateStoredAgentBudget(
        binding.budget as Record<string, unknown>,
        agentId,
        entry.agent.budget,
      );
      if (!changed) return;
      if (budget) binding.budget = budget;
      else delete binding.budget;
      migrated = true;
    };
    migrateBindingBudget(config.binding, chatAgentRegistration.agent.id);
    if (config.specialistBindings) {
      for (const [agentId, binding] of Object.entries(config.specialistBindings)) {
        migrateBindingBudget(binding, agentId);
      }
    }
    if (migrated) this.save(config);
    return config;
  }
  private save(config: Configuration): void {
    this.store.settings.set("configuration", config);
  }
  providers(): ProviderView[] {
    return this.read().providers.map((item) => item.view);
  }
  models(): ModelView[] {
    return this.read().models;
  }
  private specialistBinding(config: Configuration, id: string): StoredBinding | undefined {
    return config.specialistBindings?.[resolveAgentIdAlias(id)];
  }
  private views(config: Configuration): AgentView[] {
    return configurableAgents.map(({ agent, configuration, kind }) => {
      const binding = kind === "main" ? config.binding : this.specialistBinding(config, agent.id);
      const budget =
        binding?.budget && !isSameAgentBudget(binding.budget, agent.budget)
          ? binding.budget
          : agent.budget;
      const defaultReasoning = agent.reasoningEffort ?? null;
      return {
        id: agent.id,
        ...configuration,
        purpose: agent.purpose,
        inheritsModels: !binding,
        binding: {
          ...(binding ?? {
            revision: 1,
            models: config.binding.models,
            temperature: null,
            reasoningEffort: defaultReasoning,
          }),
          budget,
          reasoningEffort:
            binding !== undefined
              ? binding.reasoningEffort === undefined
                ? defaultReasoning
                : binding.reasoningEffort
              : defaultReasoning,
          ...(kind === "main"
            ? {
                persona:
                  binding?.persona && !isBuiltInDefaultPersona(binding.persona)
                    ? binding.persona
                    : DEFAULT_CHAT_PERSONA,
                responseSegment:
                  binding?.responseSegment && !isDefaultResponseSegment(binding.responseSegment)
                    ? binding.responseSegment
                    : DEFAULT_RESPONSE_SEGMENT,
              }
            : {}),
          ...(kind === "internal" ? { guardEnabled: binding?.guardEnabled ?? false } : {}),
        },
      };
    });
  }
  agents(): AgentView[] {
    return this.views(this.read());
  }
  guardEnabled(): boolean {
    return this.read().specialistBindings?.["system.guard"]?.guardEnabled ?? false;
  }
  private boundModelIds(config: Configuration): string[] {
    return [config.binding, ...Object.values(config.specialistBindings ?? {})].flatMap(
      ({ models }) => models,
    );
  }
  createProvider(raw: unknown): ProviderView {
    const input = providerCreateSchema.parse(raw);
    const config = this.read();
    if (
      input.openRouter?.modelRoutes.some(
        (route) => !input.models?.some((m) => m.remoteModelId === route.model),
      )
    )
      throw new HttpError(400, "MODEL_UNAVAILABLE", "请选择该连接下的模型");
    const view: ProviderView = {
      id: crypto.randomUUID(),
      name: input.name,
      adapter: input.adapter,
      ...(input.openRouter ? { openRouter: input.openRouter } : {}),
      enabled: input.enabled,
      hasCredential: Boolean(input.apiKey),
      revision: 1,
      ...(input.baseUrl ? { baseUrl: input.baseUrl } : {}),
    };
    config.providers.push({
      view,
      ...(input.apiKey ? { encryptedKey: this.vault.encrypt(input.apiKey) } : {}),
    });
    for (const model of input.models ?? [])
      config.models.push({ ...model, id: crypto.randomUUID(), connectionId: view.id, revision: 1 });
    this.save(config);
    this.store.settings.audit("provider.created", { id: view.id, adapter: view.adapter });
    return view;
  }
  patchProvider(id: string, raw: unknown): ProviderView {
    const input = providerPatchSchema.parse(raw);
    const config = this.read();
    const provider = config.providers.find((item) => item.view.id === id);
    if (!provider) throw new HttpError(404, "NOT_FOUND", "供应商不存在");
    if (provider.view.revision !== input.revision)
      throw new HttpError(409, "REVISION_CONFLICT", "配置已变化，请刷新后重试");
    if (input.modelIds) {
      const current = config.models.filter((model) => model.connectionId === id);
      const known = new Set(current.map((model) => model.id));
      const retained = new Set(input.modelIds);
      if (input.modelIds.some((modelId) => !known.has(modelId)))
        throw new HttpError(400, "MODEL_UNAVAILABLE", "选择包含不属于该连接的模型");
      const removed = new Set(
        current.filter((model) => !retained.has(model.id)).map((model) => model.id),
      );
      if (this.boundModelIds(config).some((modelId) => removed.has(modelId)))
        throw new HttpError(409, "PROVIDER_IN_USE", "取消勾选的模型仍绑定到 Agent，请先解除绑定");
      config.models = config.models.filter((model) => !removed.has(model.id));
    }
    if (input.name !== undefined) provider.view.name = input.name;
    if (input.enabled !== undefined) provider.view.enabled = input.enabled;
    if (input.baseUrl === null) delete provider.view.baseUrl;
    else if (input.baseUrl !== undefined) provider.view.baseUrl = input.baseUrl;
    if (provider.view.adapter === "openai-compatible" && !provider.view.baseUrl)
      throw new HttpError(400, "MISSING_BASE_URL", "兼容接口需要 API 地址");
    if (input.openRouter && !isOpenRouterConnection(provider.view))
      throw new HttpError(400, "INVALID_PROVIDER", "只有 OpenRouter 支持上游配置");
    const available = new Set(
      config.models.filter((m) => m.connectionId === id).map((m) => m.remoteModelId),
    );
    if (input.openRouter?.modelRoutes.some((route) => !available.has(route.model)))
      throw new HttpError(400, "MODEL_UNAVAILABLE", "请选择该连接下的模型");
    if (!isOpenRouterConnection(provider.view)) delete provider.view.openRouter;
    else if (input.openRouter) provider.view.openRouter = input.openRouter;
    else if (input.modelIds && provider.view.openRouter)
      provider.view.openRouter.modelRoutes = provider.view.openRouter.modelRoutes.filter((route) =>
        available.has(route.model),
      );
    if (input.apiKey !== undefined) {
      provider.encryptedKey = this.vault.encrypt(input.apiKey);
      provider.view.hasCredential = true;
    }
    provider.view.revision++;
    this.save(config);
    this.store.settings.audit("provider.updated", { id, revision: provider.view.revision });
    return provider.view;
  }
  deleteProvider(id: string, raw: unknown) {
    const input = providerDeleteSchema.parse(raw);
    const config = this.read();
    const provider = config.providers.find((item) => item.view.id === id);
    if (!provider) throw new HttpError(404, "NOT_FOUND", "供应商不存在");
    if (id === "mock")
      throw new HttpError(409, "PROVIDER_PROTECTED", "内置 Mock 连接不能删除，可以禁用");
    const models = config.models.filter((model) => model.connectionId === id);
    if (provider.view.revision !== input.revision || models.length !== input.modelCount)
      throw new HttpError(409, "REVISION_CONFLICT", "连接或模型列表已变化，请刷新后重新确认");
    if (models.some((model) => this.boundModelIds(config).includes(model.id)))
      throw new HttpError(
        409,
        "PROVIDER_IN_USE",
        "仍有模型绑定到 Agent，请先在 Agent 配置中解除绑定",
      );
    config.providers = config.providers.filter((item) => item.view.id !== id);
    config.models = config.models.filter((model) => model.connectionId !== id);
    this.save(config);
    this.store.settings.audit("provider.deleted", { id, modelCount: models.length });
    return { deleted: true as const };
  }
  createModel(raw: unknown): ModelView {
    const input = modelCreateSchema.parse(raw);
    const config = this.read();
    const provider = config.providers.find((item) => item.view.id === input.connectionId);
    if (!provider) throw new HttpError(400, "PROVIDER_NOT_FOUND", "供应商不存在");
    const model: ModelView = { ...input, id: crypto.randomUUID(), revision: 1 };
    config.models.push(model);
    provider.view.revision++;
    this.save(config);
    return model;
  }
  bind(rawId: string, raw: unknown): AgentView {
    const id = resolveAgentIdAlias(rawId);
    const input = agentBindingSchema.parse(raw);
    const config = this.read();
    const current = this.views(config).find((entry) => entry.id === id);
    if (!current) throw new HttpError(404, "NOT_FOUND", "Agent 不存在");
    if (id !== "system.guard" && input.guardEnabled !== undefined)
      throw new HttpError(400, "INVALID_GUARD_CONFIG", "仅工具守卫支持审核开关");
    if (
      id !== chatAgentRegistration.agent.id &&
      (input.persona !== undefined || input.responseSegment !== undefined)
    )
      throw new HttpError(400, "INVALID_PERSONA_CONFIG", "仅对话主 Agent 支持人设与流式片段配置");
    if (input.revision !== current.binding.revision)
      throw new HttpError(409, "REVISION_CONFLICT", "配置已变化，请刷新后重试");
    for (const modelId of input.models) {
      const model = config.models.find((item) => item.id === modelId);
      if (
        !model ||
        !config.providers.some((item) => item.view.id === model.connectionId && item.view.enabled)
      )
        throw new HttpError(400, "MODEL_UNAVAILABLE", "模型不存在或供应商已禁用");
    }
    const {
      persona: rawPersona,
      responseSegment: rawSegment,
      budget: rawBudget,
      ...restInput
    } = input;
    const entry = configurableAgents.find(({ agent }) => agent.id === id)!;
    const isMainAgent = entry.kind === "main";
    const resolvedPersona = isMainAgent
      ? rawPersona !== undefined
        ? rawPersona
        : config.binding.persona
      : undefined;
    const resolvedSegment = isMainAgent
      ? rawSegment !== undefined
        ? rawSegment
        : config.binding.responseSegment
      : undefined;
    const customPersona =
      isMainAgent && resolvedPersona && !isBuiltInDefaultPersona(resolvedPersona)
        ? resolvedPersona
        : undefined;
    const customSegment =
      isMainAgent && resolvedSegment && !isDefaultResponseSegment(resolvedSegment)
        ? resolvedSegment
        : undefined;
    const normalizedBudget = normalizeAgentBudget(rawBudget, { allowContextCap: isMainAgent });
    const customBudget = !isSameAgentBudget(normalizedBudget, entry.agent.budget)
      ? normalizedBudget
      : undefined;
    const guardEnabled =
      id === "system.guard"
        ? (input.guardEnabled ?? current.binding.guardEnabled ?? false)
        : undefined;
    const binding: StoredBinding = {
      ...restInput,
      revision: input.revision + 1,
      ...(customBudget ? { budget: customBudget } : {}),
      ...(customPersona ? { persona: customPersona } : {}),
      ...(customSegment ? { responseSegment: customSegment } : {}),
      ...(guardEnabled !== undefined ? { guardEnabled } : {}),
    };
    let inheritsModels = false;
    let switchedPrimaryModel: {
      fromModelId: string;
      toModelId: string;
      previousRouter: ModelRouter;
    } | null = null;
    if (isMainAgent) {
      const previousPrimaryModelId = config.binding.models[0] ?? null;
      const nextPrimaryModelId = binding.models[0] ?? null;
      if (
        previousPrimaryModelId &&
        nextPrimaryModelId &&
        previousPrimaryModelId !== nextPrimaryModelId
      ) {
        switchedPrimaryModel = {
          fromModelId: previousPrimaryModelId,
          toModelId: nextPrimaryModelId,
          previousRouter: this.router(),
        };
      }
      config.binding = binding;
    } else {
      const defaultReasoning = entry.agent.reasoningEffort ?? null;
      const matchesInheritedDefault =
        sameStringArray(binding.models, config.binding.models) &&
        binding.temperature === null &&
        (binding.reasoningEffort ?? null) === defaultReasoning &&
        !customBudget &&
        (entry.kind !== "internal" || guardEnabled !== true);
      if (matchesInheritedDefault) {
        if (config.specialistBindings) {
          delete config.specialistBindings[id];
          for (const [legacyId, targetId] of Object.entries(LEGACY_AGENT_ID_ALIASES)) {
            if (targetId === id) delete config.specialistBindings[legacyId];
          }
          if (!Object.keys(config.specialistBindings).length) delete config.specialistBindings;
        }
        inheritsModels = true;
      } else {
        (config.specialistBindings ??= {})[id] = binding;
        for (const [legacyId, targetId] of Object.entries(LEGACY_AGENT_ID_ALIASES)) {
          if (targetId === id) delete config.specialistBindings[legacyId];
        }
      }
    }
    this.save(config);
    this.store.settings.audit("agent.binding.updated", { id, revision: binding.revision });
    if (switchedPrimaryModel) {
      this.onMainModelSwitch?.(switchedPrimaryModel);
    }
    const viewBinding: AgentBinding = {
      ...binding,
      revision: inheritsModels ? 1 : binding.revision,
      budget: customBudget ?? entry.agent.budget,
      reasoningEffort: inheritsModels
        ? (entry.agent.reasoningEffort ?? null)
        : (binding.reasoningEffort ?? null),
      ...(isMainAgent
        ? {
            persona: customPersona ?? DEFAULT_CHAT_PERSONA,
            responseSegment: customSegment ?? DEFAULT_RESPONSE_SEGMENT,
          }
        : {}),
    };
    return { ...current, binding: viewBinding, inheritsModels };
  }
  resetDefaults(scope: "all" | "persona" | "agents" = "all"): AgentView[] {
    const config = this.read();
    if (scope === "persona") {
      delete config.binding.persona;
      delete config.binding.responseSegment;
      config.binding.revision++;
    } else {
      config.binding = {
        revision: config.binding.revision + 1,
        models: config.binding.models,
        temperature: null,
        reasoningEffort: null,
      };
      delete config.specialistBindings;
    }
    this.save(config);
    this.store.settings.audit("configuration.defaults_reset", { scope });
    return this.views(config);
  }
  patchModel(id: string, raw: unknown): ModelView {
    const input = modelPatchSchema.parse(raw);
    const config = this.read();
    const model = config.models.find((item) => item.id === id);
    if (!model) throw new HttpError(404, "NOT_FOUND", "模型不存在");
    if (model.revision !== input.revision)
      throw new HttpError(409, "REVISION_CONFLICT", "模型配置已变化，请刷新后重试");
    if (input.name !== undefined) model.name = input.name;
    if (input.remoteModelId !== undefined && input.remoteModelId !== model.remoteModelId) {
      model.remoteModelId = input.remoteModelId;
      delete model.metadata;
    }
    if (input.contextWindow !== undefined) model.contextWindow = input.contextWindow;
    if (input.metadata !== undefined) model.metadata = input.metadata;
    model.revision++;
    const provider = config.providers.find((item) => item.view.id === model.connectionId);
    if (provider) {
      provider.view.revision++;
      if (input.remoteModelId && provider.view.openRouter) {
        const available = new Set(
          config.models
            .filter((m) => m.connectionId === model.connectionId)
            .map((m) => m.remoteModelId),
        );
        provider.view.openRouter.modelRoutes = provider.view.openRouter.modelRoutes.filter(
          (route) => available.has(route.model),
        );
      }
    }
    this.save(config);
    this.store.settings.audit("model.updated", { id, revision: model.revision });
    return model;
  }
  agent(definition = chatAgentRegistration.agent): AgentDefinition {
    const config = this.read();
    const isMain = definition.id === chatAgentRegistration.agent.id;
    const binding = isMain ? config.binding : this.specialistBinding(config, definition.id);
    if (!binding) return definition;
    const persona = isMain
      ? binding.persona && !isBuiltInDefaultPersona(binding.persona)
        ? binding.persona
        : DEFAULT_CHAT_PERSONA
      : undefined;
    const responseSegment = isMain
      ? binding.responseSegment && !isDefaultResponseSegment(binding.responseSegment)
        ? binding.responseSegment
        : DEFAULT_RESPONSE_SEGMENT
      : undefined;
    const primaryModel = isMain
      ? config.models.find((model) => model.id === binding.models[0])
      : undefined;
    const personaTier = isMain
      ? resolvePersonaTier(primaryModel?.remoteModelId ?? primaryModel?.name)
      : undefined;
    const effectiveReasoningEffort =
      binding.reasoningEffort === null
        ? undefined
        : (binding.reasoningEffort ?? definition.reasoningEffort);
    const { reasoningEffort: _defaultReasoning, ...baseDefinition } = definition;
    // Guard against double-composing `chat.main` when an already-configured definition is passed in.
    const baseMainInstruction =
      isMain && definition.configRevision !== undefined
        ? chatAgentRegistration.agent.instruction
        : definition.instruction;
    return {
      ...baseDefinition,
      ...(isMain
        ? {
            instruction: composeChatInstruction(baseMainInstruction, persona, responseSegment, {
              personaTier,
              includeSkillsIndex: true,
            }),
            ...(persona?.enabled ? { personaName: persona.name, persona } : {}),
            responseSegment,
          }
        : {}),
      configRevision: binding.revision,
      budget:
        binding.budget && !isSameAgentBudget(binding.budget, definition.budget)
          ? normalizeAgentBudget(binding.budget, { allowContextCap: isMain })
          : definition.budget,
      ...(binding.temperature === null ? {} : { temperature: binding.temperature }),
      ...(effectiveReasoningEffort === undefined
        ? {}
        : { reasoningEffort: effectiveReasoningEffort }),
    };
  }
  private provider(connection: StoredProvider): ModelProvider {
    const view = connection.view;
    if (view.adapter === "mock") return new MockProvider();
    if (!connection.encryptedKey)
      throw new HttpError(400, "MISSING_CREDENTIAL", "供应商未配置凭据");
    const baseUrl = view.baseUrl ?? chatEndpoint(view.adapter);
    const options = {
      id: view.id,
      apiKey: this.vault.decrypt(connection.encryptedKey),
      ...(baseUrl ? { baseUrl } : {}),
    };
    if (view.adapter === "anthropic") return new AnthropicProvider(options);
    if (view.adapter === "google") return new GoogleProvider(options);
    if (
      view.adapter === "deepseek" ||
      (view.adapter === "openai-compatible" &&
        URL.parse(view.baseUrl ?? "")?.origin === deepSeekBaseUrl)
    )
      return new DeepSeekProvider(options);
    if (isOpenRouterConnection(view)) return new OpenRouterProvider(options, view.openRouter);
    return new OpenAIProvider(options, view.adapter !== "openai");
  }
  router(): ModelRouter {
    const config = this.read();
    const providers = new Map(
      config.providers
        .filter((item) => item.view.enabled)
        .map((item) => [item.view.id, this.provider(item)]),
    );
    return new ModelRouter(providers, {
      mockDelayMs: 30,
      routes: {
        scene: config.binding.models,
        synth: config.binding.models,
        extract: config.binding.models,
        guard: config.binding.models,
        math: config.binding.models,
        memory: config.binding.models,
      },
      agentRoutes: Object.fromEntries(
        configurableAgents
          .filter(({ kind }) => kind !== "main")
          .flatMap(({ agent }) => {
            const binding = this.specialistBinding(config, agent.id);
            return binding ? [[agent.id, binding.models]] : [];
          }),
      ),
      models: config.models.map((model) => ({
        modelId: model.id,
        providerId: model.connectionId,
        remoteModelId: model.remoteModelId,
        contextWindow: model.contextWindow,
        description: model.name,
      })),
    });
  }
  async upstreams(id: string, remoteModelId: string) {
    const config = this.read();
    const connection = config.providers.find((p) => p.view.id === id);
    if (
      !connection ||
      !isOpenRouterConnection(connection.view) ||
      !config.models.some((m) => m.connectionId === id && m.remoteModelId === remoteModelId)
    )
      throw new HttpError(404, "MODEL_UNAVAILABLE", "找不到该连接下的 OpenRouter 模型");
    const since = new Date(Date.now() - 7 * 86400000).toISOString();
    const stats = this.store.executions.upstreamStats(id, remoteModelId, since);
    // Never send private proxy model aliases to the public catalog.
    if (
      connection.view.baseUrl &&
      new URL(connection.view.baseUrl).origin !== "https://openrouter.ai"
    )
      return { stats, endpoints: [], unavailable: true };
    try {
      const apiKey = connection.encryptedKey
        ? this.vault.decrypt(connection.encryptedKey)
        : undefined;
      return {
        stats,
        endpoints: await listOpenRouterEndpoints(remoteModelId, apiKey),
        unavailable: false,
      };
    } catch {
      return { stats, endpoints: [], unavailable: true };
    }
  }
  checkProviderKey(id: string) {
    const connection = this.read().providers.find((item) => item.view.id === id);
    if (!connection) throw new HttpError(404, "NOT_FOUND", "供应商不存在");
    if (!connection.encryptedKey)
      throw new HttpError(400, "MISSING_CREDENTIAL", "此供应商未保存 API key");
    return this.probeStoredProvider(connection, false);
  }
  revealProviderKey(id: string): { value: string | null } {
    const connection = this.read().providers.find((item) => item.view.id === id);
    if (!connection) throw new HttpError(404, "NOT_FOUND", "供应商不存在");
    if (!connection.encryptedKey) return { value: null };
    return { value: this.vault.decrypt(connection.encryptedKey) };
  }
  private probeStoredProvider(connection: StoredProvider, includeModels: boolean) {
    const { adapter, baseUrl } = connection.view;
    const apiKey =
      adapter === "mock"
        ? undefined
        : connection.encryptedKey && this.vault.decrypt(connection.encryptedKey);
    return this.discovery.probe({
      adapter,
      includeModels,
      ...(baseUrl && { baseUrl }),
      ...(apiKey && { apiKey }),
    });
  }
  async refreshProviderModels(id: string, revision: number) {
    const check = (config: Configuration) => {
      const connection = config.providers.find((item) => item.view.id === id);
      if (!connection) throw new HttpError(404, "NOT_FOUND", "供应商不存在");
      if (connection.view.revision !== revision)
        throw new HttpError(409, "REVISION_CONFLICT", "连接或模型配置已变化，请刷新后重试");
      return connection;
    };
    const result = await this.probeStoredProvider(check(this.read()), true);
    const config = this.read();
    const current = check(config);
    const existingByRemote = new Map(
      config.models
        .filter((model) => model.connectionId === id)
        .map((model) => [model.remoteModelId, model]),
    );
    const additions = (result.models ?? []).filter(
      (model) => !existingByRemote.has(model.remoteModelId),
    );
    let updated = 0;
    for (const discovered of result.models ?? []) {
      const saved = existingByRemote.get(discovered.remoteModelId);
      if (!saved) continue;
      let changed = false;
      if (discovered.metadata) {
        if (!saved.metadata) {
          saved.metadata = discovered.metadata;
          changed = true;
        }
        if (saved.name === saved.remoteModelId && discovered.name !== discovered.remoteModelId) {
          saved.name = discovered.name;
          changed = true;
        }
      }
      if (
        (saved.contextWindow === 32768 ||
          (saved.contextWindow === 256_000 && (Boolean(discovered.metadata) || !saved.metadata))) &&
        discovered.contextWindow !== saved.contextWindow
      ) {
        saved.contextWindow = discovered.contextWindow;
        changed = true;
      }
      if (changed) {
        saved.revision++;
        updated++;
      }
    }
    if (additions.length || updated > 0) {
      for (const model of additions)
        config.models.push({ ...model, id: crypto.randomUUID(), connectionId: id, revision: 1 });
      current.view.revision++;
      this.save(config);
      this.store.settings.audit("provider.models.refreshed", {
        id,
        added: additions.length,
        updated,
      });
    }
    return {
      added: additions.length,
      updated,
      gateway: result.gateway,
      ...(result.catalogAvailable !== undefined
        ? { catalogAvailable: result.catalogAvailable }
        : {}),
      ...(result.catalogSource ? { catalogSource: result.catalogSource } : {}),
      ...(result.catalogWarning ? { catalogWarning: result.catalogWarning } : {}),
    };
  }
  async testProvider(
    id: string,
    remoteModelId: string,
  ): Promise<{ ok: boolean; latencyMs: number; message: string }> {
    const config = this.read();
    const connection = config.providers.find((item) => item.view.id === id);
    if (!connection) throw new HttpError(404, "NOT_FOUND", "供应商不存在");
    const savedModel = config.models.find(
      (model) => model.connectionId === id && model.remoteModelId === remoteModelId,
    );
    if (!savedModel) throw new HttpError(400, "MODEL_UNAVAILABLE", "请选择此连接已保存的模型");
    const started = Date.now();
    const startedAt = new Date(started).toISOString();
    let ttftMs: number | null = null;
    let usageInput: number | null = null;
    let usageOutput: number | null = null;
    let usageCached: number | null = null;
    let routingDetails = "";
    let simulated = connection.view.adapter === "mock";
    let completed = false;
    try {
      const provider = this.provider(connection);
      simulated = Boolean(provider.simulated);
      for await (const event of provider.stream(
        {
          modelId: remoteModelId,
          purpose: "synth",
          input: "Reply OK.",
          system: "Connection test.",
          maxOutputTokens: 128,
          ...(provider instanceof DeepSeekProvider && { reasoningEffort: "none" }),
        },
        AbortSignal.timeout(20_000),
      )) {
        if (event.type === "first_token") {
          ttftMs ??= Math.max(0, event.at - started);
        } else if (event.type === "usage") {
          if (provider instanceof OpenRouterProvider) {
            if (event.upstreamProvider) routingDetails += ` · 上游 ${event.upstreamProvider}`;
            if (event.costUsd !== undefined)
              routingDetails += ` · 上报费用 $${event.costUsd.toFixed(10).replace(/0+$/, "").replace(/\.$/, "")}`;
          }
          usageInput = event.input;
          usageOutput = event.output;
          if (
            event.cachedInput !== undefined &&
            Number.isSafeInteger(event.cachedInput) &&
            event.cachedInput >= 0 &&
            event.cachedInput <= event.input
          ) {
            usageCached = event.cachedInput;
          }
        } else if (event.type === "end") completed = event.reason === "stop";
      }
      return {
        ok: completed,
        latencyMs: Date.now() - started,
        message: completed ? "调用成功" + routingDetails : "连接成功但模型未完整生成",
      };
    } catch (error) {
      const status =
        typeof error === "object" && error !== null && "status" in error ? Number(error.status) : 0;
      const message =
        status === 401 || status === 403
          ? "认证或权限失败，请检查 API key 和账号权限"
          : status === 404
            ? "接口或模型不存在，请检查 API 地址、协议和模型 ID"
            : status === 429
              ? "供应商限流或配额不足，请检查账号额度"
              : status >= 500
                ? "供应商服务暂时不可用"
                : "调用失败或超时，请检查网络、API 地址及模型参数（不返回上游原始错误）";
      return { ok: false, latencyMs: Date.now() - started, message };
    } finally {
      try {
        this.store.usage.record({
          platform: "system",
          agentId: "system.health",
          purpose: "health",
          source: "provider.test",
          providerId: id,
          modelId: savedModel.id,
          remoteModelId,
          state: completed ? "done" : "failed",
          simulated,
          startedAt,
          ttftMs,
          durationMs: Math.max(0, Date.now() - started),
          input: usageInput,
          output: usageOutput,
          cachedInput: usageCached,
          estimated: simulated,
        });
      } catch {
        // Usage telemetry must never fail connectivity probes.
      }
    }
  }
}
