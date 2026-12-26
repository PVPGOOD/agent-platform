import { z } from "zod";

export const extensionPackSchema = z.enum(["skills", "mcp"]);
export type ExtensionPack = z.infer<typeof extensionPackSchema>;

export const extensionSourceSchema = z.enum(["bundled", "pack", "local"]);
export type ExtensionSource = z.infer<typeof extensionSourceSchema>;

export const extensionSettingsSchema = z.strictObject({
  revision: z.number().int().positive(),
  repository: z.string(),
  hasPublicKey: z.boolean(),
  publicKey: z.string().optional(),
  autoCheck: z.boolean(),
});
export type ExtensionSettingsView = z.infer<typeof extensionSettingsSchema>;

export const extensionSettingsPatchSchema = z.strictObject({
  revision: z.number().int().positive(),
  repository: z
    .string()
    .trim()
    .refine((val) => val === "" || /^[\w.-]+\/[\w.-]+$/.test(val), "请输入 owner/repo 格式"),
  publicKey: z.string().trim().max(512).nullable().optional(),
  autoCheck: z.boolean().optional(),
});
export type ExtensionSettingsPatch = z.infer<typeof extensionSettingsPatchSchema>;

export const extensionPackStateSchema = z.enum([
  "idle",
  "checking",
  "update_available",
  "downloading",
  "verifying",
  "ready_to_apply",
  "applying",
  "health_checking",
  "healthy",
  "rolled_back",
  "failed",
]);
export type ExtensionPackState = z.infer<typeof extensionPackStateSchema>;

export const extensionPackStatusSchema = z.strictObject({
  pack: extensionPackSchema,
  repository: z.string(),
  currentVersion: z.string().nullable(),
  currentSource: extensionSourceSchema,
  previousVersion: z.string().nullable(),
  stagedVersion: z.string().nullable(),
  stagedSummary: z.string().nullable(),
  latestVersion: z.string().nullable(),
  latestArchiveSize: z.number().int().min(0).nullable(),
  latestBuiltAt: z.string().nullable(),
  latestNotesUrl: z.string().nullable(),
  actionVersion: z.string().nullable(),
  minPlatformVersion: z.string().nullable(),
  compatible: z.boolean(),
  updateAvailable: z.boolean(),
  state: extensionPackStateSchema,
  downloadReceivedBytes: z.number().int().min(0),
  downloadTotalBytes: z.number().int().min(0).nullable(),
  checkedAt: z.string().nullable(),
  appliedAt: z.string().nullable(),
  healthOk: z.boolean().nullable(),
  healthMessage: z.string().nullable(),
  healthCheckedAt: z.string().nullable(),
  failedStage: z.string().nullable(),
  error: z.string().nullable(),
  hasSignatureKey: z.boolean(),
  itemCount: z.number().int().min(0),
  summary: z.string(),
});
export type ExtensionPackStatus = z.infer<typeof extensionPackStatusSchema>;

export const extensionsOverviewSchema = z.strictObject({
  settings: extensionSettingsSchema,
  packs: z.strictObject({
    skills: extensionPackStatusSchema,
    mcp: extensionPackStatusSchema,
  }),
});
export type ExtensionsOverview = z.infer<typeof extensionsOverviewSchema>;

export const skillItemViewSchema = z.strictObject({
  name: z.string(),
  kind: z.enum(["system", "ondemand"]),
  category: z.string().optional(),
  folder: z.string().optional(),
  title: z.string(),
  whenToUse: z.string(),
  agents: z.array(z.string()),
  references: z.array(z.string()),
  source: extensionSourceSchema,
  version: z.string().optional(),
});
export type SkillItemView = z.infer<typeof skillItemViewSchema>;

export const skillsCatalogSchema = z.strictObject({
  generation: z.number().int().min(0),
  bundledCount: z.number().int().min(0),
  packCount: z.number().int().min(0),
  localCount: z.number().int().min(0),
  skills: z.array(skillItemViewSchema),
});
export type SkillsCatalog = z.infer<typeof skillsCatalogSchema>;
