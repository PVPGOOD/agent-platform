import { useState } from "react";
import { modelGroup, type ModelView } from "@agent-platform/api-contracts";
import { ChevronLeft, ChevronRight, LockKeyhole, Search } from "lucide-react";
import { ModelBrandIcon } from "../../components/ModelBrandIcon.js";
import { Button } from "../../components/ui/Button.js";

function brandOf(m: ModelView) {
  const brand = modelGroup(m);
  return brand === "其他模型" ? m.remoteModelId.split("/").at(-2) || brand : brand;
}

export function RouteModels({
  models,
  model,
  routes,
  select,
}: {
  models: ModelView[];
  model: ModelView;
  routes: Map<string, string[]>;
  select(id: string): void;
}) {
  const [query, setQuery] = useState("");
  const [manual, setManual] = useState(false);
  const [group, setGroup] = useState<string | null>(null);
  const search = query.trim().toLowerCase();
  const drill = search ? null : group;
  const overview = !manual && !search && !drill;
  function switchTab(next: boolean) {
    setManual(next);
    setGroup(null);
    setQuery("");
  }
  const visible = models
    .filter(
      (m) =>
        (!drill || brandOf(m) === drill) &&
        (!manual || routes.has(m.remoteModelId)) &&
        [m.name, m.remoteModelId, brandOf(m)].join(" ").toLowerCase().includes(search),
    )
    .sort((a, b) => Number(routes.has(b.remoteModelId)) - Number(routes.has(a.remoteModelId)));

  const byBrand = new Map<string, ModelView[]>();
  for (const m of visible) {
    const key = brandOf(m);
    const items = byBrand.get(key);
    if (items) items.push(m);
    else byBrand.set(key, [m]);
  }
  const groups = [...byBrand].sort(([a], [b]) => a.localeCompare(b, "en"));
  return (
    <aside className="route-rail">
      <div className="catalog-search">
        <Search size={16} aria-hidden="true" />
        <input
          type="search"
          className="ui-input"
          aria-label="搜索路由模型"
          placeholder="搜索所有厂商、模型或 ID"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
      </div>
      <div className="route-tabs">
        <Button variant="ghost" aria-pressed={!manual} onClick={() => switchTab(false)}>
          全部 {models.length}
        </Button>
        <Button variant="ghost" aria-pressed={manual} onClick={() => switchTab(true)}>
          手动 {routes.size}
        </Button>
      </div>
      {drill && (
        <button
          type="button"
          className="route-back"
          onClick={() => setGroup(null)}
          aria-label="返回厂商列表"
        >
          <ChevronLeft size={16} />
          <ModelBrandIcon group={drill} size={16} />
          {drill}
          <span>{visible.length}</span>
        </button>
      )}
      <nav
        key={drill ?? (manual ? "manual" : search ? "search" : "vendors")}
        aria-label={overview ? "模型厂商" : "路由模型"}
      >
        {overview
          ? groups.map(([brand, items]) => {
              const count = items.filter((m) => routes.has(m.remoteModelId)).length;
              return (
                <button
                  className="route-model route-brand"
                  type="button"
                  key={brand}
                  aria-current={brand === brandOf(model)}
                  onClick={() => setGroup(brand)}
                >
                  <ModelBrandIcon group={brand} size={16} />
                  <span>{brand}</span>
                  {count > 0 && <span className="route-count">手动 {count}</span>}
                  <span className="caption">{items.length}</span>
                  <ChevronRight size={14} aria-hidden="true" />
                </button>
              );
            })
          : visible.map((m) => {
              const selected = routes.get(m.remoteModelId);
              return (
                <button
                  key={m.id}
                  type="button"
                  className="route-model"
                  title={m.remoteModelId}
                  aria-pressed={m.id === model.id}
                  onClick={() => {
                    select(m.id);
                  }}
                >
                  {!drill && <ModelBrandIcon group={modelGroup(m)} size={16} />}
                  <span>
                    <span>{drill ? m.name.replace(/^[^:]+: +/, "") : m.name}</span>
                    <small>{selected?.length === 1 ? selected[0] : m.remoteModelId}</small>
                  </span>
                  {selected && (
                    <span className="route-count">
                      {selected.length === 1 ? (
                        <LockKeyhole size={13} aria-label="锁定" />
                      ) : (
                        "手动 " + selected.length
                      )}
                    </span>
                  )}
                </button>
              );
            })}
        {!visible.length && (
          <p className="caption" role="status">
            {manual && !routes.size ? "尚未指定上游，切到全部选择模型。" : "未找到匹配模型"}
          </p>
        )}
      </nav>
    </aside>
  );
}
