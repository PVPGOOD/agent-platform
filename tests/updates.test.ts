import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash, generateKeyPairSync } from "node:crypto";
import { once } from "node:events";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { temporaryDirectory, waitFor } from "./helpers.js";

for (const mode of ["updated", "rolled_back", "same-tag"] as const) {
  test(`the updater checks on request, waits for idle and handles ${mode}`, async () => {
    const outcome = mode === "same-tag" ? "updated" : mode;
    const root = await temporaryDirectory("updates");
    const fixture = join(root, "fixture");
    const data = join(root, "data");
    const version = "v1.0.0";
    const update = mode === "same-tag" ? version : "v1.0.1";
    const original = join(root, "versions", version, "backends", "server", "dist");
    const candidateRoot = join(fixture, "candidate");
    const candidate = join(candidateRoot, "backends", "server", "dist");
    const archive = `agent-platform-${update}-macos-x64.tar.gz`;
    const preload = join(fixture, "github.mjs");
    const service = fileURLToPath(new URL("../deploy/runtime/launcher.mjs", import.meta.url));
    const initialDatabase = "original database contents";
    let worker: ReturnType<typeof spawn> | undefined;
    let log = "";
    try {
      for (const directory of [data, original, candidate])
        await mkdir(directory, { recursive: true });
      const history = { current: version, previous: "v0.9.0", older: "v0.8.0" };
      for (const tag of [history.previous, history.older]) {
        await mkdir(join(root, "versions", tag), { recursive: true });
        await writeFile(join(root, "versions", tag, "VERSION"), tag);
      }
      await writeFile(join(root, "state.json"), JSON.stringify(history));
      await writeFile(join(root, "REPOSITORY"), "example/platform");
      await writeFile(join(data, "platform.sqlite"), initialDatabase);
      await writeFile(join(root, "busy"), "");
      await writeFile(join(fixture, "latest"), version);
      await writeFile(join(fixture, "commit"), "e".repeat(40));
      await writeFile(
        join(original, "build-info.json"),
        JSON.stringify({ commit: "e".repeat(40) }),
      );
      await writeFile(join(root, "versions", version, "VERSION"), version);
      await writeFile(
        join(original, "main.js"),
        `
      const fs = require("node:fs");
      const path = require("node:path");
      if (process.env.AGENT_UPDATE_TRIAL === "1" && fs.existsSync(path.join(process.env.AGENT_UPDATE_DIRECTORY, "incompatible"))) {
        fs.writeFileSync(process.env.DATABASE_PATH, "failed downgrade changed database");
        process.exit(1);
      }
      process.on("message", ({type,latest}) => {
        if (type === "update-info") fs.writeFileSync(path.join(process.env.AGENT_UPDATE_DIRECTORY,"inspected"), JSON.stringify(latest));
        if (type === "stop-if-idle" && fs.existsSync(path.join(process.env.AGENT_UPDATE_DIRECTORY, "busy")))
          process.send({type: "busy"});
        else if (type === "stop-if-idle" || type === "stop") process.exit(0);
      });
      process.on("disconnect", () => process.exit(0));
      setInterval(() => {
        const request = path.join(process.env.AGENT_UPDATE_DIRECTORY, "check");
        const inspect = path.join(process.env.AGENT_UPDATE_DIRECTORY, "inspect");
        const control = path.join(process.env.AGENT_UPDATE_DIRECTORY, "control");
        if (fs.existsSync(inspect)) {
          fs.unlinkSync(inspect);
          process.send({type:"inspect-update", id:"lookup"});
        }
        if (fs.existsSync(request)) {
          fs.unlinkSync(request);
          process.send({type: "check-update"});
        }
        if (fs.existsSync(control)) {
          const type = fs.readFileSync(control, "utf8");
          fs.unlinkSync(control);
          process.send({type, id:"control"});
        }
      }, 50);
      process.send({type: "ready", version: "${version}"});
    `,
      );
      await writeFile(join(candidateRoot, "VERSION"), update);
      await writeFile(
        join(candidate, "build-info.json"),
        JSON.stringify({ commit: "f".repeat(40) }),
      );
      await writeFile(
        join(candidate, "main.js"),
        `
        const fs = require("node:fs");
        const trial = process.env.AGENT_UPDATE_TRIAL === "1";
        if (!trial && ${mode !== "same-tag"}) process.exit(2);
        if (trial) fs.writeFileSync(process.env.DATABASE_PATH, "trial migrated database");
        else fs.writeFileSync(require("node:path").join(process.env.AGENT_UPDATE_DIRECTORY,"active-build"), "${"f".repeat(40)}");
        ${
          outcome === "rolled_back"
            ? "process.exit(1);"
            : `
          process.on("message", ({type}) => {
            if (type === "activate") fs.writeFileSync(require("node:path").join(process.env.AGENT_UPDATE_DIRECTORY, "activated"), "");
             if (type === "stop" || type === "stop-if-idle") process.exit(0);
           });
           setInterval(() => {
             const control = require("node:path").join(process.env.AGENT_UPDATE_DIRECTORY, "control");
             if (!fs.existsSync(control)) return;
             const type = fs.readFileSync(control, "utf8");
             fs.unlinkSync(control);
             process.send({type, id:"control"});
           }, 50);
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
       const publicManifest = async () => {
         const version = await readFile(new URL("latest", import.meta.url), "utf8");
         return Response.json({
           version, repository:"example/platform", commit:await readFile(new URL("commit", import.meta.url), "utf8"), buildTime:new Date().toISOString(),
           platforms:{"macos-x64":{file:"agent-platform-"+version+"-macos-x64.tar.gz",size:archive.length,sha256:"${digest}"}}
         });
       };
          globalThis.fetch = async (input, options) => {
            const url = String(input);
            const headers = new Headers(options.headers);
            if (url.endsWith("/latest/download/latest.json")) {
              if (headers.has("Authorization")) throw new Error("Unexpected public credentials");
               return publicManifest();
             }
            if (url.endsWith("/latest.json?asset_id=4")) return publicManifest();
           if (url.startsWith("https://mirror.invalid/")) {
             if (headers.has("Authorization")) throw new Error("Release mirror received a credential");
             if (!url.endsWith("/asset")) return Response.redirect("https://mirror.invalid/asset");
             await writeFile(new URL("mirrored", import.meta.url), "true");
             const payload = Buffer.from(archive);
              if (${outcome === "rolled_back"}) payload[0] ^= 1;
              if (${mode === "same-tag"}) {
                const offset = Number(headers.get("Range")?.match(/^bytes=(\\d+)-$/)?.[1] ?? 0);
                const allow = await readFile(new URL("allow-download", import.meta.url), "utf8").catch(() => "");
                if (offset) {
                  await writeFile(new URL("resumed", import.meta.url), String(offset));
                  return new Response(payload.subarray(offset), { status: 206, headers: {
                    "Content-Range": "bytes "+offset+"-"+(payload.length-1)+"/"+payload.length
                  } });
                }
                if (!allow) {
                  return new Response(new ReadableStream({
                    start(controller) { controller.enqueue(payload.subarray(0, Math.floor(payload.length / 2))); }
                  }), { headers: {"Content-Length": String(payload.length)} });
                }
              }
             return new Response(payload);
           }
           if (url.endsWith("/repos/example/platform")) return Response.json({ private: false });
            if (url.endsWith("/assets/1")) return new Response(manifest);
            if (url.endsWith("/assets/3")) return new Response("${digest}  agent-platform-${version}-macos-x64.tar.gz");
           if (url.endsWith("/assets/2")) {
             await writeFile(new URL("used-official", import.meta.url), "true");
             return new Response(archive);
           }
          if (!url.endsWith("/releases/latest")) throw new Error("Unexpected release request");
           const eTag = headers.get("If-None-Match");
           if (eTag) await writeFile(new URL("conditional", import.meta.url), eTag);
           else await writeFile(new URL("fresh", import.meta.url), "true");
           const tag = await readFile(new URL("latest", import.meta.url), "utf8");
           return Response.json({
             tag_name: tag,
           assets: [
             ...(headers.has("Authorization")
               ? [{ id: tag === "${version}" ? 3 : 1, name: "SHA256SUMS", size: manifest.length }]
               : [{ id: 4, name: "latest.json", state: "uploaded", size: 200 }]),
             { id: 2, name: "agent-platform-"+tag+"-macos-x64.tar.gz", state: "uploaded", size: archive.length },
          ],
          }, { headers: { ETag: '"release-fixture"' } });
      };
    `,
      );
      worker = spawn(process.execPath, ["--import", pathToFileURL(preload).href, service, root], {
        env: {
          ...process.env,
          AGENT_UPDATE_GITHUB_TOKEN: outcome === "updated" ? "" : "test-only",
          AGENT_UPDATE_PUBLIC_KEY: "",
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
      await writeFile(join(fixture, "commit"), "f".repeat(40));
      await writeFile(join(root, "inspect"), "");
      await waitFor(() =>
        readFile(join(root, "inspected")).then(
          () => true,
          () => false,
        ),
      );
      const inspection = JSON.parse(await readFile(join(root, "inspected"), "utf8"));
      assert.equal(inspection.version, update);
      assert.equal(inspection.newer, true);
      assert.equal((await status()).state, "current");
      await assert.rejects(readFile(join(fixture, "mirrored")), { code: "ENOENT" });
      await rm(join(fixture, "fresh"), { force: true });
      await writeFile(join(root, "check"), "");
      if (mode === "same-tag") {
        const control = (type: string) => writeFile(join(root, "control"), type);
        await waitFor(async () => {
          const current = await status();
          return current?.state === "downloading" && current.progress?.receivedBytes > 0;
        }, 10_000);
        assert.equal((await status()).progress.totalBytes, artifact.length);
        await control("pause-update");
        await waitFor(async () => (await status())?.state === "paused", 10_000);
        assert.equal(JSON.parse(await readFile(join(root, "state.json"), "utf8")).paused, true);
        await writeFile(join(fixture, "allow-download"), "1");
        await control("resume-update");
        await waitFor(async () => (await status())?.state === "waiting", 10_000);
        assert.ok(Number(await readFile(join(fixture, "resumed"), "utf8")) > 0);
        await control("cancel-update");
        await waitFor(async () => (await status())?.state === "cancelled", 10_000);
        assert.equal(
          JSON.parse(await readFile(join(root, "state.json"), "utf8")).hold.sha256,
          digest,
        );
        assert.equal(await readFile(join(data, "platform.sqlite"), "utf8"), initialDatabase);
        await writeFile(join(root, "check"), "");
      }
      await waitFor(async () => (await status())?.state === "waiting", 10_000);
      assert.equal(await readFile(join(fixture, "fresh"), "utf8"), "true");
      if (outcome === "rolled_back")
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
        assert.equal(saved.current, update);
        assert.equal(saved.currentDigest, digest);
        assert.equal(saved.previous, version);
        assert.equal(saved.older, history.previous);
        await waitFor(async () => {
          try {
            await readFile(join(root, "versions", history.older, "VERSION"));
            return false;
          } catch (error) {
            return (error as NodeJS.ErrnoException).code === "ENOENT";
          }
        });
        assert.equal(database, "trial migrated database");
        if (mode === "same-tag") {
          await writeFile(join(data, "platform.sqlite"), "data written after upgrade");
          await writeFile(join(root, "incompatible"), "");
          await writeFile(join(root, "control"), "rollback-update");
          await waitFor(async () => (await status())?.state === "rollback_failed", 10_000);
          assert.equal(
            await readFile(join(data, "platform.sqlite"), "utf8"),
            "data written after upgrade",
          );
          await rm(join(root, "incompatible"));
          await waitFor(() =>
            readFile(join(root, "active-build"), "utf8").then(
              (build) => build === "f".repeat(40),
              () => false,
            ),
          );
          await writeFile(join(root, "control"), "rollback-update");
          await waitFor(async () => (await status())?.state === "reverted", 10_000);
          const reverted = JSON.parse(await readFile(join(root, "state.json"), "utf8"));
          assert.equal(reverted.current, version);
          assert.equal(reverted.currentDigest, undefined);
          assert.equal(reverted.previousDigest, digest);
          assert.equal(reverted.hold.sha256, digest);
          assert.equal(
            await readFile(join(data, "platform.sqlite"), "utf8"),
            "data written after upgrade",
          );
        }
      } else {
        assert.equal(await readFile(join(fixture, "used-official"), "utf8"), "true");
        assert.deepEqual(saved, {
          ...history,
          prepared: `${update}-${digest}`,
          failed: update,
          failedDigest: digest,
        });
        assert.equal(
          await readFile(join(root, "versions", history.older, "VERSION"), "utf8"),
          history.older,
        );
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

const runtime = (file: string) =>
  import(new URL(`../deploy/runtime/${file}.mjs`, import.meta.url).href);
const repository = "example/platform";
const releaseName = "agent-platform-v1.0.0-macos-x64.tar.gz";
const data = Buffer.from("test release bytes");
const sha256 = createHash("sha256").update(data).digest("hex");

test("public lookup accepts old checksums only on 404, and pinned signatures cannot be downgraded", async (t) => {
  const { ReleaseClient } = await runtime("release");
  const { signManifest } = await runtime("manifest");
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const signed = signManifest(
    {
      repository,
      version: "v1.0.0",
      commit: "a".repeat(40),
      buildTime: new Date().toISOString(),
      platforms: { "macos-x64": { file: releaseName, sha256, size: data.length } },
    },
    privateKey.export({ format: "der", type: "pkcs8" }).toString("base64"),
  );
  let response = () => Response.json(signed);
  let legacyRequests = 0;
  t.mock.method(globalThis, "fetch", async (input: URL, options: RequestInit) => {
    assert.equal(input.origin, "https://github.com");
    assert.equal(new Headers(options.headers).has("Authorization"), false);
    if (input.pathname.endsWith("/latest.json")) return response();
    assert.ok(input.pathname.endsWith("/SHA256SUMS"));
    legacyRequests++;
    return new Response(`${sha256}  ${releaseName}\n`);
  });
  const client = new ReleaseClient(repository, "", t.signal);
  const pinned = new ReleaseClient(
    repository,
    "",
    t.signal,
    undefined,
    publicKey.export({ format: "der", type: "spki" }).toString("base64"),
  );
  assert.equal((await pinned.latest()).sha256, sha256);
  response = () => Response.json({ ...signed, commit: "b".repeat(40) });
  await assert.rejects(pinned.latest(), /signature/);
  response = () => Response.json({ ...signed, repository: "other/project" });
  await assert.rejects(client.latest(), /manifest/);
  response = () => new Response("overloaded", { status: 503 });
  await assert.rejects(client.latest(), /503/);
  assert.equal(legacyRequests, 0);
  response = () => new Response("", { status: 404 });
  assert.deepEqual(await client.latest(), { version: "v1.0.0", sha256, file: releaseName });
  await assert.rejects(pinned.latest(), /Signed release manifest required/);
});

test("manual lookup bypasses the cached release and requires uploaded assets", async (t) => {
  const { ReleaseClient } = await runtime("release");
  const client = new ReleaseClient(repository, "test-only", t.signal);
  let published = false;
  let freshRequests = 0;
  t.mock.method(globalThis, "fetch", async (input: URL, options: RequestInit) => {
    const headers = new Headers(options.headers);
    if (input.pathname.endsWith("/releases/latest")) {
      if (headers.has("If-None-Match")) return new Response(null, { status: 304 });
      freshRequests++;
      return Response.json(
        {
          tag_name: "v1.0.0",
          assets: [
            { id: 1, name: "SHA256SUMS", state: "uploaded" },
            {
              id: 2,
              name: releaseName,
              size: data.length,
              state: published ? "uploaded" : "starter",
            },
          ],
        },
        { headers: { ETag: '"cached-release"' } },
      );
    }
    assert.ok(input.pathname.endsWith("/assets/1"));
    return new Response(`${sha256}  ${releaseName}\n`);
  });

  const cached = await client.latest();
  assert.equal(await client.latest(), cached);
  await assert.rejects(client.artifact(await client.latest({ fresh: true })), /metadata mismatch/);
  published = true;
  const fresh = await client.artifact(await client.latest({ fresh: true }));
  assert.equal(fresh.sha256, sha256);
  assert.equal(freshRequests, 3);
});

test("a partial mirror download resumes on GitHub and verifies the entire archive", async (t) => {
  const { ReleaseClient } = await runtime("release");
  const client = new ReleaseClient(repository, "", t.signal, "https://gh.qwq.lu/");
  const root = await temporaryDirectory("resume");
  t.after(() => rm(root, { recursive: true, force: true }));
  const file = join(root, "partial");
  const artifact = await client.artifact({ version: "v1.0.0", sha256, size: data.length });
  let resumed = false;
  t.mock.method(globalThis, "fetch", async (input: URL, options: RequestInit) => {
    const headers = new Headers(options.headers);
    assert.equal(headers.has("Authorization"), false);
    if (input.origin === "https://gh.qwq.lu") {
      assert.equal(input.href, `https://gh.qwq.lu/${artifact.official}`);
      return new Response(data.subarray(0, 4));
    }
    assert.equal(input.href, artifact.official);
    assert.equal(headers.get("Range"), "bytes=4-");
    resumed = true;
    return new Response(data.subarray(4), {
      status: 206,
      headers: { "content-range": `bytes 4-${data.length - 1}/${data.length}` },
    });
  });
  await client.archive(artifact, file);
  assert.ok(resumed);
  assert.deepEqual(await readFile(file), data);
});

test("multi-platform manifest selects matching OS/arch and assemble-release builds unified manifest and notes", async () => {
  const { parseManifest, signManifest } = await runtime("manifest");
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const pubBase64 = publicKey.export({ format: "der", type: "spki" }).toString("base64");
  const privBase64 = privateKey.export({ format: "der", type: "pkcs8" }).toString("base64");

  const dir = await temporaryDirectory("assemble-release");
  try {
    const version = "v0.5.0";
    const repo = "PVPGOOD/agent-platform";
    const commit = "a".repeat(40);
    const buildTime = new Date().toISOString();
    for (const platform of ["macos-arm64", "macos-x64", "windows-x64", "linux-x64"] as const) {
      const content = Buffer.from(`archive-${platform}`);
      const file = `agent-platform-${version}-${platform}.tar.gz`;
      const hash = createHash("sha256").update(content).digest("hex");
      await writeFile(join(dir, file), content);
      await writeFile(
        join(dir, `meta-${platform}.json`),
        JSON.stringify({
          repository: repo,
          version,
          commit,
          buildTime,
          platform,
          asset: { file, sha256: hash, size: content.length },
        }),
      );
    }

    const script = fileURLToPath(new URL("../deploy/assemble-release.mjs", import.meta.url));
    execFileSync(process.execPath, [script, version, repo, dir], {
      env: { ...process.env, AGENT_RELEASE_SIGNING_KEY: privBase64 },
      stdio: "pipe",
    });

    const latestJson = await readFile(join(dir, "latest.json"), "utf8");
    const macArm = parseManifest(latestJson, repo, pubBase64, "macos-arm64");
    const winX64 = parseManifest(latestJson, repo, pubBase64, "windows-x64");
    const linuxX64 = parseManifest(latestJson, repo, pubBase64, "linux-x64");
    assert.equal(macArm.file, "agent-platform-v0.5.0-macos-arm64.tar.gz");
    assert.equal(winX64.file, "agent-platform-v0.5.0-windows-x64.tar.gz");
    assert.equal(winX64.builtAt, buildTime);
    assert.equal(linuxX64.file, "agent-platform-v0.5.0-linux-x64.tar.gz");

    const notes = await readFile(join(dir, "release-notes.md"), "utf8");
    assert.ok(notes.includes("Apple M 芯片（推荐）"));
    assert.ok(notes.includes("agent-platform-v0.5.0-windows-x64.tar.gz"));
    assert.ok(notes.includes("agent-platform-v0.5.0-linux-x64.tar.gz"));
    assert.ok(notes.includes("默认配置分离与一键重置"));

    // Verify stable latest-download alias files and SHA256SUMS entries exist
    const sums = await readFile(join(dir, "SHA256SUMS"), "utf8");
    for (const platform of ["macos-arm64", "macos-x64", "windows-x64", "linux-x64"] as const) {
      const stableFile = `agent-platform-${platform}.tar.gz`;
      assert.ok(sums.includes(`  ${stableFile}`));
      assert.equal(await readFile(join(dir, stableFile), "utf8"), `archive-${platform}`);
    }

    // Verify single-platform manifest still parses cleanly with fallback
    const single = signManifest(
      {
        repository: repo,
        version,
        commit,
        buildTime,
        platforms: {
          "macos-x64": {
            file: "agent-platform-v0.5.0-macos-x64.tar.gz",
            sha256: createHash("sha256").update("archive-macos-x64").digest("hex"),
            size: "archive-macos-x64".length,
          },
        },
      },
      privBase64,
    );
    assert.equal(
      parseManifest(JSON.stringify(single), repo, pubBase64, "windows-x64").platform,
      "macos-x64",
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
