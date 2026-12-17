import { z } from "zod";

const roleSchema = z.enum(["owner", "admin", "member"]);

export const platformUserAccountSchema = z.object({
  accountId: z.string(),
  platformUserId: z.string(),
  platform: z.string(),
  externalUserId: z.string(),
  nickname: z.string(),
  lastSeenAt: z.string(),
  groups: z.array(
    z.object({
      conversationKey: z.string(),
      name: z.string(),
      externalGroupId: z.string(),
    }),
  ),
});

export const platformUserSchema = z.object({
  id: z.string(),
  displayName: z.string(),
  role: roleSchema,
  notes: z.string(),
  revision: z.number().int().positive(),
  createdAt: z.string(),
  updatedAt: z.string(),
  accounts: z.array(platformUserAccountSchema),
  activeMemoryCount: z.number().int().nonnegative(),
  retiredMemoryCount: z.number().int().nonnegative(),
});

export const platformUserCreateSchema = z.strictObject({
  displayName: z.string().trim().min(1).max(120),
  role: roleSchema.optional(),
  notes: z.string().trim().max(500).optional(),
});

export const platformUserPatchSchema = z.strictObject({
  revision: z.number().int().positive(),
  displayName: z.string().trim().min(1).max(120).optional(),
  role: roleSchema.optional(),
  notes: z.string().trim().max(500).optional(),
});

export const platformUserBindAccountSchema = z.strictObject({
  accountId: z.string().trim().min(1).max(1024),
  consolidateMemory: z.boolean().optional(),
});

export const userConsolidationResultSchema = z.object({
  consolidated: z.boolean(),
  updated: z.number().int().nonnegative(),
  retired: z.number().int().nonnegative(),
  usedModel: z.boolean(),
});

export const platformUserBindResultSchema = z.object({
  mergeId: z.string().nullable(),
  user: platformUserSchema,
  previousUserId: z.string().nullable(),
  migratedMemoryCount: z.number().int().nonnegative(),
  consolidation: userConsolidationResultSchema.nullable(),
});

export const userMergeRecordSchema = z.object({
  id: z.string(),
  targetUserId: z.string(),
  targetName: z.string(),
  sourceUserId: z.string(),
  sourceName: z.string(),
  movedAccountId: z.string(),
  movedAccountLabel: z.string(),
  migratedMemoryCount: z.number().int().nonnegative(),
  consolidated: z.boolean(),
  createdAt: z.string(),
});

export const userMergeUndoResultSchema = z.object({
  mergeId: z.string(),
  restoredUser: platformUserSchema,
  targetUser: platformUserSchema.nullable(),
  restoredMemoryCount: z.number().int().nonnegative(),
});

export const platformUserDeleteResultSchema = z.object({ deleted: z.literal(true) });

export const platformGroupMemberSchema = z.object({
  accountId: z.string(),
  platformUserId: z.string().nullable(),
  displayName: z.string(),
  accountNickname: z.string(),
  externalUserId: z.string(),
  platform: z.string(),
  role: z.string(),
  groupRole: z.string().nullable(),
  lastSeenAt: z.string(),
});

export const platformGroupSchema = z.object({
  conversationKey: z.string(),
  connectorId: z.string(),
  platform: z.string(),
  externalGroupId: z.string(),
  kind: z.enum(["group", "private"]),
  name: z.string(),
  nameLocked: z.boolean(),
  notes: z.string(),
  updateNotices: z.boolean(),
  revision: z.number().int().positive(),
  lastActiveAt: z.string(),
  memberCount: z.number().int().nonnegative(),
  activeMemoryCount: z.number().int().nonnegative(),
  members: z.array(platformGroupMemberSchema),
});

export const platformGroupPatchSchema = z.strictObject({
  revision: z.number().int().positive(),
  name: z.string().trim().min(1).max(120).optional(),
  notes: z.string().trim().max(500).optional(),
  updateNotices: z.boolean().optional(),
});

export type PlatformUserAccountView = z.infer<typeof platformUserAccountSchema>;
export type PlatformUserView = z.infer<typeof platformUserSchema>;
export type PlatformUserCreate = z.infer<typeof platformUserCreateSchema>;
export type PlatformUserPatch = z.infer<typeof platformUserPatchSchema>;
export type PlatformUserBindResult = z.infer<typeof platformUserBindResultSchema>;
export type UserMergeRecordView = z.infer<typeof userMergeRecordSchema>;
export type UserMergeUndoView = z.infer<typeof userMergeUndoResultSchema>;
export type UserConsolidationView = z.infer<typeof userConsolidationResultSchema>;
export type PlatformGroupMemberView = z.infer<typeof platformGroupMemberSchema>;
export type PlatformGroupView = z.infer<typeof platformGroupSchema>;
export type PlatformGroupPatch = z.infer<typeof platformGroupPatchSchema>;
