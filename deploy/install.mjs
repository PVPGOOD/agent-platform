import { cp, mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { archiveName, repositoryPattern } from "./runtime/manifest.mjs";

if (process.argv.length !== 3)
  throw new Error("Usage: node deploy/install.mjs NEW_INSTALL_DIRECTORY");
const source = fileURLToPath(new URL("../", import.meta.url));
const root = resolve(process.argv[2]);
const version = (await readFile(join(source, "VERSION"), "utf8")).trim();
archiveName(version);
const repository = (await readFile(join(source, "REPOSITORY"), "utf8")).trim();
if (!repositoryPattern.test(repository)) throw new Error("Invalid release repository");
// Require a new directory so re-running installation cannot overwrite live state.
await mkdir(root, { mode: 0o700 });
const installed = join(root, "versions", version);
await mkdir(installed, { recursive: true });
for (const path of ["backends", "frontends", "docker", "VERSION"])
  await cp(join(source, path), join(installed, path), { recursive: true, verbatimSymlinks: true });
await cp(join(source, "deploy", "runtime"), join(installed, "deploy", "runtime"), {
  recursive: true,
});
for (const path of ["runtime", "service", "README.md"])
  await cp(join(source, "deploy", path), join(root, path), { recursive: true });
await mkdir(join(root, "data"), { mode: 0o700 });
await writeFile(join(root, "REPOSITORY"), `${repository}\n`, { flag: "wx" });
await writeFile(join(root, "state.json"), JSON.stringify({ current: version }), {
  flag: "wx",
  mode: 0o600,
});
console.log(`Installed ${version}. Configure data/.env and register the host service (README.md).`);
