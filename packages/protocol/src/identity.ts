export type Role = "owner" | "admin" | "member";

const ranks: Record<Role, number> = { member: 0, admin: 1, owner: 2 };
export const hasRole = (actual: Role, required: Role): boolean => ranks[actual] >= ranks[required];
