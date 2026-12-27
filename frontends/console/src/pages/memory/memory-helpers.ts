import type {
  MemoryActivationView,
  MemoryHorizonView,
  MemoryScopeModeView,
  MemoryView,
} from "@agent-platform/api-contracts";

export const kinds: Record<MemoryView["kind"], string> = {
  profile: "用户画像",
  preference: "偏好与雷点",
  summary: "话题概览",
  consensus: "群共识",
  background: "群背景",
  decision: "群决定",
};

export const horizonLabels: Record<MemoryHorizonView, string> = {
  short: "短期 48h",
  medium: "中期 14d",
  long: "长期 60d",
};

export const activationLabels: Record<MemoryActivationView, string> = {
  global: "全局常驻",
  contextual: "按需渐进",
};

export const scopeModeLabels: Record<MemoryScopeModeView, string> = {
  global: "跨会话全局",
  conversation: "仅本会话",
};

export const memberKinds = ["profile", "preference"] as const;
export const groupShortKinds = ["summary"] as const;
export const groupLongKinds = ["consensus", "background", "decision"] as const;
export const groupKinds = [...groupShortKinds, ...groupLongKinds] as const;

export type ViewMode = "users" | "conversations";
export type MemoryTier = "member" | "group_short" | "group_long";
export type MemoryV2Layer = "all" | "core" | "index" | "ephemeral" | "group" | "digests";
export type SortMode = "weight" | "recent";
export type MemoryEditorTarget = MemoryView | MemoryTier | { tier: "member"; subject: string };

export interface MemoryConversationOption {
  id: string;
  name: string;
  kind: string;
  activeMemoryCount?: number;
}

export const tierOf = (item: MemoryView): MemoryTier =>
  item.subject !== "group" ? "member" : item.kind === "summary" ? "group_short" : "group_long";

/** Maps a memory entry onto the v2 physical storage tier (`core` / `index` / `ephemeral`). */
export function v2TierOf(item: MemoryView): "core" | "index" | "ephemeral" {
  if (item.horizon === "short") return "ephemeral";
  if (item.activation === "global") return "core";
  return "index";
}

export const v2TierLabels: Record<"core" | "index" | "ephemeral", string> = {
  core: "核心",
  index: "索引",
  ephemeral: "短期",
};

export const v2LayerLabels: Record<MemoryV2Layer, string> = {
  all: "全部",
  core: "核心常驻",
  index: "按需索引",
  ephemeral: "短期动态",
  group: "群共识与背景",
  digests: "滚动摘要",
};

export const heatLabels: Record<MemoryView["heat"], string> = {
  hot: "热",
  warm: "温",
  cooling: "降温",
  cold: "冷",
};

export function collectTopicCounts(
  items: readonly MemoryView[],
  limit = 10,
): Array<{ tag: string; count: number }> {
  const counts = new Map<string, number>();
  for (const item of items) {
    for (const tag of item.tags) {
      const clean = tag.trim();
      if (!clean) continue;
      counts.set(clean, (counts.get(clean) ?? 0) + 1);
    }
  }
  return [...counts.entries()]
    .map(([tag, count]) => ({ tag, count }))
    .sort((a, b) => b.count - a.count || a.tag.localeCompare(b.tag, "zh-CN"))
    .slice(0, limit);
}

export function parseTagsInput(raw: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of raw.split(/[,，、\s]+/)) {
    const clean = part.trim().slice(0, 24);
    if (!clean) continue;
    const key = clean.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(clean);
    if (out.length >= 8) break;
  }
  return out;
}
