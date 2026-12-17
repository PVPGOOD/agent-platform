import {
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
  deepSeekBaseUrl,
  type ModelProvider,
} from "@agent-platform/models";
import {
  DEFAULT_CHAT_PERSONA,
  DEFAULT_RESPONSE_SEGMENT,
  chatAgentRegistration,
  composeChatInstruction,
  configurableAgents,
  isBuiltInDefaultPersona,
  isDefaultResponseSegment,
  resolvePersonaTier,
  type AgentDefinition,
} from "@agent-platform/domains";
import type { PlatformStore } from "@agent-platform/store";
import { CredentialVault } from "./credentials.js";
import { HttpError } from "./errors.js";
import { ProviderDiscovery, lookupBuiltinContextWindow } from "./provider-discovery.js";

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
  personaCustom?: boolean;
  responseSegmentCustom?: boolean;
  budgetCustom?: boolean;
  specialistBudgetCustom?: Record<string, boolean>;
}

function isSameBudget(a: AgentBinding["budget"] | undefined, b: AgentBinding["budget"]): boolean {
  if (!a) return true;
  return (
    a.wallMs === b.wallMs &&
    a.maxOutputTokens === b.maxOutputTokens &&
    a.maxOutputCharacters === b.maxOutputCharacters &&
    (a.maxContextTokens ?? undefined) === (b.maxContextTokens ?? undefined) &&
    (a.softTotalTokens === undefined || a.softTotalTokens === b.softTotalTokens)
  );
}

function sameStringArray(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((item, index) => item === b[index]);
}

export class ConfigurationService {
  private readonly discovery = new ProviderDiscovery();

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
    else this.migrateBuiltInDefaults();
  }
  /**
   * Decouples built-in defaults (persona / responseSegment / budgets / inherited
   * subagent bindings) from persisted SQLite config unless explicitly customized,
   * so upgrades automatically apply live defaults from code & `skills/system/`.
   */
  private migrateBuiltInDefaults(): void {
    const config = this.read();
    let changed = false;
    const builtinMock = config.models.find(
      (model) => model.id === "mock-chat" && model.connectionId === "mock",
    );
    if (builtinMock && builtinMock.contextWindow === 32768) {
      builtinMock.contextWindow = 256_000;
      changed = true;
    }
    for (const model of config.models) {
      if (model.contextWindow !== 32768 || model.metadata) continue;
      const knownWindow = lookupBuiltinContextWindow(model.remoteModelId);
      if (knownWindow && knownWindow !== model.contextWindow) {
        model.contextWindow = knownWindow;
        changed = true;
      }
    }
    if (
      config.binding.persona &&
      (!config.personaCustom || isBuiltInDefaultPersona(config.binding.persona))
    ) {
      delete config.binding.persona;
      delete config.personaCustom;
      changed = true;
    }
    if (
      config.binding.responseSegment &&
      (!config.responseSegmentCustom || isDefaultResponseSegment(config.binding.responseSegment))
    ) {
      delete config.binding.responseSegment;
      delete config.responseSegmentCustom;
      changed = true;
    }
    if (
      config.binding.budget &&
      (!config.budgetCustom ||
        isSameBudget(config.binding.budget, chatAgentRegistration.agent.budget))
    ) {
      delete config.binding.budget;
      delete config.budgetCustom;
      changed = true;
    }
    if (config.specialistBindings) {
      const validSpecs = new Map(
        configurableAgents
          .filter(({ kind }) => kind !== "main")
          .map((entry) => [entry.agent.id, entry]),
      );
      for (const [specId, entry] of Object.entries(config.specialistBindings)) {
        const spec = validSpecs.get(specId);
        if (!spec) {
          delete config.specialistBindings[specId];
          if (config.specialistBudgetCustom) delete config.specialistBudgetCustom[specId];
          changed = true;
          continue;
        }
        if (
          entry.budget &&
          (!config.specialistBudgetCustom?.[specId] ||
            isSameBudget(entry.budget, spec.agent.budget))
        ) {
          delete entry.budget;
          if (config.specialistBudgetCustom) delete config.specialistBudgetCustom[specId];
          changed = true;
        }
        const defaultReasoning = spec.agent.reasoningEffort ?? null;
        if (
          sameStringArray(entry.models, config.binding.models) &&
          entry.temperature === null &&
          (entry.reasoningEffort ?? null) === defaultReasoning &&
          !entry.budget &&
          (spec.kind !== "internal" || entry.guardEnabled !== true)
        ) {
          delete config.specialistBindings[specId];
          changed = true;
        }
      }
      if (!Object.keys(config.specialistBindings).length) {
        delete config.specialistBindings;
        changed = true;
      }
    }
    if (config.specialistBudgetCustom && !Object.keys(config.specialistBudgetCustom).length) {
      delete config.specialistBudgetCustom;
      changed = true;
    }
    if (changed) {
      this.save(config);
      this.store.settings.audit("configuration.defaults_synced", {
        agentId: chatAgentRegistration.agent.id,
      });
    }
  }
  private read(): Configuration {
    return this.store.settings.get<Configuration>("configuration")!;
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
    return config.specialistBindings?.[id];
  }
  private views(config: Configuration): AgentView[] {
    return configurableAgents.map(({ agent, configuration, kind }) => {
      const binding = kind === "main" ? config.binding : this.specialistBinding(config, agent.id);
      const budget =
        binding?.budget && !isSameBudget(binding.budget, agent.budget)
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
    const view: ProviderView = {
      id: crypto.randomUUID(),
      name: input.name,
      adapter: input.adapter,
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
  bind(id: string, raw: unknown): AgentView {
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
    const customBudget = !isSameBudget(rawBudget, entry.agent.budget) ? rawBudget : undefined;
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
    if (isMainAgent) {
      config.binding = binding;
      if (customPersona) config.personaCustom = true;
      else delete config.personaCustom;
      if (customSegment) config.responseSegmentCustom = true;
      else delete config.responseSegmentCustom;
      if (customBudget) config.budgetCustom = true;
      else delete config.budgetCustom;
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
          if (!Object.keys(config.specialistBindings).length) delete config.specialistBindings;
        }
        if (config.specialistBudgetCustom) {
          delete config.specialistBudgetCustom[id];
          if (!Object.keys(config.specialistBudgetCustom).length)
            delete config.specialistBudgetCustom;
        }
        inheritsModels = true;
      } else {
        (config.specialistBindings ??= {})[id] = binding;
        if (customBudget) (config.specialistBudgetCustom ??= {})[id] = true;
        else if (config.specialistBudgetCustom) {
          delete config.specialistBudgetCustom[id];
          if (!Object.keys(config.specialistBudgetCustom).length)
            delete config.specialistBudgetCustom;
        }
      }
    }
    this.save(config);
    this.store.settings.audit("agent.binding.updated", { id, revision: binding.revision });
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
      delete config.personaCustom;
      delete config.responseSegmentCustom;
      config.binding.revision++;
    } else {
      config.binding = {
        revision: config.binding.revision + 1,
        models: config.binding.models,
        temperature: null,
        reasoningEffort: null,
      };
      delete config.personaCustom;
      delete config.responseSegmentCustom;
      delete config.budgetCustom;
      delete config.specialistBindings;
      delete config.specialistBudgetCustom;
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
    if (provider) provider.view.revision++;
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
    return {
      ...baseDefinition,
      ...(isMain
        ? {
            instruction: composeChatInstruction(definition.instruction, persona, responseSegment, {
              personaTier,
              includeSkillsIndex: true,
            }),
            ...(persona?.enabled ? { personaName: persona.name, persona } : {}),
            responseSegment,
          }
        : {}),
      configRevision: binding.revision,
      budget:
        binding.budget && !isSameBudget(binding.budget, definition.budget)
          ? { ...definition.budget, ...binding.budget }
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
    const options = {
      id: view.id,
      apiKey: this.vault.decrypt(connection.encryptedKey),
      ...(view.baseUrl ? { baseUrl: view.baseUrl } : {}),
    };
    if (view.adapter === "anthropic") return new AnthropicProvider(options);
    if (view.adapter === "google") return new GoogleProvider(options);
    if (
      view.adapter === "deepseek" ||
      (view.adapter === "openai-compatible" &&
        URL.parse(view.baseUrl ?? "")?.origin === deepSeekBaseUrl)
    )
      return new DeepSeekProvider(options);
    return new OpenAIProvider(options, view.adapter === "openai-compatible");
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
  checkProviderKey(id: string) {
    const connection = this.read().providers.find((item) => item.view.id === id);
    if (!connection) throw new HttpError(404, "NOT_FOUND", "供应商不存在");
    if (!connection.encryptedKey)
      throw new HttpError(400, "MISSING_CREDENTIAL", "此供应商未保存 API key");
    return this.probeStoredProvider(connection, false);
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
        message: completed ? "调用成功" : "连接成功但模型未完整生成",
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
