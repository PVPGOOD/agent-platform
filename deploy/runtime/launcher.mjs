import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { versionPattern } from "./manifest.mjs";

// launchd keeps this small entry point. Never load a staged or uncommitted updater.
if (process.argv.length !== 3) throw new Error("Usage: node launcher.mjs INSTALL_DIRECTORY");
const root = resolve(process.argv[2]);
const { current, currentDigest, updaterDirectory } = JSON.parse(
  await readFile(join(root, "state.json"), "utf8"),
);
if (!versionPattern.test(current)) throw new Error("Invalid installed version");
const directory = updaterDirectory ?? (currentDigest ? `${current}-${currentDigest}` : current);
const [tag, digest, extra] = directory.split("-");
if (
  !versionPattern.test(tag) ||
  extra !== undefined ||
  (digest !== undefined && !/^[a-f0-9]{64}$/.test(digest))
)
  throw new Error("Invalid updater directory");
const runtime = join(root, "versions", directory, "deploy", "runtime");
const service = join(runtime, "service.mjs");
if (existsSync(join(runtime, "launcher.mjs")) && existsSync(service)) {
  await import(pathToFileURL(service).href);
} else {
  await import("./service.mjs");
}
