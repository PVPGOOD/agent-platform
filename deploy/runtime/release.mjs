import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { createWriteStream } from "node:fs";
import { mkdir, mkdtemp, readFile, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { promisify } from "node:util";

const exec = promisify(execFile);
export const versionPattern = /^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
export const repositoryPattern = /^[\w.-]+\/[\w.-]+$/;

export function newerVersion(candidate, current) {
  if (!versionPattern.test(candidate) || !versionPattern.test(current)) return false;
  const left = candidate.slice(1).split(".").map(BigInt);
  const right = current.slice(1).split(".").map(BigInt);
  for (const [index, part] of left.entries()) {
    if (part !== right[index]) return part > right[index];
  }
  return false;
}

export function archiveName(version) {
  if (!versionPattern.test(version)) throw new Error("Invalid release version");
  return `agent-platform-${version}-darwin-x64.tar.gz`;
}

export class ReleaseClient {
  #etag;
  #latest;
  constructor(repository, token, signal, mirror) {
    if (!repositoryPattern.test(repository)) throw new Error("Invalid release repository");
    this.repository = repository;
    this.base = `https://api.github.com/repos/${repository}`;
    this.token = token;
    this.signal = signal;
    if (mirror) {
      const url = new URL(mirror);
      if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash)
        throw new Error("AGENT_UPDATE_DOWNLOAD_PROXY must be an HTTPS URL without credentials");
      this.mirror = new URL(url.href.replace(/\/?$/, "/"));
    }
  }

  async request(path, accept, headers = {}) {
    const response = await fetch(`${this.base}${path}`, {
      headers: {
        "User-Agent": "agent-platform-updater",
        "X-GitHub-Api-Version": "2022-11-28",
        Accept: accept,
        ...(this.token ? { Authorization: `Bearer ${this.token}` } : {}),
        ...headers,
      },
      signal: AbortSignal.any([
        this.signal,
        AbortSignal.timeout(path.includes("/assets/") ? 180_000 : 15_000),
      ]),
    });
    if (response.ok || response.status === 304) return response;
    await response.body?.cancel();
    const retryAfter = response.headers.get("retry-after");
    const remaining = response.headers.get("x-ratelimit-remaining");
    const reset = response.headers.get("x-ratelimit-reset");
    const retryAt = retryAfter
      ? Date.now() + Number(retryAfter) * 1000
      : remaining === "0" && reset
        ? Number(reset) * 1000
        : undefined;
    throw Object.assign(new Error(`GitHub returned HTTP ${response.status}`), { retryAt });
  }

  async latest() {
    const response = await this.request(
      "/releases/latest",
      "application/vnd.github+json",
      this.#etag ? { "If-None-Match": this.#etag } : {},
    );
    if (response.status === 304) return this.#latest;
    const release = await response.json();
    if (release.draft || release.prerelease || !versionPattern.test(release.tag_name))
      throw new Error("Latest GitHub release is not a stable vX.Y.Z version");
    this.#latest = release;
    this.#etag = response.headers.get("etag");
    return release;
  }

  async asset(release, name, file, limit, mirrorUrl) {
    const asset = release.assets?.find((entry) => entry.name === name);
    if (!Number.isSafeInteger(asset?.id) || !Number.isSafeInteger(asset.size) || asset.size > limit)
      throw new Error(`Release is missing a valid ${name} asset`);
    const response = mirrorUrl
      ? await this.mirrorResponse(mirrorUrl)
      : await this.request(`/releases/assets/${asset.id}`, "application/octet-stream");
    if (!response.body) throw new Error("Empty release download");
    let bytes = 0;
    const hash = createHash("sha256");
    await pipeline(
      Readable.fromWeb(response.body),
      new Transform({
        transform(chunk, _, callback) {
          bytes += chunk.length;
          if (bytes > limit) callback(new Error("Release download exceeds size limit"));
          else {
            hash.update(chunk);
            callback(null, chunk);
          }
        },
      }),
      createWriteStream(file, { flags: "wx", mode: 0o600 }),
    );
    if (bytes !== asset.size) throw new Error("Incomplete release download");
    return hash.digest("hex");
  }

  async mirrorResponse(assetUrl) {
    const signal = AbortSignal.any([this.signal, AbortSignal.timeout(45_000)]);
    let url = new URL(this.mirror.href + assetUrl);
    for (let hops = 0; hops < 5; hops++) {
      if (url.origin !== this.mirror.origin || url.username || url.password)
        throw new Error("Unexpected download mirror redirect");
      const response = await fetch(url, { redirect: "manual", signal });
      if (response.ok) return response;
      await response.body?.cancel();
      const location = response.headers.get("location");
      if (response.status < 300 || response.status >= 400 || !location)
        throw new Error("Download mirror unavailable");
      url = new URL(location, url);
    }
    throw new Error("Too many download mirror redirects");
  }

  async archive(release, name, file, expected) {
    const limit = 256 * 1024 * 1024;
    if (this.mirror) {
      try {
        const repository = await this.request("", "application/vnd.github+json");
        if ((await repository.json()).private === false) {
          const url = `https://github.com/${this.repository}/releases/download/${release.tag_name}/${name}`;
          if ((await this.asset(release, name, file, limit, url)) === expected) return;
          throw new Error("Download mirror checksum mismatch");
        }
      } catch {
        this.signal.throwIfAborted();
        console.warn("Release mirror unavailable or invalid; retrying via GitHub.");
        await rm(file, { force: true });
      }
    }
    if ((await this.asset(release, name, file, limit)) !== expected)
      throw new Error("Release checksum mismatch");
  }

  async stage(release, versions) {
    const name = archiveName(release.tag_name);
    const work = await mkdtemp(join(versions, ".download-"));
    try {
      const manifest = join(work, "SHA256SUMS");
      await this.asset(release, "SHA256SUMS", manifest, 16_384);
      const expected = (await readFile(manifest, "utf8"))
        .split(/\r?\n/)
        .map((line) => line.trim().split(/\s+/))
        .find(([, filename]) => filename === name)?.[0];
      if (!/^[a-f0-9]{64}$/.test(expected ?? "")) throw new Error("Missing release checksum");
      const archive = join(work, name);
      await this.archive(release, name, archive, expected);
      const unpacked = join(work, "unpacked");
      await mkdir(unpacked);
      await exec("tar", ["-xf", `../${name}`], {
        cwd: unpacked,
        timeout: 60_000,
        windowsHide: true,
      });
      if ((await readFile(join(unpacked, "VERSION"), "utf8")).trim() !== release.tag_name)
        throw new Error("Release version does not match archive");
      const destination = join(versions, release.tag_name);
      // Replace only a staged, inactive version; the caller only stages newer releases.
      await rm(destination, { recursive: true, force: true });
      await rename(unpacked, destination);
    } finally {
      await rm(work, { recursive: true, force: true });
    }
  }
}
