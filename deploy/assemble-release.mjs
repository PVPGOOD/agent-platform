import { createHash } from "node:crypto";
import { createReadStream, existsSync } from "node:fs";
import { copyFile, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  parseManifest,
  repositoryPattern,
  signManifest,
  supportedPlatforms,
  versionPattern,
} from "./runtime/manifest.mjs";

const [version, repository, assetsDir = "release-assets"] = process.argv.slice(2);
if (
  !version ||
  !versionPattern.test(version) ||
  !repository ||
  !repositoryPattern.test(repository)
) {
  throw new Error("Usage: node deploy/assemble-release.mjs vX.Y.Z owner/repository [assetsDir]");
}

const signingKey = process.env.AGENT_RELEASE_SIGNING_KEY;
delete process.env.AGENT_RELEASE_SIGNING_KEY;

const dir = resolve(assetsDir);
const root = fileURLToPath(new URL("../", import.meta.url));
const files = await readdir(dir);
const metaFiles = files.filter((f) => /^meta-[a-z0-9-]+\.json$/.test(f)).sort();
if (!metaFiles.length) throw new Error(`No meta-*.json files found in ${dir}`);

let commit = "";
let buildTime = "";
const platforms = {};

async function sha256File(filePath) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(filePath)) hash.update(chunk);
  return hash.digest("hex");
}

for (const metaFile of metaFiles) {
  const meta = JSON.parse(await readFile(join(dir, metaFile), "utf8"));
  if (meta.version !== version || meta.repository !== repository) {
    throw new Error(`Metadata version/repository mismatch in ${metaFile}`);
  }
  if (!commit) commit = meta.commit;
  if (!buildTime) buildTime = meta.buildTime;
  const archivePath = join(dir, meta.asset.file);
  const actualSha = await sha256File(archivePath);
  const actualSize = (await stat(archivePath)).size;
  if (actualSha !== meta.asset.sha256 || actualSize !== meta.asset.size) {
    throw new Error(`Checksum/size mismatch for ${meta.asset.file}`);
  }
  platforms[meta.platform] = { ...meta.asset, builtAt: meta.buildTime };
}

const orderedPlatforms = Object.fromEntries(
  supportedPlatforms.filter((key) => key in platforms).map((key) => [key, platforms[key]]),
);
if (!Object.keys(orderedPlatforms).length) {
  throw new Error("No valid platform assets assembled");
}

const manifest = {
  repository,
  version,
  commit,
  buildTime,
  platforms: orderedPlatforms,
};
const manifestJson = JSON.stringify(signingKey ? signManifest(manifest, signingKey) : manifest);
for (const key of Object.keys(orderedPlatforms)) {
  parseManifest(manifestJson, repository, undefined, key);
}

await writeFile(join(dir, "latest.json"), `${manifestJson}\n`);
const sums = [];
for (const [platform, entry] of Object.entries(orderedPlatforms)) {
  sums.push(`${entry.sha256}  ${entry.file}`);
  const stableFile = `agent-platform-${platform}.tar.gz`;
  await copyFile(join(dir, entry.file), join(dir, stableFile));
  sums.push(`${entry.sha256}  ${stableFile}`);
}
await writeFile(join(dir, "SHA256SUMS"), `${sums.join("\n")}\n`);

function extractChangelogSection(changelogText, targetVersion) {
  const escaped = targetVersion.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const headingRegex = new RegExp(`^##\\s+(?:\\[${escaped}\\]|${escaped})(?:\\s.*)?$`, "m");
  const match = headingRegex.exec(changelogText);
  if (!match) return "";
  const rest = changelogText.slice(match.index + match[0].length);
  const nextHeading = /^##\s+/m.exec(rest);
  return (nextHeading ? rest.slice(0, nextHeading.index) : rest).trim();
}

const baseDownload = `https://github.com/${repository}/releases/download/${version}`;
const link = (key, label) =>
  orderedPlatforms[key] ? `[${label}](${baseDownload}/${orderedPlatforms[key].file})` : null;

const downloadLines = [
  "## 下载地址",
  "",
  "> 运行需本机已安装 **Node.js 24+**。下载对应平台压缩包及 `SHA256SUMS`，校验后解压并按 [生产部署指南](https://github.com/" +
    repository +
    "/blob/main/deploy/README.md) 安装运行。",
  "",
];

const winLink = link("windows-x64", "64位（推荐）");
if (winLink) {
  downloadLines.push("### Windows", `- ${winLink}`, "");
}

const macLinks = [
  link("macos-arm64", "Apple M 芯片（推荐）"),
  link("macos-x64", "Intel 芯片"),
].filter(Boolean);
if (macLinks.length) {
  downloadLines.push("### macOS", `- ${macLinks.join(" | ")}`, "");
}

const linuxLink = link("linux-x64", "64位（推荐）");
if (linuxLink) {
  downloadLines.push("### Linux", `- ${linuxLink}`, "");
}

downloadLines.push(
  "### 校验文件与自动更新清单",
  `- [\`SHA256SUMS\`](${baseDownload}/SHA256SUMS) | [\`latest.json\`](${baseDownload}/latest.json)`,
  "",
);

const changelogPath = join(root, "CHANGELOG.md");
let changelogBody = "";
if (existsSync(changelogPath)) {
  changelogBody = extractChangelogSection(await readFile(changelogPath, "utf8"), version);
}

const notesParts = [downloadLines.join("\n").trimEnd()];
if (changelogBody) {
  notesParts.push(`## 更新日志\n\n${changelogBody}`);
}
notesParts.push(
  `> 完整变更记录见 [\`CHANGELOG.md\`](https://github.com/${repository}/blob/${version}/CHANGELOG.md)`,
);

await writeFile(join(dir, "release-notes.md"), `${notesParts.join("\n\n")}\n`);
console.log(`Assembled ${version} for platforms: ${Object.keys(orderedPlatforms).join(", ")}`);
