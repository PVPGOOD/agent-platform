import { useState } from "react";
import { Search } from "lucide-react";
import {
  blendedPrice,
  sorts,
  visibleEndpoints,
  type Endpoint,
  type Sort,
} from "../../lib/openrouter-endpoints.js";
import { Button } from "../../components/ui/Button.js";

function price(value: number | null) {
  return value == null ? "—" : "$" + value.toLocaleString("en-US", { maximumFractionDigits: 8 });
}

export function UpstreamTable({
  endpoints,
  only,
  multiple,
  toggle,
  recommended,
}: {
  endpoints: Endpoint[];
  only: string[];
  multiple: boolean;
  toggle(tag: string): void;
  recommended: string[];
}) {
  const [query, setQuery] = useState("");
  const [precision, setPrecision] = useState("");
  const [feature, setFeature] = useState("");
  const [sort, setSort] = useState<Sort>("default");
  const precisions = [...new Set(endpoints.map((e) => e.precision ?? "未知"))].sort();
  const tiers = [...new Set(endpoints.map((e) => e.tier).filter((v): v is string => !!v))];
  const list = visibleEndpoints(endpoints, only, { query, precision, feature, sort });
  return (
    <>
      <div className="route-filters">
        <div className="catalog-search">
          <Search size={16} aria-hidden="true" />
          <input
            className="ui-input"
            type="search"
            aria-label="搜索上游"
            placeholder="搜索上游"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
        </div>
        <select
          className="ui-input"
          aria-label="量化精度"
          value={precision}
          onChange={(e) => setPrecision(e.target.value)}
        >
          <option value="">全部精度</option>
          {precisions.map((p) => (
            <option key={p}>{p}</option>
          ))}
        </select>
        <select
          className="ui-input"
          aria-label="上游特色"
          value={feature}
          onChange={(e) => setFeature(e.target.value)}
        >
          <option value="">全部特色</option>
          <option value="selected">仅已选</option>
          <option value="cache">隐式缓存</option>
          <option value="tools">工具调用</option>
          <option value="standard">标准服务</option>
          {tiers.map((t) => (
            <option key={t} value={t}>
              {t.toUpperCase()}
            </option>
          ))}
        </select>
        <select
          className="ui-input"
          aria-label="上游排序"
          value={sort}
          onChange={(e) => setSort(e.target.value as Sort)}
        >
          {Object.entries(sorts).map(([k, v]) => (
            <option key={k} value={k}>
              {v}
            </option>
          ))}
        </select>
      </div>
      <div
        className="route-results"
        role="group"
        aria-label="可选上游"
        key={JSON.stringify([query, precision, feature, sort])}
      >
        <div className="route-grid route-columns caption">
          <span>上游 · {list.length}</span>
          <span>精度与特色</span>
          <span>输入 / 输出</span>
          <span>缓存读取</span>
          <span>首字 / 吞吐</span>
          <span>可用率</span>
        </div>
        {list.map((e) => (
          <label className="route-grid route-choice" key={e.tag}>
            <span className="route-vendor">
              <input
                type={multiple ? "checkbox" : "radio"}
                name="upstream"
                checked={only.includes(e.tag)}
                onChange={() => toggle(e.tag)}
                aria-label={e.tag}
              />
              <span className="word-wrap">
                {e.name}
                <small>{e.tag}</small>
              </span>
            </span>
            <span className="route-traits">
              {e.precision && <span>{e.precision}</span>}
              {e.tier && <span>{e.tier.toUpperCase()}</span>}
              {e.implicit && <span>隐式缓存</span>}
              {e.tools && <span>工具</span>}
              {recommended.includes(e.tag) && (
                <span className="route-pick">{recommended[0] === e.tag ? "首选" : "备选"}</span>
              )}
              {!e.precision && !e.tier && !e.implicit && !e.tools && "—"}
            </span>
            <span className="numeric" data-title="输入 / 输出">
              {price(e.inputPerMillion)}
              <small>{price(e.outputPerMillion)}</small>
            </span>
            <span className="numeric" data-title="缓存读取">
              {price(e.readPerMillion)}
              <small title="按 90% 缓存命中估算的平均输入价格">估 {price(blendedPrice(e))}</small>
            </span>
            <span className="numeric" data-title="首字 / 吞吐">
              {e.latencyMs === null ? "—" : Math.round(e.latencyMs) + " ms"}
              <small>{e.throughput === null ? "—" : Math.round(e.throughput) + " t/s"}</small>
            </span>
            <span className="numeric" data-title="可用率">
              {e.uptime === null ? "—" : Number(e.uptime.toFixed(2)) + "%"}
            </span>
          </label>
        ))}
        {!list.length && (
          <div className="route-empty">
            <span role="status">没有符合条件的上游</span>
            <Button
              onClick={() => {
                setQuery("");
                setPrecision("");
                setFeature("");
              }}
            >
              清空筛选
            </Button>
          </div>
        )}
      </div>
      <p className="caption">
        美元 / 百万 token · 估价按 90% 命中计算，仅含输入和缓存读取。首字延迟与吞吐为近 30
        分钟中位数，可用率取同一时段。— 表示未上报。
      </p>
    </>
  );
}
