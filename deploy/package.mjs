import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { createReadStream, existsSync } from "node:fs";
import { copyFile, cp, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  archiveName,
  currentPlatformKey,
  parseManifest,
  repositoryPattern,
  signManifest,
  supportedPlatforms,
} from "./runtime/manifest.mjs";

const rawArgs = process.argv.slice(2);
const positional = rawArgs.filter((arg) => !arg.startsWith("--"));
const alsoPlatforms = rawArgs
  .filter((arg) => arg.startsWith("--also-platform="))
  .map((arg) => arg.slice("--also-platform=".length))
  .filter(Boolean);
const metaOnly = rawArgs.includes("--meta-only");

const [version, repository, outputDirectory = "release-assets", explicitPlatform] = positional;
const primaryPlatform = explicitPlatform || currentPlatformKey();

if (!version || !repository || !repositoryPattern.test(repository)) {
  throw new Error(
    "Usage: node deploy/package.mjs vX.Y.Z owner/repository [output] [platform] [--also-platform=key] [--meta-only]",
  );
}
const targets = [...new Set([primaryPlatform, ...alsoPlatforms])];
for (const target of targets) {
  if (!supportedPlatforms.includes(target)) {
    throw new Error(`Unsupported target platform: ${target}`);
  }
}

const primaryName = archiveName(version, primaryPlatform);
const signingKey = process.env.AGENT_RELEASE_SIGNING_KEY;
delete process.env.AGENT_RELEASE_SIGNING_KEY;
const output = resolve(outputDirectory);
const root = fileURLToPath(new URL("../", import.meta.url));
await mkdir(output, { recursive: true });
// Keep staging on the same drive/filesystem as the workspace root to avoid
// Windows cross-drive relative-path bugs in `pnpm deploy` (e.g. C:\Temp vs D:\a).
const staging = await mkdtemp(join(output, ".staging-"));
try {
  const server = join(staging, "backends", "server");
  const pnpmArgs = [
    "pnpm",
    "--filter",
    "@agent-platform/server",
    "deploy",
    "--prod",
    "--config.inject-workspace-packages=true",
    "--config.node-linker=hoisted",
    ...(process.platform === "win32" ? ["--config.symlink=false"] : []),
    server,
  ];
  execFileSync(process.platform === "win32" ? "corepack.cmd" : "corepack", pnpmArgs, {
    cwd: root,
    stdio: "inherit",
    shell: process.platform === "win32",
  });

  for (const path of [
    "frontends/console/dist",
    "deploy/runtime",
    "deploy/service",
    "deploy/install.mjs",
    "deploy/README.md",
    "docker/agent-sandbox.Dockerfile",
    "LICENSE",
  ])
    await cp(join(root, path), join(staging, path), { recursive: true });
  await writeFile(join(staging, "VERSION"), `${version}\n`);
  await writeFile(join(staging, "REPOSITORY"), `${repository}\n`);

  const gitUsrBin = "C:\\Program Files\\Git\\usr\\bin";
  const useGitTar = process.platform === "win32" && existsSync(join(gitUsrBin, "tar.exe"));
  const tarBin = useGitTar ? join(gitUsrBin, "tar.exe") : "tar";
  const tarEnv = useGitTar
    ? { ...process.env, PATH: `${gitUsrBin};${process.env.PATH ?? ""}` }
    : process.env;
  const primaryArchive = join(output, primaryName);
  const stagingName = basename(staging);
  // Use relative paths from `output` so GNU tar on Windows never treats `C:\...` as a remote host.
  execFileSync(tarBin, ["-czf", primaryName, "-C", stagingName, "."], {
    cwd: output,
    env: tarEnv,
    stdio: "inherit",
  });

  // Check the extracted dependency tree as it will exist on the production host.
  const check = join(staging, ".verify");
  await mkdir(check);
  execFileSync(tarBin, ["-xf", primaryName, "-C", `${stagingName}/.verify`], {
    cwd: output,
    env: tarEnv,
    stdio: "inherit",
  });
  execFileSync(process.execPath, ["--input-type=module", "-e", "await import('./dist/app.js')"], {
    cwd: join(check, "backends", "server"),
    stdio: "inherit",
  });

  const digest = createHash("sha256");
  for await (const chunk of createReadStream(primaryArchive)) digest.update(chunk);
  const sha256 = digest.digest("hex");
  const size = (await stat(primaryArchive)).size;
  const build = JSON.parse(
    await readFile(join(check, "backends/server/dist/build-info.json"), "utf8"),
  );
  if (build.version !== version || build.development)
    throw new Error("Unexpected server build version");

  const platforms = {};
  for (const target of targets) {
    const file = archiveName(version, target);
    const dest = join(output, file);
    if (target !== primaryPlatform) {
      await copyFile(primaryArchive, dest);
    }
    platforms[target] = { file, sha256, size, builtAt: build.timestamp };
    await writeFile(
      join(output, `meta-${target}.json`),
      `${JSON.stringify({
        repository,
        version,
        commit: build.commit,
        buildTime: build.timestamp,
        platform: target,
        asset: { file, sha256, size },
      })}\n`,
    );
  }

  if (!metaOnly) {
    const manifest = {
      repository,
      version,
      commit: build.commit,
      buildTime: build.timestamp,
      platforms,
    };
    const json = JSON.stringify(signingKey ? signManifest(manifest, signingKey) : manifest);
    parseManifest(json, repository, undefined, primaryPlatform);
    await writeFile(join(output, "latest.json"), `${json}\n`);
    const sums = Object.values(platforms)
      .map((entry) => `${entry.sha256}  ${entry.file}`)
      .join("\n");
    await writeFile(join(output, "SHA256SUMS"), `${sums}\n`);
  }
} finally {
  await rm(staging, { recursive: true, force: true });
}
