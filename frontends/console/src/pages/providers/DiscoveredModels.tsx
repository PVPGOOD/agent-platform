import { useState } from "react";
import { isFastModel, modelGroup, type ProviderModel } from "@agent-platform/api-contracts";
import { Input } from "../../components/ui/Fields.js";
import { Badge } from "../../components/ui/Feedback.js";
import { Button } from "../../components/ui/Button.js";
import { ModelBrandIcon } from "../../components/ModelBrandIcon.js";
import { modelFamilies, modelTiers } from "../../lib/model-families.js";

const selectedGroup = "已选模型";

export function DiscoveredModels<T extends ProviderModel>({
  models,
  selected,
  onChange,
  disabled,
  modelKey = (model) => model.remoteModelId,
  editing = false,
}: {
  models: T[];
  selected: Set<string>;
  onChange(value: Set<string>): void;
  disabled: boolean;
  modelKey?(model: T): string;
  editing?: boolean;
}) {
  const [query, setQuery] = useState("");
  const [activeGroup, setActiveGroup] = useState<string | null>(null);
  const needle = query.trim().toLowerCase();
  const groups = new Map<string, T[]>();
  for (const model of models) {
    const group = modelGroup(model);
    if (!groups.has(group)) groups.set(group, []);
    groups.get(group)!.push(model);
  }
  const groupEntries = [...groups].sort(([a], [b]) => a.localeCompare(b, "en"));
  const currentGroup =
    activeGroup && (activeGroup === selectedGroup || groups.has(activeGroup))
      ? activeGroup
      : groupEntries[0]?.[0];
  const showSelected = currentGroup === selectedGroup;
  const matches = (model: ProviderModel) =>
    `${model.name} ${model.remoteModelId} ${modelGroup(model)}`.toLowerCase().includes(needle);
  const visibleGroups = groupEntries
    .filter(([group]) => showSelected || group === currentGroup)
    .map(([group, items]) => ({
      group,
      families: modelFamilies(items)
        .map((family) => ({
          ...family,
          variants: family.variants.filter(
            (model) =>
              (!showSelected || selected.has(modelKey(model))) &&
              (matches(model) || family.name.toLowerCase().includes(needle)),
          ),
        }))
        .filter((family) => family.variants.length),
    }))
    .filter(({ families }) => families.length);
  function select(items: T[], checked: boolean) {
    const next = new Set(selected);
    for (const model of items) {
      if (checked) next.add(modelKey(model));
      else next.delete(modelKey(model));
    }
    onChange(next);
  }
  return (
    <fieldset className="compact-stack discovery-picker" disabled={disabled}>
      <legend>
        {editing ? "已保存的模型" : "选择要导入的模型"} · 已选 {selected.size}
      </legend>
      {!models.length ? (
        <p className="caption">
          {editing
            ? "此连接还没有保存的模型。关闭后可使用「更新模型」。"
            : "上游未返回可导入的模型，可先保存连接后手动添加。"}
        </p>
      ) : (
        <div className="discovery-browser">
          <div className="model-group-nav model-browser-sidebar" role="group" aria-label="模型分组">
            <p className="caption model-browser-sidebar-label">模型厂商</p>
            <Button
              variant="ghost"
              aria-pressed={showSelected}
              onClick={() => {
                setActiveGroup(selectedGroup);
                setQuery("");
              }}
            >
              <span>已选模型</span>
              <span className="caption model-group-count">{selected.size}</span>
            </Button>
            {groupEntries.map(([group, items]) => {
              const count = items.filter((model) => selected.has(modelKey(model))).length;
              return (
                <Button
                  key={group}
                  variant="ghost"
                  aria-pressed={currentGroup === group}
                  onClick={() => {
                    setActiveGroup(group);
                    setQuery("");
                  }}
                >
                  <span className="model-group-brand">
                    <ModelBrandIcon group={group} />
                    <span>{group}</span>
                  </span>
                  <span className="caption model-group-count">
                    {count ? `${count}/${items.length}` : items.length}
                  </span>
                </Button>
              );
            })}
          </div>
          <div className="compact-stack discovery-results">
            <Input
              label="搜索模型"
              value={query}
              placeholder={showSelected ? "搜索已选模型" : "搜索当前分组"}
              onChange={(event) => setQuery(event.target.value)}
            />
            <div key={currentGroup ?? "all"} className="discovery-list compact-stack">
              {!visibleGroups.length && (
                <p className="caption" role="status">
                  {showSelected && !selected.size
                    ? "还未勾选模型。请在厂商分组中选择。"
                    : "没有匹配的模型。"}
                </p>
              )}
              {visibleGroups.map(({ group, families }) => {
                const items = families.flatMap((family) => family.variants);
                return (
                  <fieldset key={group} className="discovery-group compact-stack">
                    <legend>
                      {group} · {items.length}
                    </legend>
                    {!showSelected && (
                      <label className="discovery-option discovery-select-all">
                        <input
                          type="checkbox"
                          checked={items.every((model) => selected.has(modelKey(model)))}
                          ref={(input) => {
                            if (input)
                              input.indeterminate =
                                items.some((model) => selected.has(modelKey(model))) &&
                                !items.every((model) => selected.has(modelKey(model)));
                          }}
                          onChange={(event) => select(items, event.target.checked)}
                        />
                        <span>全选{needle ? "匹配项" : "本组"}</span>
                      </label>
                    )}
                    {families.map(({ key, name, reference, variants }) => (
                      <fieldset key={key} className="model-family">
                        <legend>
                          <span className="model-group-brand">
                            <ModelBrandIcon group={group} />
                            <span>{name}</span>
                          </span>
                        </legend>
                        <div className="model-family-meta">
                          <ModelCapabilities model={reference} />
                          <ModelUpdated model={reference} />
                        </div>
                        <div className="model-family-variants">
                          {variants.map((model) => (
                            <label
                              className="discovery-option model-family-variant"
                              key={modelKey(model)}
                            >
                              <input
                                type="checkbox"
                                checked={selected.has(modelKey(model))}
                                onChange={(event) => select([model], event.target.checked)}
                              />
                              <span className="word-wrap discovery-model">
                                <span className="catalog-family-tiers">
                                  <ModelTierBadges
                                    model={model}
                                    showDefault={variants.length > 1}
                                  />
                                </span>
                                <code className="caption">{model.remoteModelId}</code>
                              </span>
                            </label>
                          ))}
                        </div>
                      </fieldset>
                    ))}
                  </fieldset>
                );
              })}
            </div>
          </div>
        </div>
      )}
    </fieldset>
  );
}

export function ModelTierBadges({
  model,
  showDefault = false,
}: {
  model: ProviderModel;
  showDefault?: boolean;
}) {
  const tiers = modelTiers(model);
  const effort = tiers.effort;
  const speed = tiers.speed ?? (isFastModel(model) ? "fast" : undefined);
  return (
    <>
      {effort && <Badge>推理 · {effort}</Badge>}
      {speed && <Badge>速度 · {speed === "fast" ? "Fast" : "Tiered"}</Badge>}
      {showDefault && !effort && !speed && <Badge>默认</Badge>}
    </>
  );
}

export function ModelUpdated({ model }: { model: ProviderModel }) {
  const date = model.metadata?.lastUpdated;
  return date ? (
    <span className="caption discovery-date">
      {model.metadata?.match === "base-model" ? "基础型号更新" : "更新"}{" "}
      <time dateTime={date}>{date}</time>
    </span>
  ) : null;
}

export function ModelCapabilities({ model }: { model: ProviderModel }) {
  const metadata = model.metadata;
  const tags = metadata
    ? [
        metadata.tools && "工具调用",
        metadata.reasoning && "推理",
        metadata.images && "图像输入",
        metadata.temperature && "温度参数",
      ].filter(Boolean)
    : [];
  return (
    <span className="caption">
      {metadata?.match === "base-model" && <span title={metadata.catalogId}>基础型号参考 · </span>}
      {tags.length ? tags.join(" · ") : "暂无能力资料"}
    </span>
  );
}
