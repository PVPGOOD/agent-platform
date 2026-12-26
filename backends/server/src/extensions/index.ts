export { ExtensionManager, type ExtensionManagerOptions } from "./manager.js";
export {
  EXTENSION_STAGE_LABELS,
  EXTENSION_TRANSITIONS,
  canTransition,
  nextLifecycleState,
} from "./lifecycle.js";
export {
  MAX_PACK_ARCHIVE_BYTES,
  compareSemver,
  extensionManifestSchema,
  extractLatestReleaseForPack,
  isPlatformCompatible,
  parseExtensionManifest,
  verifyManifestSignature,
  type ExtensionManifest,
} from "./manifest.js";
