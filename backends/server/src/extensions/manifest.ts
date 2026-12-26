import { execFile } from "node:child_process";
import { createHash, createPublicKey, verify } from "node:crypto";
import { createReadStream } from "node:fs";
import { promisify } from "node:util";
import { z } from "zod";
import type { ExtensionPack } from "@agent-platform/api-contracts";

const execFileAsync = promisify(execFile);

export const versionPattern = /^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
export const bareSemverPattern = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
export const repositoryPattern = /^[\w.-]+\/[\w.-]+$/;
export const MAX_PACK_ARCHIVE_BYTES = 20 * 1024 * 1024;
export const MAX_PACK_FILES = 500;
export const NEUTRAL_USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

const ALLOWED_SKILL_EXTENSIONS = new Set([".md"]);
const ALLOWED_MCP_EXTENSIONS = new Set([".json"]);
const ALLOWED_MCP_PLUGIN_EXTENSIONS = new Set([".mjs", ".json"]);

export const extensionManifestSchema = z.strictObject({
  pack: z.enum(["skills", "mcp"]),
  repository: z.string().regex(repositoryPattern),
  version: z.string().regex(versionPattern),
  schemaVersion: z.literal(1),
  minPlatformVersion: z.string().regex(bareSemverPattern).nullable().optional(),
  maxPlatformVersion: z.string().regex(bareSemverPattern).nullable().optional(),
  commit: z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/),
  builtAt: z.string().refine((v) => Number.isFinite(Date.parse(v)), "Invalid builtAt timestamp"),
  asset: z.strictObject({
    file: z.string().min(1).max(128),
    sha256: z.string().regex(/^[a-f0-9]{64}$/),
    size: z.number().int().positive().max(MAX_PACK_ARCHIVE_BYTES),
  }),
  signature: z.string().min(1).optional(),
});
export type ExtensionManifest = z.infer<typeof extensionManifestSchema>;

export function compareSemver(a: string, b: string): number {
  const norm = (raw: string) =>
    raw
      .replace(/^v/, "")
      .split(".")
      .map((p) => BigInt(p || "0"));
  const left = norm(a);
  const right = norm(b);
  for (let i = 0; i < 3; i++) {
    const l = left[i] ?? 0n;
    const r = right[i] ?? 0n;
    if (l !== r) return l > r ? 1 : -1;
  }
  return 0;
}

export function isPlatformCompatible(
  platformVersion: string | undefined,
  minVersion?: string | null,
  maxVersion?: string | null,
): boolean {
  if (!platformVersion) return true;
  const normalized = platformVersion.replace(/^v/, "");
  if (!bareSemverPattern.test(normalized)) return true;
  if (minVersion && bareSemverPattern.test(minVersion) && compareSemver(normalized, minVersion) < 0)
    return false;
  if (maxVersion && bareSemverPattern.test(maxVersion) && compareSemver(normalized, maxVersion) > 0)
    return false;
  return true;
}

export function verifyManifestSignature(
  manifest: ExtensionManifest,
  publicKeyBase64: string,
): boolean {
  if (!manifest.signature) return false;
  const publicKey = createPublicKey({
    key: Buffer.from(publicKeyBase64, "base64"),
    format: "der",
    type: "spki",
  });
  if (publicKey.asymmetricKeyType !== "ed25519") {
    throw new Error("Expected Ed25519 public key (SPKI DER base64)");
  }
  const { signature, ...unsigned } = manifest;
  return verify(
    null,
    Buffer.from(JSON.stringify(unsigned)),
    publicKey,
    Buffer.from(signature, "base64"),
  );
}

export function parseExtensionManifest(
  rawText: string,
  expectedPack: ExtensionPack,
  expectedRepository: string,
  publicKey?: string,
): ExtensionManifest {
  const parsed = extensionManifestSchema.parse(JSON.parse(rawText));
  if (parsed.pack !== expectedPack) {
    throw new Error(`Extension pack mismatch: expected ${expectedPack}, got ${parsed.pack}`);
  }
  if (parsed.repository !== expectedRepository) {
    throw new Error(`Extension repository mismatch: expected ${expectedRepository}`);
  }
  if (parsed.asset.file !== `${expectedPack}-${parsed.version}.tar.gz`) {
    throw new Error(`Unexpected archive filename: ${parsed.asset.file}`);
  }
  if (publicKey?.trim() && !verifyManifestSignature(parsed, publicKey.trim())) {
    throw new Error("Invalid extension pack Ed25519 signature");
  }
  return parsed;
}

export async function sha256File(filePath: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(filePath)) hash.update(chunk);
  return hash.digest("hex");
}

function extOf(entry: string): string {
  const idx = entry.lastIndexOf(".");
  return idx >= 0 ? entry.slice(idx).toLowerCase() : "";
}

/** Inspect tar entries before extraction to reject traversal, absolute paths, and unexpected files. */
export async function validateArchiveEntries(
  archivePath: string,
  pack: ExtensionPack,
): Promise<void> {
  const { stdout } = await execFileAsync("tar", ["-tzf", archivePath], {
    timeout: 20_000,
    windowsHide: true,
    maxBuffer: 2 * 1024 * 1024,
  });
  const entries = stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  if (!entries.length) throw new Error("Archive is empty");
  if (entries.length > MAX_PACK_FILES * 2) {
    throw new Error(`Archive contains too many entries (${entries.length})`);
  }
  const allowedExt = pack === "skills" ? ALLOWED_SKILL_EXTENSIONS : ALLOWED_MCP_EXTENSIONS;
  for (const rawEntry of entries) {
    const normalized = rawEntry.replace(/\\/g, "/");
    if (normalized.startsWith("/") || /^[A-Za-z]:/.test(normalized)) {
      throw new Error(`Unsafe absolute path in archive: ${rawEntry}`);
    }
    const parts = normalized.split("/");
    if (parts.includes("..")) {
      throw new Error(`Path traversal not allowed in archive: ${rawEntry}`);
    }
    if (normalized.endsWith("/")) continue;
    const base = parts.at(-1) ?? "";
    if (base === "VERSION" || base === "PACK") continue;
    if (parts[0] !== pack) {
      throw new Error(`Unexpected top-level entry in archive: ${rawEntry}`);
    }
    const isPluginEntry =
      pack === "mcp" && parts[1] === "plugins" && parts.length >= 4 && parts.length <= 5;
    const ext = extOf(base);
    if (isPluginEntry ? !ALLOWED_MCP_PLUGIN_EXTENSIONS.has(ext) : !allowedExt.has(ext)) {
      throw new Error(`Disallowed file type in ${pack} archive: ${rawEntry}`);
    }
  }
}

export async function extractArchiveSafe(
  archivePath: string,
  destinationDir: string,
  pack: ExtensionPack,
): Promise<void> {
  await validateArchiveEntries(archivePath, pack);
  await execFileAsync("tar", ["-xzf", archivePath, "-C", destinationDir], {
    timeout: 30_000,
    windowsHide: true,
  });
}

export function extractLatestReleaseForPack(
  releases: unknown,
  pack: ExtensionPack,
): {
  tagName: string;
  version: string;
  htmlUrl: string | null;
  publishedAt: string | null;
  archiveUrl: string;
  archiveSize: number | null;
  manifestUrl: string;
} | null {
  if (!Array.isArray(releases)) return null;
  const prefix = `${pack}-`;
  const candidates: Array<{
    tagName: string;
    version: string;
    htmlUrl: string | null;
    publishedAt: string | null;
    archiveUrl: string;
    archiveSize: number | null;
    manifestUrl: string;
  }> = [];

  for (const item of releases) {
    if (!item || typeof item !== "object") continue;
    const rel = item as {
      draft?: boolean;
      prerelease?: boolean;
      tag_name?: string;
      html_url?: string;
      published_at?: string;
      assets?: Array<{
        name?: string;
        size?: number;
        browser_download_url?: string;
        state?: string;
      }>;
    };
    if (rel.draft || rel.prerelease || typeof rel.tag_name !== "string") continue;
    if (!rel.tag_name.startsWith(prefix)) continue;
    const version = rel.tag_name.slice(prefix.length);
    if (!versionPattern.test(version)) continue;
    const assets = Array.isArray(rel.assets) ? rel.assets : [];
    const archiveAsset = assets.find(
      (a) =>
        a.name === `${pack}-${version}.tar.gz` &&
        (!a.state || a.state === "uploaded") &&
        typeof a.browser_download_url === "string",
    );
    const manifestAsset = assets.find(
      (a) =>
        a.name === `${pack}-latest.json` &&
        (!a.state || a.state === "uploaded") &&
        typeof a.browser_download_url === "string",
    );
    if (!archiveAsset?.browser_download_url || !manifestAsset?.browser_download_url) continue;
    candidates.push({
      tagName: rel.tag_name,
      version,
      htmlUrl: typeof rel.html_url === "string" ? rel.html_url : null,
      publishedAt: typeof rel.published_at === "string" ? rel.published_at : null,
      archiveUrl: archiveAsset.browser_download_url,
      archiveSize:
        typeof archiveAsset.size === "number" && archiveAsset.size >= 0 ? archiveAsset.size : null,
      manifestUrl: manifestAsset.browser_download_url,
    });
  }

  candidates.sort((a, b) => compareSemver(b.version, a.version));
  return candidates[0] ?? null;
}
