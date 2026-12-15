import { fork } from "node:child_process";
import { once } from "node:events";
import { copyFile, mkdir, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { getCACertificates, setDefaultCACertificates } from "node:tls";
import { newerVersion, ReleaseClient } from "./release.mjs";
import { versionPattern } from "./manifest.mjs";

async function readJson(path) {
  return JSON.parse(await readFile(path, "utf8"));
}

async function writeJson(path, value) {
  const temporary = `${path}.tmp`;
  await writeFile(temporary, JSON.stringify(value), { mode: 0o600, flush: true });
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
    this.lastManualCheck = 0;
    this.failures = 0;
    this.checkedAt = null;
    this.stopping = false;
  }

  status(state, targetVersion = null) {
    return writeJson(this.statusPath, {
      state,
      targetVersion,
      version: this.state.current,
      checkedAt: this.checkedAt,
    });
  }

  // An interactive lookup must never advance the installation schedule.
  inspect() {
    const now = Date.now();
    if (now < this.retryUntil || this.stopping) return null;
    if (!this.inspection || now >= this.inspectAfter) {
      this.inspectAfter = now + 30_000;
      this.inspection = this.releases.latest().then(
        ({ version }) => ({
          version,
          newer: newerVersion(version, this.state.current),
          checkedAt: new Date().toISOString(),
        }),
        (error) => {
          if (Number.isFinite(error.retryAt))
            this.inspectAfter = Math.max(this.inspectAfter, error.retryAt);
          return null;
        },
      );
    }
    return this.inspection;
  }

  async startChild(version, trial = false) {
    if (!versionPattern.test(version)) throw new Error("Invalid installed version");
    const root = join(this.versions, version);
    const child = fork(join(root, "backends/server/dist/main.js"), [], {
      cwd: root,
      env: {
        ...this.environment,
        AGENT_UPDATE_TRIAL: trial ? "1" : "0",
        AGENT_UPDATE_INSPECT: "1",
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
      if (message?.type === "check-update" && Date.now() - this.lastManualCheck >= 5000) {
        this.lastManualCheck = Date.now();
        // Coalesce requests and preserve rate-limit backoff.
        this.nextCheck = Math.min(this.nextCheck, Date.now() + 1000);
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
    const { current, previous, older } = this.state;
    this.state = { current, previous, older, failed: attempt.version };
    await writeJson(this.statePath, this.state);
    await this.status("rolled_back", attempt.version);
  }

  async install(version) {
    const child = this.child;
    const response = waitForChild(child, ["busy"], 15_000);
    if (child.connected) child.send({ type: "stop-if-idle" }, () => {});
    const result = await response;
    if (result.type === "busy") return;
    if (result.type !== "exit" || child.exitCode !== 0)
      throw new Error("Platform did not shut down cleanly for update");
    if (this.stopping) return;
    await this.status("installing", version);
    const files = await this.backup();
    this.state.attempt = { version, files };
    await writeJson(this.statePath, this.state);
    try {
      await this.startChild(version, true);
      if (this.stopping || !this.child.connected) throw new Error("Update interrupted");
    } catch (error) {
      await stopChild(this.child);
      await this.rollback();
      this.staged = undefined;
      if (!this.stopping) await this.startChild(this.state.current);
      console.error(error.message);
      return;
    }
    const previous = this.state.current;
    const expired = this.state.older;
    const committed = { current: version, previous, older: this.state.previous };
    await writeJson(this.statePath, committed);
    this.state = committed;
    this.inspection = undefined;
    this.child.send({ type: "activate" }, () => {});
    this.staged = undefined;
    await this.status("updated");
    await rm(join(this.root, "database-backup"), { recursive: true, force: true });
    // Only remove a version recorded by this supervisor, never arbitrary user directories.
    if (versionPattern.test(expired) && !Object.values(committed).includes(expired)) {
      const path = join(this.versions, expired);
      try {
        if ((await readFile(join(path, "VERSION"), "utf8")).trim() === expired)
          await rm(path, { recursive: true, force: true });
      } catch (error) {
        if (error.code !== "ENOENT") console.warn("Old version cleanup:", error.message);
      }
    }
  }

  async check() {
    this.nextCheck = Date.now() + 120_000;
    this.checkedAt = new Date().toISOString();
    await this.status("checking");
    let target;
    try {
      const release = await this.releases.latest();
      target = release.version;
      if (this.staged?.version !== target || this.staged?.sha256 !== release.sha256)
        this.staged = undefined;
      if (target === this.state.failed) {
        await this.status("rolled_back", target);
      } else if (newerVersion(target, this.state.current)) {
        if (!this.staged) {
          await this.status("downloading", target);
          await this.releases.stage(release, this.versions);
          this.staged = release;
        }
        await this.status("waiting", target);
      } else await this.status("current");
      this.failures = 0;
      this.retryUntil = 0;
    } catch (error) {
      if (this.stopping) return;
      this.failures++;
      this.retryUntil = Math.max(
        Date.now() + Math.min(30 * 60_000, 60_000 * 2 ** Math.min(this.failures - 1, 5)),
        Number.isFinite(error.retryAt) ? error.retryAt : 0,
      );
      console.error("Release check:", error.message);
      await this.status("retrying", target);
    }
  }

  async run() {
    for (const name of await readdir(this.versions)) {
      if (name.startsWith(".download-"))
        await rm(join(this.versions, name), { recursive: true, force: true });
    }
    this.state = await readJson(this.statePath);
    if (this.state.attempt) await this.rollback();
    else await this.status("ready");
    await this.startChild(this.state.current);
    while (!this.stopping) {
      if (!this.child.connected) throw new Error("Platform process exited");
      if (Date.now() >= Math.max(this.nextCheck, this.retryUntil)) await this.check();
      if (this.staged && !this.stopping && !this.retryUntil)
        await this.install(this.staged.version);
      if (!this.stopping) await delay(1000);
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
