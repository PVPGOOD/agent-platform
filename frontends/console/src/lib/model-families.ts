import { compareModelRelease, type ProviderModel } from "@agent-platform/api-contracts";

export function matchesCatalogQuery(
  model: ProviderModel,
  group: string,
  provider: string,
  terms: readonly string[],
) {
  if (!terms.length) return true;
  const text = [model.name, model.remoteModelId, model.metadata?.catalogId, group, provider]
    .join(" ")
    .toLowerCase();
  return terms.every((term) => text.includes(term));
}

const efforts = ["none", "minimal", "low", "medium", "high", "xhigh", "max", "thinking"];
const tierSuffix =
  /(?:-(none|minimal|low|medium|high|xhigh|max|thinking|fast|tiered)|\((none|minimal|low|medium|high|xhigh|max|thinking|fast|tiered)\))$/i;

export function modelTiers(model: ProviderModel) {
  let effort: string | undefined = model.metadata?.effort;
  let speed: string | undefined = model.metadata?.speed;
  if (model.metadata?.match === "base-model") {
    let id = model.remoteModelId;
    for (let count = 0; count < 3; count++) {
      const suffix = id.match(tierSuffix);
      if (!suffix) break;
      const tier = (suffix[1] ?? suffix[2])!.toLowerCase();
      if (tier === "fast" || tier === "tiered") speed ??= tier;
      else effort ??= tier;
      id = id.slice(0, -suffix[0].length);
    }
  }
  return { effort, speed };
}

export function modelFamilies<T extends ProviderModel>(models: readonly T[]) {
  const groups = new Map<string, { catalogId?: string; variants: T[] }>();
  const knownIds = new Set(models.map((model) => model.metadata?.catalogId));
  for (const model of models) {
    const catalogId = model.metadata?.catalogId;
    const possibleBase = catalogId?.replace(tierSuffix, "");
    const baseId =
      possibleBase && model.metadata?.speed && knownIds.has(possibleBase)
        ? possibleBase
        : catalogId;
    const key = baseId ? `catalog:${baseId}` : `remote:${model.remoteModelId}`;
    if (!groups.has(key)) groups.set(key, { ...(baseId && { catalogId: baseId }), variants: [] });
    groups.get(key)!.variants.push(model);
  }
  return [...groups]
    .map(([key, { catalogId, variants }]) => {
      const base = variants.find(
        (model) =>
          model.metadata?.catalogId === catalogId && model.metadata?.match !== "base-model",
      );
      const reference = base ?? [...variants].sort(compareModelRelease)[0]!;
      const name =
        !base && catalogId && reference.name === reference.remoteModelId
          ? catalogId.split("/").at(-1)!
          : reference.name;
      const tierRank = (model: T) => {
        const { effort, speed } = modelTiers(model);
        return (
          (effort ? efforts.indexOf(effort) + 1 : 0) * 3 + (speed === "fast" ? 1 : speed ? 2 : 0)
        );
      };
      variants.sort(
        (a, b) => tierRank(a) - tierRank(b) || a.remoteModelId.localeCompare(b.remoteModelId, "en"),
      );
      return { key, name, reference, variants };
    })
    .sort((a, b) => compareModelRelease(a.reference, b.reference));
}
