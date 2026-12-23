import { fork } from "node:child_process";
import { once } from "node:events";
import {
  access,
  copyFile,
  mkdir,
  readFile,
  readdir,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { getCACertificates, setDefaultCACertificates } from "node:tls";
import { newerVersion, ReleaseClient } from "./release.mjs";
import { buildDirectory } from "./manifest.mjs";

async function readJson(path) {
  return JSON.parse(await readFile(path, "utf8"));
}

async function writeAtomic(path, value) {
  const temporary = `${path}.tmp`;
  await writeFile(temporary, value, { mode: 0o600, flush: true });
  for (let attempt = 0; ; attempt++) {
    try {
      await rename(temporary, path);
      return;
    } catch (error) {
      if (attempt >= 5 || !["EBUSY", "EPERM"].includes(error.code)) throw error;
      await delay(25 * (attempt + 1));
    }
  }
}

const writeJson = (path, value) => writeAtomic(path, JSON.stringify(value));

async function exists(path) {
  try {
    await access(path);
    return true;
  } catch (error) {
    if (error.code === "ENOENT") return false;
    throw error;
  }
}

async function copyIfPresent(source, destination) {
  try {
    await copyFile(source, destination);
    return true;
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    return false;
  }
}

function waitForChild(child, types, timeout) {
  return new Promise((resolve) => {
    const finish = (result) => {
      clearTimeout(timer);
      child.off("message", message);
      child.off("exit", exit);
      child.off("error", failed);
      resolve(result);
    };
    const message = (result) => {
      if (types.includes(result?.type)) finish(result);
    };
    const exit = () => finish({ type: "exit" });
    const failed = () => finish({ type: "error" });
    const timer = setTimeout(() => {
      finish({ type: "timeout" });
    }, timeout);
    child.on("message", message);
    child.once("exit", exit);
    child.once("error", failed);
    if (child.exitCode !== null || child.signalCode !== null) exit();
  });
}

async function stopChild(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const response = waitForChild(child, [], 30_000);
  if (child.connected) child.send({ type: "stop" }, () => {});
  if ((await response).type === "timeout" && child.pid) {
    const exited = once(child, "exit");
    child.kill("SIGKILL");
    await exited;
  }
}

class Service {
  constructor(root, environment, repository, token, mirror, publicKey) {
    this.root = root;
    this.versions = join(root, "versions");
    this.statePath = join(root, "state.json");
    this.statusPath = join(root, "status.json");
    this.database = environment.DATABASE_PATH;
    this.environment = environment;
    this.abort = new AbortController();
    this.releases = new ReleaseClient(repository, token, this.abort.signal, mirror, publicKey);
    this.nextCheck = 0;
    this.retryUntil = 0;
    this.rateLimitUntil = 0;
    this.failures = 0;
    this.checkedAt = null;
    this.stopping = false;
  }

  status(state, target = null, extra = {}) {
    this.phase = state;
    const busy = ["checking", "downloading", "waiting", "installing"].includes(state);
    return writeJson(this.statusPath, {
      state,
      targetVersion: typeof target === "string" ? target : (target?.version ?? null),
      version: this.state.current,
      checkedAt: this.checkedAt,
      targetBuild: typeof target === "object" ? (target?.sha256 ?? null) : null,
      operation: target?.revert ? "rollback" : "update",
      previousVersion: this.state.previous ?? null,
      previousBuild: this.state.previousDigest ?? null,
      paused: this.state.paused ?? false,
      retryAt: this.retryUntil ? new Date(this.retryUntil).toISOString() : null,
      canCancel: state === "downloading" || state === "waiting",
      canRollback: Boolean(this.state.previous && !busy),
      canPause: state !== "installing" && !target?.revert,
      ...extra,
    });
  }

  async latest(fresh = false) {
    if (fresh) {
      return this.releases.artifact(await this.releases.latest({ fresh: true }), { fresh: true });
    }
    this.lookup ??= this.releases
      .latest()
      .then(async (release) => {
        if (newerVersion(this.state.current, release.version)) return release;
        return this.releases.artifact(release);
      })
      .finally(() => {
        this.lookup = undefined;
      });
    return this.lookup;
  }

  isNew(release) {
    if (release.version !== this.state.current)
      return newerVersion(release.version, this.state.current);
    const age = Date.parse(release.builtAt) - Date.parse(this.currentBuild?.timestamp);
    if (age < 0) return false;
    return this.state.currentDigest
      ? release.sha256 !== this.state.currentDigest
      : age > 0 ||
          Boolean(
            this.currentBuild?.commit &&
            release.commit &&
            release.commit !== this.currentBuild.commit,
          );
  }

  blocked(release) {
    if (
      this.state.failed === release.version &&
      (!this.state.failedDigest || this.state.failedDigest === release.sha256)
    )
      return "failed";
    const hold = this.state.hold;
    if (
      hold?.version === release.version &&
      (hold.sha256
        ? hold.sha256 === release.sha256
        : !hold.commit || hold.commit === release.commit)
    )
      return hold.reason;
    return null;
  }

  // An interactive lookup must never advance the installation schedule.
  inspect() {
    const now = Date.now();
    if (now < this.rateLimitUntil || this.stopping) return null;
    if (!this.inspection || now >= this.inspectAfter) {
      this.inspectAfter = now + 30_000;
      this.inspection = this.latest().then(
        (release) => ({
          version: release.version,
          newer: this.isNew(release),
          blocked: this.blocked(release),
          checkedAt: new Date().toISOString(),
        }),
        (error) => {
          if (Number.isFinite(error.retryAt))
            this.rateLimitUntil = Math.max(this.rateLimitUntil, error.retryAt);
          return null;
        },
      );
    }
    return this.inspection;
  }

  wake() {
    this.sleep?.abort();
  }

  control(type) {
    if (this.stopping || this.installing) return false;
    if (type === "check-update") {
      if (this.state.paused || this.pauseRequested === true) return false;
      if (this.manualChecking || this.phase === "downloading" || this.staged) return true;
      this.manual = true;
      this.nextCheck = 0;
      this.retryUntil = 0;
      this.inspection = undefined;
      this.lookup = undefined;
    } else if (type === "cancel-update") {
      if (this.cancelRequested || (!this.download && !this.staged)) return false;
      this.cancelRequested = true;
      this.download?.abort();
    } else if (type === "rollback-update") {
      if (
        !this.state.previous ||
        this.staged ||
        ["checking", "downloading", "waiting"].includes(this.phase)
      )
        return false;
      this.staged = {
        version: this.state.previous,
        sha256: this.state.previousDigest,
        revert: true,
      };
    } else if (type === "pause-update" || type === "resume-update") {
      if (this.staged?.revert) return false;
      this.pauseRequested = type === "pause-update";
      if (this.pauseRequested) this.download?.abort();
    } else return false;
    this.wake();
    return true;
  }

  async startChild(version, digest, trial = false) {
    const root = join(this.versions, buildDirectory(version, digest));
    this.childActivated = false;
    const child = fork(join(root, "backends/server/dist/main.js"), [], {
      cwd: root,
      env: {
        ...this.environment,
        AGENT_UPDATE_TRIAL: trial ? "1" : "0",
        AGENT_UPDATE_INSPECT: "1",
        AGENT_UPDATE_CONTROLS: "1",
      },
      windowsHide: true,
      stdio: ["ignore", "inherit", "inherit", "ipc"],
    });
    this.child = child;
    child.on("error", (error) => console.error("Platform process:", error.message));
    child.on("message", (message) => {
      if (message?.type === "inspect-update" && child === this.child) {
        void Promise.resolve(this.inspect()).then((latest) => {
          if (child.connected)
            child.send({ type: "update-info", id: message.id, latest }, () => {});
        });
      }
      if (message?.type === "restart-platform" && child === this.child && !this.stopping) {
        void (async () => {
          await stopChild(child);
          if (!this.stopping) {
            await this.startChild(version, digest, false);
            await this.status(this.state.paused ? "paused" : "ready");
          }
        })().catch((error) => console.error("Platform restart:", error.message));
        return;
      }
      if (child === this.child && (!trial || this.childActivated)) {
        const accepted = this.control(message?.type);
        if (message?.id && message.type?.endsWith("-update") && child.connected)
          child.send({ type: "update-control-result", id: message.id, accepted }, () => {});
      }
    });
    const ready = await waitForChild(child, ["ready"], 30_000);
    if (ready.type !== "ready" || ready.version !== version) {
      await stopChild(child);
      throw new Error(`Platform ${version} did not pass startup health check`);
    }
  }

  async backup() {
    const snapshot = join(this.root, "database-backup");
    await rm(snapshot, { recursive: true, force: true });
    await mkdir(snapshot, { mode: 0o700 });
    const files = [];
    for (const suffix of ["", "-wal"]) {
      if (await copyIfPresent(`${this.database}${suffix}`, join(snapshot, `database${suffix}`)))
        files.push(suffix);
    }
    return files;
  }

  async rollback() {
    const attempt = this.state.attempt;
    if (!attempt) return;
    const childLock = new DatabaseSync(join(this.root, "platform-process.sqlite"));
    try {
      childLock.exec("PRAGMA busy_timeout=10000; BEGIN IMMEDIATE");
      for (const suffix of ["-shm", "-wal", ""]) {
        const target = `${this.database}${suffix}`;
        if (attempt.files.includes(suffix)) {
          const restored = `${target}.restore`;
          await copyFile(join(this.root, "database-backup", `database${suffix}`), restored);
          await rename(restored, target);
        } else await rm(target, { force: true });
      }
    } finally {
      childLock.close();
    }
    const { attempt: _, ...saved } = this.state;
    this.state = attempt.revert
      ? saved
      : { ...saved, failed: attempt.version, failedDigest: attempt.sha256 };
    await writeJson(this.statePath, this.state);
    await this.status(attempt.revert ? "rollback_failed" : "rolled_back", attempt);
  }

  async install(target) {
    const { version, sha256, revert } = target;
    if (
      revert &&
      !(await exists(
        join(
          this.versions,
          buildDirectory(version, sha256),
          "backends",
          "server",
          "dist",
          "main.js",
        ),
      ))
    ) {
      this.staged = undefined;
      await this.status("rollback_failed", target);
      return;
    }
    const child = this.child;
    const response = waitForChild(child, ["busy"], 15_000);
    if (child.connected) child.send({ type: "stop-if-idle" }, () => {});
    const result = await response;
    if (result.type === "busy") return;
    if (result.type !== "exit" || child.exitCode !== 0)
      throw new Error("Platform did not shut down cleanly for update");
    if (this.stopping) return;
    await this.status("installing", target);
    const files = await this.backup();
    this.state.attempt = { version, sha256, revert, files };
    await writeJson(this.statePath, this.state);
    try {
      await this.startChild(version, sha256, true);
      if (this.stopping || !this.child.connected) throw new Error("Update interrupted");
    } catch (error) {
      await stopChild(this.child);
      await this.rollback();
      this.staged = undefined;
      if (!this.stopping) await this.startChild(this.state.current, this.state.currentDigest);
      console.error(error.message);
      return;
    }
    const previous = this.state;
    const directory = buildDirectory(version, sha256);
    const previousDirectory = buildDirectory(previous.current, previous.currentDigest);
    const candidateUpdater = await exists(
      join(this.versions, directory, "deploy", "runtime", "service.mjs"),
    );
    const committed = {
      current: version,
      currentDigest: sha256,
      previous: previous.current,
      previousDigest: previous.currentDigest,
      older: revert ? previous.older : previous.previous,
      olderDigest: revert ? previous.olderDigest : previous.previousDigest,
      updaterDirectory: revert
        ? (previous.updaterDirectory ?? previousDirectory)
        : candidateUpdater
          ? directory
          : previous.updaterDirectory,
      paused: previous.paused,
      ...(revert
        ? {
            hold: {
              version: previous.current,
              sha256: previous.currentDigest,
              commit: this.currentBuild?.commit,
              reason: "reverted",
            },
          }
        : {}),
    };
    await writeJson(this.statePath, committed);
    this.state = committed;
    this.inspection = undefined;
    this.currentBuild = await this.installedBuild();
    this.childActivated = true;
    this.child.send({ type: "activate", rollback: Boolean(revert), build: sha256 }, () => {});
    this.staged = undefined;
    await this.status(revert ? "reverted" : "updated", revert ? target : null);
    await rm(join(this.root, "database-backup"), { recursive: true, force: true });
    // Only remove a version recorded by this supervisor, never arbitrary user directories.
    for (const [tag, digest] of [
      [previous.older, previous.olderDigest],
      [previous.previous, previous.previousDigest],
    ]) {
      if (!tag) continue;
      const expired = buildDirectory(tag, digest);
      const retained = ["current", "previous", "older"].some(
        (slot) =>
          committed[slot] &&
          buildDirectory(committed[slot], committed[`${slot}Digest`]) === expired,
      );
      if (!retained && expired !== committed.updaterDirectory) {
        const path = join(this.versions, expired);
        try {
          if ((await readFile(join(path, "VERSION"), "utf8")).trim() === tag)
            await rm(path, { recursive: true, force: true });
        } catch (error) {
          if (error.code !== "ENOENT") console.warn("Old version cleanup:", error.message);
        }
      }
    }
  }

  async installedBuild() {
    const directory = buildDirectory(this.state.current, this.state.currentDigest);
    const build = join(this.versions, directory, "backends", "server", "dist", "build-info.json");
    try {
      return await readJson(build);
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
      return null;
    }
  }

  async updateLauncher() {
    const path = join(this.root, "runtime", "launcher.mjs");
    if (!(await exists(path))) return;
    const contents = await readFile(new URL("./launcher.mjs", import.meta.url), "utf8");
    if ((await readFile(path, "utf8")) !== contents) await writeAtomic(path, contents);
  }

  async cancel(target) {
    this.cancelRequested = false;
    this.staged = undefined;
    this.inspection = undefined;
    if (target && !target.revert) {
      this.state = {
        ...this.state,
        hold: { version: target.version, sha256: target.sha256, reason: "cancelled" },
      };
      await writeJson(this.statePath, this.state);
    }
    await this.status("cancelled", target);
  }

  async applyPause() {
    const paused = this.pauseRequested;
    this.pauseRequested = undefined;
    this.manual = false;
    this.state = { ...this.state, paused };
    await writeJson(this.statePath, this.state);
    if (paused) {
      this.staged = undefined;
      await this.status("paused");
    } else {
      this.nextCheck = 0;
      this.retryUntil = 0;
      await this.status("ready");
    }
  }

  async check() {
    const manual = this.manual;
    this.manual = false;
    this.manualChecking = manual;
    this.nextCheck = Date.now() + 120_000;
    this.retryUntil = 0;
    await this.status("checking");
    let release;
    try {
      release = await this.latest(manual);
      if (this.manual && !manual) return;
      this.checkedAt = new Date().toISOString();
      this.inspection = undefined;
      this.rateLimitUntil = 0;
      const blocked = this.blocked(release);
      if (blocked === "failed") {
        await this.status("rolled_back", release);
      } else if (blocked && !manual) {
        await this.status(blocked, release);
      } else if (this.isNew(release)) {
        if (this.pauseRequested === true) return;
        const prepared = this.state.prepared;
        const directory = buildDirectory(release.version, release.sha256);
        const retained = ["previous", "older"].some(
          (slot) =>
            this.state[slot] === release.version && this.state[`${slot}Digest`] === release.sha256,
        );
        const ready =
          prepared === directory && (await exists(join(this.versions, directory, "VERSION")));
        if (!retained && !ready) {
          this.download = new AbortController();
          const signal = AbortSignal.any([this.abort.signal, this.download.signal]);
          await this.status("downloading", release, {
            progress: {
              receivedBytes: 0,
              totalBytes: release.size ?? null,
              bytesPerSec: null,
              etaSeconds: null,
            },
          });
          let lastProgress = 0;
          let sampleAt = 0;
          let sampleBytes = 0;
          let smoothedSpeed = null;
          await this.releases.stage(release, this.versions, {
            signal,
            onProgress: (receivedBytes, totalBytes, force) => {
              const now = Date.now();
              if (!force && now - lastProgress < 250) return;
              lastProgress = receivedBytes === 0 ? 0 : now;
              if (sampleAt === 0 || receivedBytes < sampleBytes) {
                sampleAt = now;
                sampleBytes = receivedBytes;
                smoothedSpeed = null;
              } else {
                const elapsedSec = (now - sampleAt) / 1000;
                if (elapsedSec >= 0.2) {
                  const instant = Math.max(0, (receivedBytes - sampleBytes) / elapsedSec);
                  smoothedSpeed =
                    smoothedSpeed === null ? instant : smoothedSpeed * 0.65 + instant * 0.35;
                  sampleAt = now;
                  sampleBytes = receivedBytes;
                }
              }
              const bytesPerSec = smoothedSpeed === null ? null : Math.round(smoothedSpeed);
              const etaSeconds =
                totalBytes && bytesPerSec && bytesPerSec > 0 && receivedBytes < totalBytes
                  ? Math.max(0, Math.ceil((totalBytes - receivedBytes) / bytesPerSec))
                  : null;
              return this.status("downloading", release, {
                progress: { receivedBytes, totalBytes, bytesPerSec, etaSeconds },
              });
            },
          });
          signal.throwIfAborted();
          this.state = { ...this.state, prepared: directory };
          await writeJson(this.statePath, this.state);
        }
        this.staged = release;
        await this.status("waiting", release);
      } else await this.status("current");
      this.failures = 0;
    } catch (error) {
      if (this.stopping) return;
      if (this.cancelRequested) {
        await this.cancel(release);
        return;
      }
      if (this.pauseRequested === true) return;
      this.nextCheck = 0;
      this.failures++;
      if (Number.isFinite(error.retryAt))
        this.rateLimitUntil = Math.max(this.rateLimitUntil, error.retryAt);
      this.retryUntil = Math.max(
        Date.now() + Math.min(30 * 60_000, 60_000 * 2 ** Math.min(this.failures - 1, 5)),
        this.rateLimitUntil,
      );
      console.error("Release check:", error.message);
      await this.status("retrying", release);
    } finally {
      this.download = undefined;
      this.manualChecking = false;
    }
  }

  async run() {
    for (const name of await readdir(this.versions)) {
      if (name.startsWith(".download-"))
        await rm(join(this.versions, name), { recursive: true, force: true });
    }
    this.state = await readJson(this.statePath);
    await this.updateLauncher();
    if (this.state.attempt) await this.rollback();
    else await this.status(this.state.paused ? "paused" : "ready");
    this.currentBuild = await this.installedBuild();
    await this.startChild(this.state.current, this.state.currentDigest);
    while (!this.stopping) {
      if (!this.child.connected) throw new Error("Platform process exited");
      if (this.pauseRequested !== undefined) await this.applyPause();
      if (
        !this.state.paused &&
        !this.staged &&
        Date.now() >=
          Math.max(this.nextCheck, this.rateLimitUntil, this.manual ? 0 : this.retryUntil)
      )
        await this.check();
      if (this.cancelRequested) await this.cancel(this.staged);
      if (this.pauseRequested !== undefined) await this.applyPause();
      if (this.staged && !this.stopping) {
        if (this.phase !== "waiting") await this.status("waiting", this.staged);
        if (this.cancelRequested) {
          await this.cancel(this.staged);
        } else {
          this.installing = true;
          try {
            await this.install(this.staged);
          } finally {
            this.installing = false;
          }
        }
      }
      if (this.stopping) break;
      // A command can arrive during filesystem writes just before the sleep is registered.
      if (
        this.cancelRequested ||
        this.pauseRequested !== undefined ||
        (this.manual && !this.state.paused && Date.now() >= this.rateLimitUntil)
      )
        continue;
      this.sleep = new AbortController();
      const milliseconds =
        this.staged || this.state.paused
          ? 1000
          : Math.max(
              0,
              Math.max(this.nextCheck, this.rateLimitUntil, this.manual ? 0 : this.retryUntil) -
                Date.now(),
            );
      await delay(Math.min(milliseconds, 1000), undefined, { signal: this.sleep.signal }).catch(
        (error) => {
          if (error.name !== "AbortError") throw error;
        },
      );
      this.sleep = undefined;
    }
  }
}

if (process.argv.length !== 3) throw new Error("Usage: node service.mjs INSTALL_DIRECTORY");
const root = resolve(process.argv[2]);
const dataDirectory = join(root, "data");
await mkdir(dataDirectory, { recursive: true, mode: 0o700 });
try {
  process.loadEnvFile(join(dataDirectory, ".env"));
} catch (error) {
  if (error.code !== "ENOENT") throw error;
}
setDefaultCACertificates([
  ...new Set([...getCACertificates("default"), ...getCACertificates("system")]),
]);
const {
  AGENT_UPDATE_GITHUB_TOKEN: token,
  AGENT_UPDATE_DOWNLOAD_PROXY: mirror,
  AGENT_UPDATE_PUBLIC_KEY: publicKey,
  ...environment
} = process.env;
const repository = (await readFile(join(root, "REPOSITORY"), "utf8")).trim();
const lock = new DatabaseSync(join(root, "supervisor.sqlite"));
lock.exec("BEGIN IMMEDIATE");
const service = new Service(
  root,
  {
    ...environment,
    DATABASE_PATH: resolve(dataDirectory, environment.DATABASE_PATH || "platform.sqlite"),
    AGENT_PLATFORM_DATA_DIR: dataDirectory,
    AGENT_UPDATE_DIRECTORY: root,
  },
  repository,
  token,
  mirror,
  publicKey,
);
for (const signal of ["SIGINT", "SIGTERM"]) {
  process.once(signal, () => {
    service.stopping = true;
    service.abort.abort();
    service.wake();
    // Interrupt an idle service promptly, but let an in-progress rollback finish.
    if (!service.state?.attempt) void stopChild(service.child).catch(console.error);
  });
}
try {
  await service.run();
} finally {
  await stopChild(service.child);
  lock.close();
}
