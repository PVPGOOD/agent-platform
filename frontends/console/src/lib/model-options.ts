import {
  isFastModel,
  modelGroup,
  type ModelView,
  type ProviderView,
} from "@agent-platform/api-contracts";
import { modelFamilies, modelTiers } from "./model-families.js";

interface ModelOption {
  value: string;
  group: string;
  label: string;
  family?: { key: string; name: string };
  tier?: string;
  provider?: { id: string; label: string };
  detail?: string;
  status?: string;
  disabled: boolean;
}

export interface ModelOptionPolicy {
  mode?: "agent" | "provider-test";
  assignedIds?: readonly string[];
}

export function modelOptions(
  models: readonly ModelView[],
  providers: readonly ProviderView[],
  current: string,
  { mode = "agent", assignedIds = [] }: ModelOptionPolicy = {},
): ModelOption[] {
  const connections = new Map(providers.map((provider) => [provider.id, provider]));
  const taken = new Set(assignedIds);
  const groups = new Map<string, ModelView[]>();
  for (const model of models) {
    const group = modelGroup(model);
    if (!groups.has(group)) groups.set(group, []);
    groups.get(group)!.push(model);
  }
  const entries: Array<{ option: ModelOption; model: ModelView }> = [];
  for (const [group, items] of [...groups].sort(([a], [b]) => a.localeCompare(b, "en"))) {
    for (const family of modelFamilies(items)) {
      const hasVariants = new Set(family.variants.map((model) => model.remoteModelId)).size > 1;
      for (const model of family.variants) {
        const provider = connections.get(model.connectionId);
        const { effort, speed = isFastModel(model) ? "fast" : undefined } = modelTiers(model);
        const tier = [
          effort && `推理 ${effort}`,
          speed && `速度 ${speed === "fast" ? "Fast" : "Tiered"}`,
        ]
          .filter(Boolean)
          .join(" / ");
        const name = model.name === model.remoteModelId && tier ? family.name : model.name;
        const providerLabel = provider
          ? `${provider.name}${provider.enabled ? "" : "（已禁用）"}`
          : "连接不存在";
        const duplicate = mode === "agent" && taken.has(model.id) && model.id !== current;
        entries.push({
          model,
          option: {
            value: model.id,
            group,
            label: `${name}${tier ? ` · ${tier}` : hasVariants ? " · 默认" : ""}`,
            family: { key: family.key, name: family.name },
            ...(tier && { tier }),
            provider: { id: model.connectionId, label: providerLabel },
            ...(duplicate && { status: "已配置" }),
            disabled: !provider || (mode === "agent" && !provider.enabled) || duplicate,
          },
        });
      }
    }
  }
  const seen = new Set<string>();
  const duplicates = new Set<string>();
  const key = ({ family, tier, provider }: ModelOption) =>
    JSON.stringify([family?.key, tier, provider?.id]);
  for (const { option } of entries) {
    const id = key(option);
    if (seen.has(id)) duplicates.add(id);
    seen.add(id);
  }
  const options = entries.map(({ option, model }) => {
    if (
      (mode === "provider-test" && model.name !== model.remoteModelId) ||
      duplicates.has(key(option))
    ) {
      return { ...option, detail: `型号：${model.remoteModelId}` };
    }
    return option;
  });
  if (current && !models.some((model) => model.id === current))
    options.push({ value: current, group: "不可用", label: "当前模型已不存在", disabled: true });
  return options;
}

export function groupModelOptions(options: readonly ModelOption[]) {
  type Family = { key: string; name: string; variants: ModelOption[] };
  const vendors = new Map<
    string,
    Map<string | undefined, { label: string; families: Map<string, Family> }>
  >();
  for (const option of options) {
    if (!vendors.has(option.group)) vendors.set(option.group, new Map());
    const providers = vendors.get(option.group)!;
    const id = option.provider?.id;
    if (!providers.has(id))
      providers.set(id, { label: option.provider?.label ?? "不可用", families: new Map() });
    const families = providers.get(id)!.families;
    const key = option.family?.key ?? option.value;
    if (!families.has(key))
      families.set(key, { key, name: option.family?.name ?? option.label, variants: [] });
    families.get(key)!.variants.push(option);
  }
  return [...vendors].map(([vendor, providers]) => ({
    vendor,
    count: new Set([...providers.values()].flatMap(({ families }) => [...families.keys()])).size,
    providers: [...providers]
      .sort(([, a], [, b]) => a.label.localeCompare(b.label))
      .map(([id, { label, families }]) => ({ id, label, families: [...families.values()] })),
  }));
}
