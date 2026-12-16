import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, mkdtemp, readFile, rename, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { promisify } from "node:util";
import {
  archiveName,
  currentPlatformKey,
  legacyManifest,
  maxArchiveSize,
  parseManifest,
  repositoryPattern,
  versionPattern,
} from "./manifest.mjs";

const exec = promisify(execFile);
const githubOrigins = new Set([
  "https://api.github.com",
  "https://github.com",
  "https://release-assets.githubusercontent.com",
  "https://objects.githubusercontent.com",
]);

export function newerVersion(candidate, current) {
  if (!versionPattern.test(candidate) || !versionPattern.test(current)) return false;
  const left = candidate.slice(1).split(".").map(BigInt);
  const right = current.slice(1).split(".").map(BigInt);
  for (const [index, part] of left.entries()) {
    if (part !== right[index]) return part > right[index];
  }
  return false;
}

async function metadata(response, limit = 16_384) {
  const chunks = [];
  let bytes = 0;
  for await (const chunk of response.body) {
    bytes += chunk.length;
    if (bytes > limit) throw new Error("Release metadata exceeds size limit");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function checksum(file) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest("hex");
}

export class ReleaseClient {
  #etag;
  #latest;
  constructor(repository, token, signal, mirror, publicKey) {
    if (!repositoryPattern.test(repository)) throw new Error("Invalid release repository");
    this.repository = repository;
    this.api = `https://api.github.com/repos/${repository}`;
    this.releases = `https://github.com/${repository}/releases`;
    this.token = token;
    this.signal = signal;
    this.publicKey = publicKey;
    if (mirror) {
      const url = new URL(mirror);
      if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash)
        throw new Error("AGENT_UPDATE_DOWNLOAD_PROXY must be an HTTPS URL without credentials");
      this.mirror = new URL(url.href.replace(/\/?$/, "/"));
    }
  }

  async request(
    input,
    { mirror = false, offset = 0, archive = false, conditional = false, optional = false } = {},
  ) {
    const timeout = archive ? (mirror ? 45_000 : 180_000) : 20_000;
    const signal = AbortSignal.any([this.signal, AbortSignal.timeout(timeout)]);
    let url = new URL(input);
    for (let hops = 0; hops < 6; hops++) {
      const allowed = mirror ? url.origin === this.mirror.origin : githubOrigins.has(url.origin);
      if (!allowed || url.username || url.password) throw new Error("Unexpected release redirect");
      const api = !mirror && url.origin === "https://api.github.com";
      const headers = { "User-Agent": "agent-platform-updater", "Accept-Encoding": "identity" };
      if (api) {
        headers.Accept = url.pathname.includes("/assets/")
          ? "application/octet-stream"
          : "application/vnd.github+json";
        headers["X-GitHub-Api-Version"] = "2022-11-28";
        if (this.token) headers.Authorization = `Bearer ${this.token}`;
      }
      if (offset) headers.Range = `bytes=${offset}-`;
      if (conditional && this.#etag) headers["If-None-Match"] = this.#etag;
      const response = await fetch(url, { headers, redirect: "manual", signal });
      if (response.ok || (conditional && response.status === 304)) return response;
      await response.body?.cancel();
      if (optional && response.status === 404) return null;
      const location = response.headers.get("location");
      if (location && [301, 302, 303, 307, 308].includes(response.status)) {
        url = new URL(location, url);
        continue;
      }
      const after = response.headers.get("retry-after");
      const reset = response.headers.get("x-ratelimit-reset");
      const retryAt = after
        ? Date.now() + Number(after) * 1000
        : response.headers.get("x-ratelimit-remaining") === "0" && reset
          ? Number(reset) * 1000
          : undefined;
      throw Object.assign(new Error(`Release request returned HTTP ${response.status}`), {
        retryAt,
        status: response.status,
      });
    }
    throw new Error("Too many release redirects");
  }

  async latest() {
    if (!this.token) {
      const base = `${this.releases}/latest/download`;
      const response = await this.request(`${base}/latest.json`, { optional: true });
      if (response) return parseManifest(await metadata(response), this.repository, this.publicKey);
      return legacyManifest(
        await metadata(await this.request(`${base}/SHA256SUMS`)),
        this.publicKey,
      );
    }
    const response = await this.request(`${this.api}/releases/latest`, { conditional: true });
    if (response.status === 304 && this.#latest) return this.#latest;
    const release = JSON.parse(await metadata(response, 1024 * 1024));
    if (release.draft || release.prerelease || !versionPattern.test(release.tag_name))
      throw new Error("Latest GitHub release is not a stable vX.Y.Z version");
    this.#latest = { version: release.tag_name, assets: release.assets };
    this.#etag = response.headers.get("etag");
    return this.#latest;
  }

  async artifact(release) {
    const preferred = release.file ?? archiveName(release.version, currentPlatformKey());
    if (!this.token) {
      const file = release.file ?? archiveName(release.version, "macos-x64");
      const url = `${this.releases}/download/${release.version}/${file}`;
      return { ...release, file, url, official: url };
    }
    const find = (file) => release.assets.find((entry) => entry.name === file);
    const asset = find(preferred) ?? find(archiveName(release.version, "macos-x64"));
    const manifest = find("latest.json");
    const info = manifest ?? find("SHA256SUMS");
    if (
      !Number.isSafeInteger(info?.id) ||
      !Number.isSafeInteger(asset?.id) ||
      !Number.isSafeInteger(asset.size) ||
      asset.size <= 0 ||
      asset.size > maxArchiveSize
    )
      throw new Error("Invalid release assets");
    const base = `${this.api}/releases/assets`;
    const text = await metadata(await this.request(`${base}/${info.id}`));
    const data = manifest
      ? parseManifest(text, this.repository, this.publicKey)
      : legacyManifest(text, this.publicKey);
    const matchedAsset = (data.file ? find(data.file) : null) ?? asset;
    const url = `${this.releases}/download/${release.version}/${matchedAsset.name}`;
    if (data.version !== release.version || (manifest && data.size !== matchedAsset.size))
      throw new Error("Release metadata mismatch");
    return {
      ...data,
      file: matchedAsset.name,
      size: matchedAsset.size,
      url,
      official: `${base}/${matchedAsset.id}`,
    };
  }

  async download(asset, file, mirror) {
    const url = mirror ? this.mirror.href + asset.url : asset.official;
    let offset = 0;
    try {
      offset = (await stat(file)).size;
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
    const limit = asset.size ?? maxArchiveSize;
    if (offset >= limit) {
      if (offset === limit && (await checksum(file)) === asset.sha256) return;
      await rm(file, { force: true });
      offset = 0;
    }
    const response = await this.request(url, { archive: true, mirror, offset }).catch(
      async (error) => {
        if (offset && error.status === 416) await rm(file, { force: true });
        throw error;
      },
    );
    let total = asset.size;
    if (response.status === 206) {
      const range = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(response.headers.get("content-range") ?? "");
      if (
        !offset ||
        !range ||
        Number(range[1]) !== offset ||
        Number(range[2]) + 1 !== Number(range[3]) ||
        Number(range[3]) > limit ||
        (total && Number(range[3]) !== total)
      ) {
        await response.body?.cancel();
        await rm(file, { force: true });
        throw new Error("Invalid release byte range");
      }
      total = Number(range[3]);
    } else if (response.status === 200) {
      offset = 0; // Server ignored Range; replace the partial file.
    } else {
      await response.body?.cancel();
      throw new Error("Invalid release response");
    }
    let bytes = offset;
    await pipeline(
      Readable.fromWeb(response.body),
      new Transform({
        transform(chunk, _, callback) {
          bytes += chunk.length;
          if (bytes > limit) callback(new Error("Release download exceeds size limit"));
          else callback(null, chunk);
        },
      }),
      createWriteStream(file, { flags: offset ? "a" : "w", mode: 0o600 }),
    );
    if (total && bytes !== total) throw new Error("Incomplete release download");
    if ((await checksum(file)) !== asset.sha256) {
      await rm(file, { force: true });
      throw new Error("Release checksum mismatch");
    }
  }

  async archive(asset, file) {
    if (this.mirror) {
      try {
        if (
          !this.token ||
          JSON.parse(await metadata(await this.request(this.api), 131072)).private === false
        ) {
          await this.download(asset, file, true);
          return;
        }
      } catch {
        this.signal.throwIfAborted();
        console.warn("Release mirror unavailable or invalid; retrying via GitHub.");
      }
    }
    await this.download(asset, file, false);
  }

  async stage(release, versions) {
    const asset = await this.artifact(release);
    const name = asset.file ?? archiveName(asset.version);
    const partial = join(versions, `.partial-${asset.sha256}`);
    await this.archive(asset, partial);
    const work = await mkdtemp(join(versions, ".download-"));
    try {
      await rename(partial, join(work, name));
      const unpacked = join(work, "unpacked");
      await mkdir(unpacked);
      await exec("tar", ["-xf", `../${name}`], {
        cwd: unpacked,
        timeout: 60_000,
        windowsHide: true,
      });
      if ((await readFile(join(unpacked, "VERSION"), "utf8")).trim() !== asset.version)
        throw new Error("Release version does not match archive");
      const destination = join(versions, asset.version);
      // Only newer, inactive versions can be staged.
      await rm(destination, { recursive: true, force: true });
      await rename(unpacked, destination);
    } finally {
      await rm(work, { recursive: true, force: true });
    }
  }
}
