import type { OpenRouterUpstreams } from "@agent-platform/api-contracts";

export type Endpoint = OpenRouterUpstreams["endpoints"][number];

const presets = new Map([
  ["qwen/qwen4-35b-a3b", ["inworld/us", "primeintellect/fp8", "morph/fp8", "primeintellect/flex"]],
  ["deepseek/deepseek-v4.1-flash", ["coreweave/fp8", "cohere/fp8", "deepinfra/fp8", "river"]],
]);

export function suggestedTags(model: string, endpoints: Endpoint[]) {
  return (presets.get(model) ?? []).filter((tag) =>
    endpoints.some((e) => e.tag === tag && e.tools && e.implicit),
  );
}

export function blendedPrice(e: Endpoint) {
  return e.readPerMillion === null || e.inputPerMillion === null
    ? null
    : (e.inputPerMillion + 9 * e.readPerMillion) / 10;
}

export const sorts = {
  default: "已选优先",
  blended: "90% 命中价 ↑",
  inputPerMillion: "输入价格 ↑",
  outputPerMillion: "输出价格 ↑",
  readPerMillion: "缓存读取价 ↑",
  latencyMs: "首 token 延迟 ↑",
  throughput: "吞吐量 ↓",
  uptime: "可用率 ↓",
};
export type Sort = keyof typeof sorts;
export function visibleEndpoints(
  endpoints: Endpoint[],
  only: string[],
  filters: { precision: string; feature: string; sort: Sort; query: string },
) {
  const { precision, feature, sort, query } = filters;
  const list = endpoints.filter(
    (e) =>
      (!precision || (e.precision ?? "未知") === precision) &&
      (!feature ||
        (feature === "cache"
          ? e.implicit
          : feature === "tools"
            ? e.tools
            : feature === "selected"
              ? only.includes(e.tag)
              : feature === "standard"
                ? !e.tier
                : e.tier === feature)) &&
      [e.name, e.tag].join(" ").toLowerCase().includes(query.trim().toLowerCase()),
  );
  if (sort === "default")
    return list.sort((a, b) => Number(only.includes(b.tag)) - Number(only.includes(a.tag)));
  const value = (e: Endpoint) => (sort === "blended" ? blendedPrice(e) : e[sort]);
  const direction = sort === "throughput" || sort === "uptime" ? -1 : 1;
  return list.sort((a, b) => {
    const av = value(a),
      bv = value(b);
    if (av == null || bv == null) return Number(av == null) - Number(bv == null);
    return (av - bv) * direction;
  });
}
