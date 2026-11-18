import type { ModelConfiguration, ModelProfile, ModelProvider, Purpose } from "./contracts.js";

export class ModelRouter {
  constructor(
    private readonly providers: Map<string, ModelProvider>,
    private readonly config: ModelConfiguration,
  ) {}

  resolve(purpose: Purpose): {
    provider: ModelProvider;
    model: ModelProfile;
    candidates: string[];
  } {
    const candidates = this.config.routes[purpose] ?? [];
    for (const modelId of candidates) {
      const model = this.config.models.find((item) => item.modelId === modelId);
      const provider = model && this.providers.get(model.providerId);
      if (provider && model) return { provider, model, candidates };
    }
    throw new Error(`No available model configured for purpose: ${purpose}`);
  }
  options(purpose: Purpose, agentId?: string): { provider: ModelProvider; model: ModelProfile }[] {
    return (
      (agentId ? this.config.agentRoutes?.[agentId] : undefined) ??
      this.config.routes[purpose] ??
      []
    ).flatMap((id) => {
      const model = this.config.models.find((item) => item.modelId === id);
      const provider = model && this.providers.get(model.providerId);
      return model && provider ? [{ model, provider }] : [];
    });
  }
}
