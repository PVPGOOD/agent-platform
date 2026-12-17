import { createPrivateKey, createPublicKey, sign, verify } from "node:crypto";

export const versionPattern = /^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
export const digestPattern = /^[a-f0-9]{64}$/;
export const repositoryPattern = /^[\w.-]+\/[\w.-]+$/;
export const maxArchiveSize = 256 * 1024 * 1024;
export const supportedPlatforms = ["macos-arm64", "macos-x64", "windows-x64", "linux-x64"];

export function buildDirectory(version, digest) {
  if (!versionPattern.test(version) || (digest != null && !digestPattern.test(digest)))
    throw new Error("Invalid installed build");
  return digest ? `${version}-${digest}` : version;
}

export function currentPlatformKey(platform = process.platform, arch = process.arch) {
  const os =
    platform === "darwin"
      ? "macos"
      : platform === "win32"
        ? "windows"
        : platform === "linux"
          ? "linux"
          : null;
  if (!os) return "macos-x64";
  const key = `${os}-${arch}`;
  return supportedPlatforms.includes(key) ? key : "macos-x64";
}

export function archiveName(version, platformKey = "macos-x64") {
  if (!versionPattern.test(version)) throw new Error("Invalid release version");
  if (!supportedPlatforms.includes(platformKey))
    throw new Error(`Unsupported release platform: ${platformKey}`);
  return `agent-platform-${version}-${platformKey}.tar.gz`;
}

function payload(value) {
  return Buffer.from(JSON.stringify(value));
}

export function signManifest(manifest, key) {
  const privateKey = createPrivateKey({
    key: Buffer.from(key, "base64"),
    format: "der",
    type: "pkcs8",
  });
  if (privateKey.asymmetricKeyType !== "ed25519") throw new Error("Expected Ed25519 signing key");
  return { ...manifest, signature: sign(null, payload(manifest), privateKey).toString("base64") };
}

function isValidPlatformAsset(version, platformKey, asset) {
  return (
    supportedPlatforms.includes(platformKey) &&
    asset?.file === archiveName(version, platformKey) &&
    typeof asset.sha256 === "string" &&
    digestPattern.test(asset.sha256) &&
    Number.isSafeInteger(asset.size) &&
    asset.size > 0 &&
    asset.size <= maxArchiveSize &&
    (asset.builtAt === undefined ||
      (typeof asset.builtAt === "string" && Number.isFinite(Date.parse(asset.builtAt))))
  );
}

export function parseManifest(text, repository, key, platformKey = currentPlatformKey()) {
  const { signature, ...manifest } = JSON.parse(text);
  if (key) {
    const publicKey = createPublicKey({
      key: Buffer.from(key, "base64"),
      format: "der",
      type: "spki",
    });
    if (
      publicKey.asymmetricKeyType !== "ed25519" ||
      typeof signature !== "string" ||
      !verify(null, payload(manifest), publicKey, Buffer.from(signature, "base64"))
    )
      throw new Error("Invalid release signature");
  }
  const { version, platforms, commit, buildTime } = manifest;
  const entries = platforms && typeof platforms === "object" ? Object.entries(platforms) : [];
  const selectedKey =
    platforms && typeof platforms === "object"
      ? platformKey in platforms
        ? platformKey
        : "macos-x64" in platforms
          ? "macos-x64"
          : null
      : null;
  const asset = selectedKey ? platforms[selectedKey] : undefined;
  if (
    manifest.repository !== repository ||
    typeof version !== "string" ||
    !versionPattern.test(version) ||
    typeof commit !== "string" ||
    !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(commit) ||
    typeof buildTime !== "string" ||
    !Number.isFinite(Date.parse(buildTime)) ||
    !entries.length ||
    !entries.every(([entryKey, entryAsset]) =>
      isValidPlatformAsset(version, entryKey, entryAsset),
    ) ||
    !selectedKey ||
    !asset
  )
    throw new Error("Invalid release manifest");
  return {
    version,
    commit,
    builtAt: asset.builtAt,
    sha256: asset.sha256,
    size: asset.size,
    file: asset.file,
    platform: selectedKey,
  };
}

export function legacyManifest(text, key, platformKey = currentPlatformKey()) {
  if (key) throw new Error("Signed release manifest required");
  const entries = text
    .trim()
    .split(/\r?\n/)
    .flatMap((line) => {
      const match = /^([a-f0-9]{64})\s+(agent-platform-(v[\d.]+)-([a-z0-9-]+)\.tar\.gz)$/.exec(
        line,
      );
      return match && versionPattern.test(match[3]) && supportedPlatforms.includes(match[4])
        ? [{ version: match[3], sha256: match[1], file: match[2], platform: match[4] }]
        : [];
    });
  if (!entries.length) throw new Error("Missing or ambiguous release checksum");
  const matched =
    entries.find((entry) => entry.platform === platformKey) ??
    entries.find((entry) => entry.platform === "macos-x64");
  if (!matched) throw new Error("Missing or ambiguous release checksum");
  if (entries.filter((entry) => entry.platform === matched.platform).length !== 1)
    throw new Error("Missing or ambiguous release checksum");
  return { version: matched.version, sha256: matched.sha256, file: matched.file };
}
