import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { temporaryDirectory, waitFor } from "./helpers.js";

for (const outcome of ["updated", "rolled_back"] as const) {
  test(`the updater checks on request, waits for idle and reports ${outcome}`, async () => {
    const root = await temporaryDirectory("updates");
    const fixture = join(root, "fixture");
    const data = join(root, "data");
    const version = "v1.0.0";
    const update = "v1.0.1";
    const original = join(root, "versions", version, "backends", "server", "dist");
    const candidateRoot = join(fixture, "candidate");
    const candidate = join(candidateRoot, "backends", "server", "dist");
    const archive = `agent-platform-${update}-darwin-x64.tar.gz`;
    const preload = join(fixture, "github.mjs");
    const service = fileURLToPath(new URL("../deploy/runtime/service.mjs", import.meta.url));
    const initialDatabase = "original database contents";
    let worker: ReturnType<typeof spawn> | undefined;
    let log = "";
    try {
      for (const directory of [data, original, candidate])
        await mkdir(directory, { recursive: true });
      await writeFile(join(root, "state.json"), JSON.stringify({ current: version }));
      await writeFile(join(root, "REPOSITORY"), "example/platform");
      await writeFile(join(data, "platform.sqlite"), initialDatabase);
      await writeFile(join(root, "busy"), "");
      await writeFile(join(fixture, "latest"), version);
      await writeFile(
        join(original, "main.js"),
        `
      const fs = require("node:fs");
      const path = require("node:path");
      process.on("message", ({type}) => {
        if (type === "stop-if-idle" && fs.existsSync(path.join(process.env.AGENT_UPDATE_DIRECTORY, "busy")))
          process.send({type: "busy"});
        else if (type === "stop-if-idle" || type === "stop") process.exit(0);
      });
      process.on("disconnect", () => process.exit(0));
      setInterval(() => {
        const request = path.join(process.env.AGENT_UPDATE_DIRECTORY, "check");
        if (fs.existsSync(request)) {
          fs.unlinkSync(request);
          process.send({type: "check-update"});
        }
      }, 50);
      process.send({type: "ready", version: "${version}"});
    `,
      );
      await writeFile(join(candidateRoot, "VERSION"), update);
      await writeFile(
        join(candidate, "main.js"),
        `
        const fs = require("node:fs");
        if (process.env.AGENT_UPDATE_TRIAL !== "1") process.exit(2);
        fs.writeFileSync(process.env.DATABASE_PATH, "trial migrated database");
        ${
          outcome === "rolled_back"
            ? "process.exit(1);"
            : `
          process.on("message", ({type}) => {
            if (type === "activate") fs.writeFileSync(require("node:path").join(process.env.AGENT_UPDATE_DIRECTORY, "activated"), "");
            if (type === "stop") process.exit(0);
          });
          process.on("disconnect", () => process.exit(0));
          process.send({type: "ready", version: "${update}"});
        `
        }
    `,
      );
      execFileSync("tar", ["-czf", join(fixture, archive), "-C", candidateRoot, "."]);
      const artifact = await readFile(join(fixture, archive));
      const digest = createHash("sha256").update(artifact).digest("hex");
      const manifest = `${digest}  ${archive}\n`;
      await writeFile(
        preload,
        `
        import { readFile, writeFile } from "node:fs/promises";
      const archive = await readFile(new URL(${JSON.stringify(archive)}, import.meta.url));
      const manifest = ${JSON.stringify(manifest)};
         globalThis.fetch = async (input, options) => {
           const url = String(input);
           const headers = new Headers(options.headers);
           if (url.startsWith("https://mirror.invalid/")) {
             if (headers.has("Authorization")) throw new Error("Release mirror received a credential");
             if (!url.endsWith("/asset")) return Response.redirect("https://mirror.invalid/asset");
             await writeFile(new URL("mirrored", import.meta.url), "true");
             const payload = Buffer.from(archive);
             if (${outcome === "rolled_back"}) payload[0] ^= 1;
             return new Response(payload);
           }
           if (url.endsWith("/repos/example/platform")) return Response.json({ private: false });
           if (url.endsWith("/assets/1")) return new Response(manifest);
           if (url.endsWith("/assets/2")) {
             await writeFile(new URL("used-official", import.meta.url), "true");
             return new Response(archive);
           }
          if (!url.endsWith("/releases/latest")) throw new Error("Unexpected release request");
           const eTag = headers.get("If-None-Match");
          if (eTag) await writeFile(new URL("conditional", import.meta.url), eTag);
          return Response.json({
            tag_name: await readFile(new URL("latest", import.meta.url), "utf8"),
          assets: [
            { id: 1, name: "SHA256SUMS", size: manifest.length },
            { id: 2, name: "${archive}", size: archive.length },
          ],
          }, { headers: { ETag: '"release-fixture"' } });
      };
    `,
      );
      worker = spawn(process.execPath, ["--import", pathToFileURL(preload).href, service, root], {
        env: {
          ...process.env,
          AGENT_UPDATE_GITHUB_TOKEN: "test-only",
          AGENT_UPDATE_DOWNLOAD_PROXY: "https://mirror.invalid/",
          DATABASE_PATH: "platform.sqlite",
        },
        windowsHide: true,
      });
      worker.stderr?.on("data", (chunk) => {
        log += chunk.toString();
      });
      const status = async () => {
        if (worker?.exitCode !== null) assert.fail(log || "Updater stopped unexpectedly");
        try {
          return JSON.parse(await readFile(join(root, "status.json"), "utf8"));
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        }
      };
      await waitFor(async () => (await status())?.state === "current", 10_000);
      await writeFile(join(fixture, "latest"), update);
      await writeFile(join(root, "check"), "");
      await waitFor(async () => (await status())?.state === "waiting", 10_000);
      assert.equal(await readFile(join(fixture, "conditional"), "utf8"), '"release-fixture"');
      assert.equal(await readFile(join(fixture, "mirrored"), "utf8"), "true");
      assert.equal(await readFile(join(data, "platform.sqlite"), "utf8"), initialDatabase);
      await rm(join(root, "busy"));
      await waitFor(async () => (await status())?.state === outcome, 10_000);
      const saved = JSON.parse(await readFile(join(root, "state.json"), "utf8"));
      const database = await readFile(join(data, "platform.sqlite"), "utf8");
      if (outcome === "updated") {
        await assert.rejects(readFile(join(fixture, "used-official")), { code: "ENOENT" });
        await waitFor(() =>
          readFile(join(root, "activated")).then(
            () => true,
            () => false,
          ),
        );
        assert.deepEqual(saved, { current: update, previous: version });
        assert.equal(database, "trial migrated database");
      } else {
        assert.equal(await readFile(join(fixture, "used-official"), "utf8"), "true");
        assert.deepEqual(saved, { current: version, failed: update });
        assert.equal(database, initialDatabase);
      }
    } finally {
      if (worker && worker.exitCode === null && worker.signalCode === null) {
        const exited = once(worker, "exit");
        worker.kill();
        await exited;
      }
      await rm(root, { recursive: true, force: true });
    }
  });
}
