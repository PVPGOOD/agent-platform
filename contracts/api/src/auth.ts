import { z } from "zod";

export const authMethodSchema = z.enum(["session", "api_token"]);
export type AuthMethod = z.infer<typeof authMethodSchema>;

export const authUserSchema = z.object({
  id: z.string(),
  name: z.string(),
  email: z.string().email(),
  image: z.string().nullable().optional(),
  role: z.literal("owner"),
});
export type AuthUser = z.infer<typeof authUserSchema>;

export const authSessionSchema = z.object({
  authenticated: z.boolean(),
  authMethod: authMethodSchema.nullable(),
  user: authUserSchema.nullable(),
  setupRequired: z.boolean(),
});
export type AuthSessionView = z.infer<typeof authSessionSchema>;

export const authSetupSchema = z.object({
  name: z.string().trim().min(1).max(64),
  email: z.string().trim().email().max(128),
  password: z.string().min(8).max(128),
});
export type AuthSetupInput = z.infer<typeof authSetupSchema>;

export const authLoginSchema = z.object({
  email: z.string().trim().email().max(128),
  password: z.string().min(1).max(128),
  rememberMe: z.boolean().optional(),
});
export type AuthLoginInput = z.infer<typeof authLoginSchema>;

export const authChangePasswordSchema = z.object({
  currentPassword: z.string().min(1).max(128),
  newPassword: z.string().min(8).max(128),
  revokeOtherSessions: z.boolean().default(true),
});
export type AuthChangePasswordInput = z.infer<typeof authChangePasswordSchema>;

export const authChangePasswordResultSchema = z.object({
  ok: z.literal(true),
});
export type AuthChangePasswordResult = z.infer<typeof authChangePasswordResultSchema>;

export const authLogoutResultSchema = z.object({
  ok: z.literal(true),
});
export type AuthLogoutResult = z.infer<typeof authLogoutResultSchema>;

export const authSettingsSchema = z.object({
  publicOrigins: z.array(z.string()),
  envOrigins: z.array(z.string()),
});
export type AuthSettingsView = z.infer<typeof authSettingsSchema>;

export const authSettingsUpdateSchema = z.object({
  publicOrigins: z.array(z.string().trim().max(256)).max(32),
});
export type AuthSettingsUpdateInput = z.infer<typeof authSettingsUpdateSchema>;
