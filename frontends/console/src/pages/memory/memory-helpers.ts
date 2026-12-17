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
export type MemoryTab = "all" | MemoryTier;
export type HorizonFilter = "all" | MemoryHorizonView;
export type ActivationFilter = "all" | MemoryActivationView;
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

export const tabLabels: Record<MemoryTab, string> = {
  all: "全部",
  member: "用户记忆",
  group_short: "群短记忆",
  group_long: "群长记忆",
};

export const heatLabels: Record<MemoryView["heat"], string> = {
  hot: "热",
  warm: "温",
  cooling: "降温",
  cold: "冷",
};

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
