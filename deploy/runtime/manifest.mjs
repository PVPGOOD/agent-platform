import { createPrivateKey, createPublicKey, sign, verify } from "node:crypto";

export const versionPattern = /^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
export const repositoryPattern = /^[\w.-]+\/[\w.-]+$/;
export const maxArchiveSize = 256 * 1024 * 1024;

export function archiveName(version) {
  if (!versionPattern.test(version)) throw new Error("Invalid release version");
  return `agent-platform-${version}-macos-x64.tar.gz`;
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

export function parseManifest(text, repository, key) {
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
  const asset = platforms?.["macos-x64"];
  if (
    manifest.repository !== repository ||
    typeof version !== "string" ||
    typeof commit !== "string" ||
    !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(commit) ||
    typeof buildTime !== "string" ||
    !Number.isFinite(Date.parse(buildTime)) ||
    asset?.file !== archiveName(version) ||
    typeof asset.sha256 !== "string" ||
    !/^[a-f0-9]{64}$/.test(asset.sha256) ||
    !Number.isSafeInteger(asset.size) ||
    asset.size <= 0 ||
    asset.size > maxArchiveSize
  )
    throw new Error("Invalid release manifest");
  return { version, sha256: asset.sha256, size: asset.size };
}

export function legacyManifest(text, key) {
  if (key) throw new Error("Signed release manifest required");
  const entries = text
    .trim()
    .split(/\r?\n/)
    .flatMap((line) => {
      const match = /^([a-f0-9]{64})\s+agent-platform-(v[\d.]+)-macos-x64\.tar\.gz$/.exec(line);
      return match && versionPattern.test(match[2])
        ? [{ version: match[2], sha256: match[1] }]
        : [];
    });
  if (entries.length !== 1) throw new Error("Missing or ambiguous release checksum");
  return entries[0];
}
