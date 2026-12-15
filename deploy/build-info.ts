import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

export function buildInfo(root: string, development: boolean) {
  let description = "";
  try {
    description = execFileSync(
      "git",
      [
        "describe",
        "--tags",
        "--always",
        "--long",
        "--abbrev=64",
        "--dirty",
        "--match=v[0-9]*",
        "--exclude=*-*",
        "--exclude=*+*",
      ],
      { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
    ).trim();
  } catch {
    // Source archives can be built without Git metadata.
  }
  const [, tag, distance, commit, dirty] =
    /^(?:(v\d+\.\d+\.\d+)-(\d+)-g)?([a-f0-9]+)(-dirty)?$/.exec(description) ?? [];
  const release = !development && distance === "0" && !dirty;
  return {
    version: tag ? (release ? tag : `${tag}-dev`) : null,
    commit: commit ?? null,
    timestamp: new Date().toISOString(),
    development,
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const root = fileURLToPath(new URL("../", import.meta.url));
  writeFileSync("dist/build-info.json", JSON.stringify(buildInfo(root, false)));
}
