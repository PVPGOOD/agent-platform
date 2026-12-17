import type { PlatformUserView } from "@agent-platform/api-contracts";

export type RoleKey = PlatformUserView["role"];

export const roleLabels: Record<RoleKey, string> = {
  owner: "所有者",
  admin: "管理员",
  member: "成员",
};

const rolePriority: Record<RoleKey, number> = {
  owner: 3,
  admin: 2,
  member: 1,
};

export const roleTones: Record<RoleKey, "accent" | "warning" | "neutral"> = {
  owner: "accent",
  admin: "warning",
  member: "neutral",
};

export const roleOptions = [
  { value: "member", label: "成员（member）" },
  { value: "admin", label: "管理员（admin）" },
  { value: "owner", label: "所有者（owner）" },
];

function comparePrimaryPriority(a: PlatformUserView, b: PlatformUserView): number {
  return (
    rolePriority[b.role] - rolePriority[a.role] ||
    b.activeMemoryCount + b.retiredMemoryCount - (a.activeMemoryCount + a.retiredMemoryCount) ||
    b.accounts.length - a.accounts.length ||
    a.createdAt.localeCompare(b.createdAt)
  );
}

export function partitionUsersByUniqueness(users: readonly PlatformUserView[]) {
  const groups = new Map<string, PlatformUserView[]>();
  for (const u of users) {
    const key = u.displayName.trim().toLowerCase() || u.id;
    const list = groups.get(key) ?? [];
    list.push(u);
    groups.set(key, list);
  }
  const primaryUsers: PlatformUserView[] = [];
  const secondaryUsers: PlatformUserView[] = [];
  const primaryByName = new Map<string, PlatformUserView>();
  for (const [key, list] of groups.entries()) {
    const sorted = [...list].sort(comparePrimaryPriority);
    const head = sorted[0]!;
    primaryUsers.push(head);
    primaryByName.set(key, head);
    for (const extra of sorted.slice(1)) {
      secondaryUsers.push(extra);
    }
  }
  primaryUsers.sort(
    (a, b) =>
      rolePriority[b.role] - rolePriority[a.role] ||
      b.activeMemoryCount - a.activeMemoryCount ||
      a.displayName.localeCompare(b.displayName),
  );
  return { primaryUsers, secondaryUsers, primaryByName };
}
