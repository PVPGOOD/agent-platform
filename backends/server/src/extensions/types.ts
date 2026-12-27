import type { ExtensionPack, ExtensionPackState } from "@agent-platform/api-contracts";
import type { BuiltinMcpRegistry } from "../builtin-mcp.js";
import type { CredentialVault } from "../credentials.js";

export const SETTINGS_KEY = "extensions:config";

export const ALLOWED_GITHUB_ORIGINS = new Set([
  "https://api.github.com",
  "https://github.com",
  "https://release-assets.githubusercontent.com",
  "https://objects.githubusercontent.com",
]);

export interface StoredSettings {
  revision: number;
  repository: string;
  publicKey?: string | null;
  autoCheck: boolean;
}

export interface StoredPackState {
  currentVersion: string | null;
  previousVersion: string | null;
  stagedVersion: string | null;
  stagedSummary: string | null;
  latestVersion: string | null;
  latestArchiveSize: number | null;
  latestBuiltAt: string | null;
  latestNotesUrl: string | null;
  latestArchiveUrl: string | null;
  latestManifestUrl: string | null;
  actionVersion: string | null;
  minPlatformVersion: string | null;
  compatible: boolean;
  downloadReceivedBytes: number;
  downloadTotalBytes: number | null;
  checkedAt: string | null;
  appliedAt: string | null;
  healthOk: boolean | null;
  healthMessage: string | null;
  healthCheckedAt: string | null;
  failedStage: string | null;
  error: string | null;
  state: ExtensionPackState;
}

export interface ExtensionManagerOptions {
  dataDir: string;
  platformVersion?: string;
  defaultRepo?: string;
  defaultPublicKey?: string;
  defaultAutoCheck?: boolean;
  localSkillsDir?: string;
  localMcpCatalog?: string;
  officialDocsMcp?: boolean;
  builtinRegistry?: BuiltinMcpRegistry;
  vault?: CredentialVault;
  fetchImpl?: typeof fetch;
  isIdle?: () => boolean;
  onPackUpdated?: (event: {
    pack: ExtensionPack;
    version: string;
    previousVersion: string | null;
  }) => void;
  /** Allow custom loopback HTTP origin during tests only. */
  allowLoopbackFetch?: boolean;
}

export function emptyPackState(): StoredPackState {
  return {
    currentVersion: null,
    previousVersion: null,
    stagedVersion: null,
    stagedSummary: null,
    latestVersion: null,
    latestArchiveSize: null,
    latestBuiltAt: null,
    latestNotesUrl: null,
    latestArchiveUrl: null,
    latestManifestUrl: null,
    actionVersion: null,
    minPlatformVersion: null,
    compatible: true,
    downloadReceivedBytes: 0,
    downloadTotalBytes: null,
    checkedAt: null,
    appliedAt: null,
    healthOk: null,
    healthMessage: null,
    healthCheckedAt: null,
    failedStage: null,
    error: null,
    state: "idle",
  };
}
