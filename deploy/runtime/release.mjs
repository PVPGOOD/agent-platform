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
  buildDirectory,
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

async function checksum(file, signal) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(file, { signal })) hash.update(chunk);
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
    {
      mirror = false,
      offset = 0,
      archive = false,
      conditional = false,
      optional = false,
      fresh = false,
      signal: operation,
    } = {},
  ) {
    const timeout = archive ? (mirror ? 45_000 : 180_000) : 20_000;
    const signal = AbortSignal.any([
      operation ?? this.signal,
      this.signal,
      AbortSignal.timeout(timeout),
    ]);
    let url = new URL(input);
    for (let hops = 0; hops < 6; hops++) {
      const allowed = mirror ? url.origin === this.mirror.origin : githubOrigins.has(url.origin);
      if (!allowed || url.username || url.password) throw new Error("Unexpected release redirect");
      const api = !mirror && url.origin === "https://api.github.com";
      const headers = {
        "User-Agent":
          "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
        "Accept-Encoding": "identity",
      };
      if (api) {
        headers.Accept = url.pathname.includes("/assets/")
          ? "application/octet-stream"
          : "application/vnd.github+json";
        headers["X-GitHub-Api-Version"] = "2022-11-28";
        if (this.token) headers.Authorization = `Bearer ${this.token}`;
      }
      if (offset) headers.Range = `bytes=${offset}-`;
      if (fresh) {
        headers["Cache-Control"] = "no-cache";
        headers.Pragma = "no-cache";
      } else if (conditional && this.#etag) {
        headers["If-None-Match"] = this.#etag;
      }
      const response = await fetch(url, {
        headers,
        redirect: "manual",
        signal,
        ...(archive ? {} : { cache: fresh ? "no-store" : "no-cache" }),
      });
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

  async latest({ fresh = false } = {}) {
    if (!this.token && !fresh) {
      const base = `${this.releases}/latest/download`;
      const response = await this.request(`${base}/latest.json`, { optional: true });
      if (response) return parseManifest(await metadata(response), this.repository, this.publicKey);
      return legacyManifest(
        await metadata(await this.request(`${base}/SHA256SUMS`)),
        this.publicKey,
      );
    }
    const response = await this.request(`${this.api}/releases/latest`, {
      conditional: !fresh,
      fresh,
    });
    if (response.status === 304 && this.#latest) return this.#latest;
    const release = JSON.parse(await metadata(response, 1024 * 1024));
    if (
      release.draft ||
      release.prerelease ||
      !versionPattern.test(release.tag_name) ||
      !Array.isArray(release.assets)
    )
      throw new Error("Latest GitHub release is not a stable vX.Y.Z version");
    const latest = { version: release.tag_name, assets: release.assets };
    if (!fresh) {
      this.#latest = latest;
      this.#etag = response.headers.get("etag");
    }
    return latest;
  }

  async artifact(release, { fresh = false } = {}) {
    const preferred = release.file ?? archiveName(release.version, currentPlatformKey());
    if (release.sha256) {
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
      (info.state && info.state !== "uploaded") ||
      !Number.isSafeInteger(asset?.id) ||
      !Number.isSafeInteger(asset.size) ||
      asset.size <= 0 ||
      asset.size > maxArchiveSize
    )
      throw new Error("Release assets are not available yet");
    const base = `${this.api}/releases/assets`;
    const downloads = `${this.releases}/download/${release.version}`;
    // Public downloads can use the stable tag URL; key it by asset ID when assets are replaced.
    const publicAsset = (entry) => `${downloads}/${entry.name}?asset_id=${entry.id}`;
    const infoUrl = this.token ? `${base}/${info.id}` : publicAsset(info);
    const text = await metadata(await this.request(infoUrl, { fresh }));
    const data = manifest
      ? parseManifest(text, this.repository, this.publicKey)
      : legacyManifest(text, this.publicKey);
    const matchedAsset = data.file ? find(data.file) : asset;
    if (
      data.version !== release.version ||
      !Number.isSafeInteger(matchedAsset?.id) ||
      (matchedAsset.state && matchedAsset.state !== "uploaded") ||
      !Number.isSafeInteger(matchedAsset.size) ||
      matchedAsset.size <= 0 ||
      matchedAsset.size > maxArchiveSize ||
      (manifest && data.size !== matchedAsset.size) ||
      (matchedAsset.digest && matchedAsset.digest !== `sha256:${data.sha256}`)
    )
      throw new Error("Release metadata mismatch");
    const url = `${this.releases}/download/${release.version}/${matchedAsset.name}`;
    return {
      ...data,
      file: matchedAsset.name,
      size: matchedAsset.size,
      url,
      official: this.token ? `${base}/${matchedAsset.id}` : publicAsset(matchedAsset),
    };
  }

  async download(asset, file, mirror, { signal = this.signal, onProgress } = {}) {
    const url = mirror ? this.mirror.href + asset.url : asset.official;
    let offset = 0;
    try {
      offset = (await stat(file)).size;
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
    const limit = asset.size ?? maxArchiveSize;
    if (offset >= limit) {
      if (offset === limit && (await checksum(file, signal)) === asset.sha256) {
        await onProgress?.(offset, offset);
        return;
      }
      await rm(file, { force: true });
      offset = 0;
    }
    const response = await this.request(url, { archive: true, mirror, offset, signal }).catch(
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
      const length = Number(response.headers.get("content-length"));
      if (!total && Number.isSafeInteger(length) && length > 0 && length <= limit) total = length;
    } else {
      await response.body?.cancel();
      throw new Error("Invalid release response");
    }
    let bytes = offset;
    await onProgress?.(bytes, total ?? null, true);
    await pipeline(
      Readable.fromWeb(response.body),
      new Transform({
        transform(chunk, _, callback) {
          bytes += chunk.length;
          if (bytes > (total ?? limit)) callback(new Error("Release download exceeds size limit"));
          else
            Promise.resolve(onProgress?.(bytes, total ?? null)).then(
              () => callback(null, chunk),
              callback,
            );
        },
      }),
      createWriteStream(file, { flags: offset ? "a" : "w", mode: 0o600 }),
      { signal },
    );
    if (total && bytes !== total) throw new Error("Incomplete release download");
    await onProgress?.(bytes, total ?? null, true);
    if ((await checksum(file, signal)) !== asset.sha256) {
      await rm(file, { force: true });
      throw new Error("Release checksum mismatch");
    }
  }

  async archive(asset, file, options = {}) {
    if (this.mirror) {
      try {
        if (
          !this.token ||
          JSON.parse(
            await metadata(await this.request(this.api, { signal: options.signal }), 131072),
          ).private === false
        ) {
          await this.download(asset, file, true, options);
          return;
        }
      } catch {
        this.signal.throwIfAborted();
        options.signal?.throwIfAborted();
        console.warn("Release mirror unavailable or invalid; retrying via GitHub.");
      }
    }
    await this.download(asset, file, false, options);
  }

  async stage(asset, versions, options) {
    const partial = join(versions, `.partial-${asset.sha256}`);
    await this.archive(asset, partial, options);
    const { signal } = options;
    signal.throwIfAborted();
    const work = await mkdtemp(join(versions, ".download-"));
    try {
      const unpacked = join(work, "unpacked");
      await mkdir(unpacked);
      await exec("tar", ["-xf", partial], {
        cwd: unpacked,
        timeout: 60_000,
        windowsHide: true,
        signal,
      });
      if ((await readFile(join(unpacked, "VERSION"), "utf8")).trim() !== asset.version)
        throw new Error("Release version does not match archive");
      signal.throwIfAborted();
      const destination = join(versions, buildDirectory(asset.version, asset.sha256));
      await rm(destination, { recursive: true, force: true });
      await rename(unpacked, destination);
      await rm(partial, { force: true });
    } finally {
      await rm(work, { recursive: true, force: true });
    }
  }
}
