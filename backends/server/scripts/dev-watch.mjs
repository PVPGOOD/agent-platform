import { readdirSync, statSync, watch } from "node:fs";
import { spawn } from "node:child_process";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const serverDir = fileURLToPath(new URL("../", import.meta.url));
const repoRoot = resolve(serverDir, "../..");
const watchDirs = [
  resolve(serverDir, "src"),
  resolve(repoRoot, "contracts/api/src"),
  resolve(repoRoot, "packages/core/src"),
  resolve(repoRoot, "packages/domains/src"),
  resolve(repoRoot, "packages/models/src"),
  resolve(repoRoot, "packages/protocol/src"),
  resolve(repoRoot, "packages/store/src"),
  resolve(repoRoot, "packages/tools/src"),
];
const watchedExt = /\.(ts|tsx|js|mjs|json)$/;
const mtimes = new Map();
let child = null;
let restartTimer = null;
let stopping = false;

function seedDirectory(dir) {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const fullPath = resolve(dir, entry.name);
    if (entry.isDirectory()) {
      seedDirectory(fullPath);
    } else if (entry.isFile() && watchedExt.test(entry.name)) {
      try {
        mtimes.set(fullPath, statSync(fullPath).mtimeMs);
      } catch {
        // Ignore transient files removed during scan.
      }
    }
  }
}

function hasRealChange(fullPath) {
  try {
    const mtime = statSync(fullPath).mtimeMs;
    if (mtimes.get(fullPath) === mtime) return false;
    mtimes.set(fullPath, mtime);
    return true;
  } catch {
    if (!mtimes.has(fullPath)) return false;
    mtimes.delete(fullPath);
    return true;
  }
}

function stopChild(callback) {
  if (!child) {
    callback?.();
    return;
  }
  const proc = child;
  child = null;
  let done = false;
  const finish = () => {
    if (done) return;
    done = true;
    callback?.();
  };
  proc.once("exit", finish);
  proc.kill("SIGTERM");
  setTimeout(() => {
    if (!done) {
      try {
        proc.kill("SIGKILL");
      } catch {
        // Process already exited.
      }
      finish();
    }
  }, 2000).unref();
}

function startChild(reason) {
  if (stopping) return;
  if (reason) console.log(`[dev-watch] restarting (${reason})`);
  child = spawn(
    process.execPath,
    ["--conditions=development", "--import", "tsx", "src/main.ts"],
    {
      cwd: serverDir,
      stdio: "inherit",
      env: process.env,
    },
  );
  const started = child;
  started.once("exit", (code, signal) => {
    if (child === started) child = null;
    if (!stopping && code !== null && code !== 0) {
      console.log(`[dev-watch] server exited (code=${code}, signal=${signal ?? "none"})`);
    }
  });
}

function scheduleRestart(file) {
  if (stopping) return;
  clearTimeout(restartTimer);
  restartTimer = setTimeout(() => {
    stopChild(() => startChild(file));
  }, 250);
}

for (const dir of watchDirs) {
  seedDirectory(dir);
  watch(dir, { recursive: true }, (_event, filename) => {
    if (!filename || !watchedExt.test(filename)) return;
    const fullPath = resolve(dir, filename);
    if (!hasRealChange(fullPath)) return;
    scheduleRestart(filename);
  });
}

startChild();

function shutdown() {
  stopping = true;
  clearTimeout(restartTimer);
  stopChild(() => process.exit(0));
}
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
