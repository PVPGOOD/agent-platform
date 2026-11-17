import { ChevronRight, Pencil } from "lucide-react";
import { isFastModel, type ModelView } from "@agent-platform/api-contracts";
import { Button } from "../../components/ui/Button.js";
import { ModelBrandIcon } from "../../components/ModelBrandIcon.js";
import { number } from "../../lib/format.js";
import { ModelCapabilities, ModelTierBadges, ModelUpdated } from "./DiscoveredModels.js";
import { modelTiers } from "../../lib/model-families.js";

export function CatalogFamily({
  name,
  brand,
  reference,
  variants,
  providerNames,
  onEdit,
}: {
  name: string;
  brand: string;
  reference: ModelView;
  variants: ModelView[];
  providerNames: ReadonlyMap<string, string>;
  onEdit(model: ModelView): void;
}) {
  const tiers = new Map<string, ModelView>();
  for (const model of variants) {
    const { effort, speed } = modelTiers(model);
    const key = `${effort ?? ""}:${speed ?? (isFastModel(model) ? "fast" : "")}`;
    if (!tiers.has(key)) tiers.set(key, model);
  }
  return (
    <details className="catalog-family">
      <summary className="catalog-family-summary">
        <ChevronRight size={16} strokeWidth={1.75} aria-hidden="true" />
        <span className="catalog-family-heading word-wrap">
          <span className="catalog-family-name model-group-brand">
            <ModelBrandIcon group={brand} />
            <span>{name}</span>
          </span>
          <span className="catalog-family-meta">
            <ModelCapabilities model={reference} />
            <ModelUpdated model={reference} />
          </span>
          <span className="catalog-family-tiers">
            {[...tiers].map(([key, model]) => (
              <ModelTierBadges key={key} model={model} showDefault />
            ))}
          </span>
        </span>
        <span className="caption catalog-family-count">{number(variants.length)} 项配置</span>
      </summary>
      <ul className="catalog-variants" aria-label={`${name} 的配置`}>
        {variants.map((model) => {
          const provider = providerNames.get(model.connectionId) ?? "供应商不存在";
          return (
            <li className="catalog-variant" key={model.id}>
              <div className="catalog-variant-info word-wrap">
                <span className="catalog-family-tiers">
                  <ModelTierBadges model={model} showDefault />
                </span>
                <code>{model.remoteModelId}</code>
              </div>
              <div className="caption catalog-variant-meta word-wrap">
                <span>{provider}</span>
                <span>上下文 {number(model.contextWindow)}</span>
              </div>
              <Button
                variant="ghost"
                iconOnly
                aria-label={`编辑模型 ${model.remoteModelId} · ${provider}`}
                onClick={() => onEdit(model)}
              >
                <Pencil size={16} strokeWidth={1.75} aria-hidden="true" />
              </Button>
            </li>
          );
        })}
      </ul>
    </details>
  );
}
