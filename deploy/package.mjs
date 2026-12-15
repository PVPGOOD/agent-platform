import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { createReadStream } from "node:fs";
import { cp, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  archiveName,
  parseManifest,
  repositoryPattern,
  signManifest,
} from "./runtime/manifest.mjs";

const [version, repository, outputDirectory = "release-assets"] = process.argv.slice(2);
if (process.platform !== "darwin" || process.arch !== "x64")
  throw new Error("The macos-x64 release must be built on Intel macOS");
if (!repository || !repositoryPattern.test(repository))
  throw new Error("Usage: node deploy/package.mjs vX.Y.Z owner/repository [output]");
const name = archiveName(version);
const signingKey = process.env.AGENT_RELEASE_SIGNING_KEY;
delete process.env.AGENT_RELEASE_SIGNING_KEY;
const output = resolve(outputDirectory);
const root = fileURLToPath(new URL("../", import.meta.url));
const staging = await mkdtemp(join(tmpdir(), "agent-platform-release-"));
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
    server,
  ];
  execFileSync("corepack", pnpmArgs, { cwd: root, stdio: "inherit" });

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
  await mkdir(output, { recursive: true });
  const archive = join(output, name);
  execFileSync("tar", ["-czf", archive, "-C", staging, "."], { stdio: "inherit" });
  // Check the extracted dependency tree as it will exist on the production host.
  const check = join(staging, ".verify");
  await mkdir(check);
  execFileSync("tar", ["-xf", archive, "-C", check], { stdio: "inherit" });
  execFileSync(process.execPath, ["--input-type=module", "-e", "await import('./dist/app.js')"], {
    cwd: join(check, "backends", "server"),
    stdio: "inherit",
  });
  const digest = createHash("sha256");
  for await (const chunk of createReadStream(archive)) digest.update(chunk);
  const sha256 = digest.digest("hex");
  const build = JSON.parse(
    await readFile(join(check, "backends/server/dist/build-info.json"), "utf8"),
  );
  if (build.version !== version || build.development)
    throw new Error("Unexpected server build version");
  const manifest = {
    repository,
    version,
    commit: build.commit,
    buildTime: build.timestamp,
    platforms: { "macos-x64": { file: name, sha256, size: (await stat(archive)).size } },
  };
  const json = JSON.stringify(signingKey ? signManifest(manifest, signingKey) : manifest);
  parseManifest(json, repository);
  await writeFile(join(output, "latest.json"), `${json}\n`);
  await writeFile(join(output, "SHA256SUMS"), `${sha256}  ${name}\n`);
} finally {
  await rm(staging, { recursive: true, force: true });
}
