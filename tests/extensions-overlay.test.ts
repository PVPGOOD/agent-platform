import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  ONDEMAND_SKILLS,
  configureSkillsOverlay,
  formatGuideKey,
  getSkillsOverlayInfo,
  readSkills,
  validateSkillsDirectory,
} from "@agent-platform/domains";
import { PlatformStore } from "@agent-platform/store";
import {
  ExtensionToolExecutionError,
  ExtensionToolValidationError,
  ToolRegistry,
  type ToolAudit,
} from "@agent-platform/tools";
import { McpExtensions } from "../backends/server/src/mcp.js";
import { ExtensionPluginMcpAdapter } from "../backends/server/src/extensions/plugin-adapter.js";
import { AgentMcp } from "../backends/server/src/agent-mcp.js";
import { BuiltinMcpRegistry, type BuiltinMcpPlugin } from "../backends/server/src/builtin-mcp.js";
import { CredentialVault } from "../backends/server/src/credentials.js";
import { readConfig } from "../backends/server/src/config.js";
import { parseOfficialMcpCatalog } from "../backends/server/src/official-mcp.js";
import {
  ExtensionManager,
  extractLatestReleaseForPack,
  parseExtensionManifest,
} from "../backends/server/src/extensions/index.js";

function withTempDir(fn: (dir: string) => void | Promise<void>) {
  const dir = mkdtempSync(join(tmpdir(), "ap-ext-test-"));
  const finish = () => rmSync(dir, { recursive: true, force: true });
  try {
    const out = fn(dir);
    if (out && typeof (out as Promise<void>).finally === "function") {
      return (out as Promise<void>).finally(finish);
    }
    finish();
  } catch (err) {
    finish();
    throw err;
  }
}

function makeSkill(root: string, category: string, name: string, body: string, kind = "ondemand") {
  const dir = join(root, "ondemand", category, name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "SKILL.md"),
    `---\nname: ${name}\nkind: ${kind}\ntitle: ${name}\ndescription: test skill ${name}\n---\n\n${body}\n`,
    "utf8",
  );
  return dir;
}

test("skills overlay applies pack > bundled and local > pack, including system skills", () =>
  withTempDir((dir) => {
    const packDir = join(dir, "pack-skills");
    const localDir = join(dir, "local-skills");
    makeSkill(packDir, "chat", "ext-demo-skill", "Pack body v1");
    makeSkill(localDir, "chat", "ext-demo-skill", "Local body override");
    makeSkill(localDir, "policies", "ext-system-demo", "System body override", "system");
    try {
      const packInfo = configureSkillsOverlay({ packDir, localDir: null });
      assert.equal(packInfo.packCount, 1);
      const fromPack = readSkills(["ext-demo-skill"]).skills[0];
      assert.equal(fromPack?.content, "Pack body v1");
      assert.equal(fromPack?.source, "pack");
      const keyV1 = formatGuideKey("ext-demo-skill");

      const localInfo = configureSkillsOverlay({ packDir, localDir });
      assert.equal(localInfo.localCount, 1);
      assert.ok(localInfo.totalSystem >= 1);
      const fromLocal = readSkills(["ext-demo-skill"]).skills[0];
      assert.equal(fromLocal?.content, "Local body override");
      assert.equal(fromLocal?.source, "local");
      const keyV2 = formatGuideKey("ext-demo-skill");
      assert.notEqual(keyV1, keyV2);

      // Duplicate skill name within a single pack is still rejected.
      const badDir = join(dir, "bad-skills");
      makeSkill(badDir, "chat", "dup-skill", "First");
      makeSkill(badDir, "coding", "dup-skill", "Second");
      assert.throws(() => validateSkillsDirectory(badDir));
      assert.throws(() => configureSkillsOverlay({ packDir: badDir, localDir: null }));
      // Previous valid overlay remains active.
      assert.equal(getSkillsOverlayInfo().localCount, 1);
      assert.ok(ONDEMAND_SKILLS.some((s) => s.name === "ext-demo-skill"));
    } finally {
      configureSkillsOverlay({ packDir: null, localDir: null });
    }
  }));

test("strict skills contract rejects flat .md, invalid frontmatter, name mismatch, and dead reference links", () =>
  withTempDir((dir) => {
    const strictDir = join(dir, "strict");
    // Valid directory skill with optional references/, scripts/, assets/.
    const validDir = makeSkill(
      strictDir,
      "chat",
      "strict-ok",
      "See references/guide.md for details.",
    );
    mkdirSync(join(validDir, "references"), { recursive: true });
    mkdirSync(join(validDir, "scripts"), { recursive: true });
    mkdirSync(join(validDir, "assets"), { recursive: true });
    writeFileSync(join(validDir, "references", "guide.md"), "# Guide\n", "utf8");
    writeFileSync(join(validDir, "scripts", "check.mjs"), "export {};\n", "utf8");
    writeFileSync(join(validDir, "assets", "template.txt"), "hello\n", "utf8");

    // 1. Flat .md skill must not be registered.
    mkdirSync(join(strictDir, "ondemand", "chat"), { recursive: true });
    writeFileSync(
      join(strictDir, "ondemand", "chat", "flat-skill.md"),
      "---\nname: flat-skill\ndescription: flat\n---\n\nbody\n",
      "utf8",
    );
    // 2. Missing frontmatter must not be registered.
    const noFm = join(strictDir, "ondemand", "chat", "no-fm");
    mkdirSync(noFm, { recursive: true });
    writeFileSync(join(noFm, "SKILL.md"), "# No frontmatter\n", "utf8");
    // 3. Name mismatch must not be registered.
    const mismatch = join(strictDir, "ondemand", "chat", "dir-name");
    mkdirSync(mismatch, { recursive: true });
    writeFileSync(
      join(mismatch, "SKILL.md"),
      "---\nname: other-name\ndescription: mismatch\n---\n\nbody\n",
      "utf8",
    );
    // 4. Dead reference link must not be registered.
    makeSkill(strictDir, "chat", "dead-ref", "Read references/missing.md");

    try {
      assert.throws(() => validateSkillsDirectory(strictDir));
      configureSkillsOverlay({ packDir: strictDir, localDir: null });
      const registered = readSkills([
        "strict-ok",
        "flat-skill",
        "no-fm",
        "dir-name",
        "other-name",
        "dead-ref",
      ]);
      assert.deepEqual(
        registered.skills.map((s) => s.name),
        ["strict-ok"],
      );
      assert.deepEqual(registered.skills[0]?.references, ["guide.md"]);
      assert.deepEqual(registered.skills[0]?.scripts, ["check.mjs"]);
      assert.deepEqual(registered.skills[0]?.assets, ["template.txt"]);
    } finally {
      configureSkillsOverlay({ packDir: null, localDir: null });
    }
  }));

test("official MCP catalog parser validates HTTPS, fingerprints, and required properties", () => {
  const fp = "a".repeat(64);
  const valid = parseOfficialMcpCatalog({
    schemaVersion: 1,
    servers: {
      demo_docs: {
        url: "https://example.com/mcp",
        docsOrigin: "https://example.com",
        fixedArguments: { context: "docs" },
        tools: {
          search_docs: {
            description: "Search docs",
            fingerprint: fp,
            required: ["query", "context"],
            properties: { query: { type: "string" }, context: { type: "string" } },
          },
        },
      },
    },
  });
  assert.ok(valid.demo_docs);

  assert.throws(() =>
    parseOfficialMcpCatalog({
      schemaVersion: 1,
      servers: {
        insecure: {
          url: "http://example.com/mcp",
          docsOrigin: "https://example.com",
          fixedArguments: {},
          tools: {},
        },
      },
    }),
  );

  assert.throws(() =>
    parseOfficialMcpCatalog({
      schemaVersion: 1,
      servers: {
        bad_fp: {
          url: "https://example.com/mcp",
          docsOrigin: "https://example.com",
          fixedArguments: {},
          tools: {
            t1: {
              description: "bad",
              fingerprint: "not-a-sha256",
              required: [],
              properties: {},
            },
          },
        },
      },
    }),
  );
});

test("ExtensionManager verifies Ed25519 signature, checks by tag prefix, applies and rolls back", async () =>
  withTempDir(async (dir) => {
    const repo = "owner/agent-platform-extensions";
    const { publicKey, privateKey } = generateKeyPairSync("ed25519");
    const pubBase64 = publicKey.export({ format: "der", type: "spki" }).toString("base64");

    // Build signed skills v1.0.0 tarball.
    const stage = join(dir, "stage");
    makeSkill(join(stage, "skills"), "chat", "ext-remote-skill", "Remote v1.0.0 body");
    writeFileSync(join(stage, "VERSION"), "v1.0.0\n", "utf8");
    writeFileSync(join(stage, "PACK"), "skills\n", "utf8");
    const archivePath = join(dir, "skills-v1.0.0.tar.gz");
    execFileSync("tar", ["-czf", archivePath, "skills", "VERSION", "PACK"], {
      cwd: stage,
      windowsHide: true,
    });
    const archiveBuf = readFileSync(archivePath);
    const sha256 = createHash("sha256").update(archiveBuf).digest("hex");

    const unsignedManifest = {
      pack: "skills" as const,
      repository: repo,
      version: "v1.0.0",
      schemaVersion: 1 as const,
      minPlatformVersion: "0.16.0",
      maxPlatformVersion: null,
      commit: "1".repeat(40),
      builtAt: "2026-12-26T00:00:00Z",
      asset: { file: "skills-v1.0.0.tar.gz", sha256, size: archiveBuf.byteLength },
    };
    const sig = sign(null, Buffer.from(JSON.stringify(unsignedManifest)), privateKey).toString(
      "base64",
    );
    const signedManifestText = JSON.stringify({ ...unsignedManifest, signature: sig });

    // Confirm wrong key fails signature verification.
    const wrongKey = generateKeyPairSync("ed25519")
      .publicKey.export({ format: "der", type: "spki" })
      .toString("base64");
    assert.throws(() => parseExtensionManifest(signedManifestText, "skills", repo, wrongKey));

    // Confirm tag prefix filtering ignores mcp-v9.9.9 when checking skills.
    const mockReleases = [
      {
        tag_name: "mcp-v9.9.9",
        draft: false,
        prerelease: false,
        assets: [
          {
            name: "mcp-v9.9.9.tar.gz",
            browser_download_url:
              "https://github.com/owner/repo/releases/download/mcp-v9.9.9/mcp-v9.9.9.tar.gz",
          },
          {
            name: "mcp-latest.json",
            browser_download_url:
              "https://github.com/owner/repo/releases/download/mcp-v9.9.9/mcp-latest.json",
          },
        ],
      },
      {
        tag_name: "skills-v1.0.0",
        draft: false,
        prerelease: false,
        html_url: "https://github.com/owner/repo/releases/tag/skills-v1.0.0",
        published_at: "2026-12-26T00:00:00Z",
        assets: [
          {
            name: "skills-v1.0.0.tar.gz",
            browser_download_url: "http://127.0.0.1/skills-v1.0.0.tar.gz",
          },
          {
            name: "skills-latest.json",
            browser_download_url: "http://127.0.0.1/skills-latest.json",
          },
        ],
      },
    ];
    assert.equal(extractLatestReleaseForPack(mockReleases, "skills")?.version, "v1.0.0");
    assert.equal(extractLatestReleaseForPack(mockReleases, "mcp")?.version, "v9.9.9");

    const store = new PlatformStore(":memory:");
    const mcp = new McpExtensions(store, {});
    const manager = new ExtensionManager(store, mcp, {
      dataDir: dir,
      platformVersion: "0.16.6",
      defaultRepo: repo,
      defaultPublicKey: pubBase64,
      allowLoopbackFetch: true,
      fetchImpl: async (url) => {
        const href = String(url);
        if (href.includes("/releases?")) {
          return new Response(JSON.stringify(mockReleases), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        if (href.endsWith("skills-latest.json")) {
          return new Response(signedManifestText, { status: 200 });
        }
        if (href.endsWith("skills-v1.0.0.tar.gz")) {
          return new Response(archiveBuf, { status: 200 });
        }
        return new Response("not found", { status: 404 });
      },
    });
    const prevBase = process.env.EXTENSIONS_TEST_API_BASE;
    process.env.EXTENSIONS_TEST_API_BASE = "http://127.0.0.1";
    try {
      const checked = await manager.check("skills");
      assert.equal(checked.latestVersion, "v1.0.0");
      assert.equal(checked.updateAvailable, true);
      assert.equal(checked.state, "update_available");

      const downloaded = await manager.download("skills");
      assert.equal(downloaded.stagedVersion, "v1.0.0");
      assert.equal(downloaded.state, "ready_to_apply");
      assert.ok(downloaded.stagedSummary?.includes("1"));
      assert.ok(downloaded.actionVersion?.startsWith("schema v1"));

      const applied = manager.apply("skills");
      assert.equal(applied.currentVersion, "v1.0.0");
      assert.equal(applied.currentSource, "pack");
      assert.equal(applied.state, "healthy");
      assert.equal(applied.healthOk, true);
      assert.equal(readSkills(["ext-remote-skill"]).skills[0]?.content, "Remote v1.0.0 body");

      const health = manager.healthCheck("skills");
      assert.equal(health.state, "healthy");
      assert.equal(health.healthOk, true);

      const rolledBack = manager.rollback("skills");
      assert.equal(rolledBack.currentVersion, null);
      assert.equal(rolledBack.currentSource, "bundled");
      assert.equal(rolledBack.state, "rolled_back");
      assert.equal(readSkills(["ext-remote-skill"]).skills.length, 0);
    } finally {
      if (prevBase === undefined) delete process.env.EXTENSIONS_TEST_API_BASE;
      else process.env.EXTENSIONS_TEST_API_BASE = prevBase;
      configureSkillsOverlay({ packDir: null, localDir: null });
      store.close();
    }
  }));

test("default extension config targets PVPGOOD/agent-platform-extensions with silent updates enabled", () => {
  const prevRepo = process.env.EXTENSIONS_REPO;
  const prevAuto = process.env.EXTENSIONS_AUTO_CHECK;
  delete process.env.EXTENSIONS_REPO;
  delete process.env.EXTENSIONS_AUTO_CHECK;
  try {
    const cfg = readConfig();
    assert.equal(cfg.extensionsRepo, "PVPGOOD/agent-platform-extensions");
    assert.equal(cfg.extensionsAutoCheck, true);
  } finally {
    if (prevRepo === undefined) delete process.env.EXTENSIONS_REPO;
    else process.env.EXTENSIONS_REPO = prevRepo;
    if (prevAuto === undefined) delete process.env.EXTENSIONS_AUTO_CHECK;
    else process.env.EXTENSIONS_AUTO_CHECK = prevAuto;
  }
});

test("ExtensionManager autoUpdatePack waits for idle, applies silently, busts ESM cache, and rolls back broken MCP plugins", async () =>
  withTempDir(async (dir) => {
    const repo = "PVPGOOD/agent-platform-extensions";
    const buildMcpArchive = (version: string, pluginSource: string) => {
      const stage = join(dir, `stage-${version}`);
      mkdirSync(join(stage, "mcp", "plugins", "demo"), { recursive: true });
      writeFileSync(
        join(stage, "mcp", "catalog.json"),
        JSON.stringify({ schemaVersion: 1, servers: {} }),
        "utf8",
      );
      writeFileSync(join(stage, "mcp", "plugins", "demo", "index.mjs"), pluginSource, "utf8");
      writeFileSync(join(stage, "VERSION"), `${version}\n`, "utf8");
      writeFileSync(join(stage, "PACK"), "mcp\n", "utf8");
      const archivePath = join(dir, `mcp-${version}.tar.gz`);
      execFileSync("tar", ["-czf", archivePath, "mcp", "VERSION", "PACK"], {
        cwd: stage,
        windowsHide: true,
      });
      const buf = readFileSync(archivePath);
      const sha256 = createHash("sha256").update(buf).digest("hex");
      const manifest = {
        pack: "mcp" as const,
        repository: repo,
        version,
        schemaVersion: 1 as const,
        minPlatformVersion: "0.16.0",
        maxPlatformVersion: null,
        commit: "2".repeat(40),
        builtAt: "2026-12-26T00:00:00Z",
        asset: { file: `mcp-${version}.tar.gz`, sha256, size: buf.byteLength },
      };
      return { buf, manifestText: JSON.stringify(manifest) };
    };

    const goodV1 = buildMcpArchive(
      "v0.1.0",
      `export const manifest = { schemaVersion: 1, id: "demo", name: "demo-v1", description: "v1", category: "research", secretSlots: [], tools: [] }; export async function call() { return { text: "v1" }; }\n`,
    );
    const goodV2 = buildMcpArchive(
      "v0.2.0",
      `export const manifest = { schemaVersion: 1, id: "demo", name: "demo-v2", description: "v2", category: "research", secretSlots: [], tools: [] }; export async function call() { return { text: "v2" }; }\n`,
    );
    const badV3 = buildMcpArchive("v0.3.0", `export const broken = true;\n`);

    let activeVersion = "v0.1.0";
    const archives = new Map([
      ["v0.1.0", goodV1],
      ["v0.2.0", goodV2],
      ["v0.3.0", badV3],
    ]);
    let idle = false;
    const store = new PlatformStore(":memory:");
    const mcp = new McpExtensions(store, {});
    const manager = new ExtensionManager(store, mcp, {
      dataDir: dir,
      platformVersion: "0.16.6",
      defaultRepo: repo,
      defaultAutoCheck: true,
      isIdle: () => idle,
      allowLoopbackFetch: true,
      fetchImpl: async (url) => {
        const href = String(url);
        if (href.includes("/releases?")) {
          return new Response(
            JSON.stringify([
              {
                tag_name: `mcp-${activeVersion}`,
                draft: false,
                prerelease: false,
                published_at: "2026-12-26T00:00:00Z",
                assets: [
                  {
                    name: `mcp-${activeVersion}.tar.gz`,
                    browser_download_url: `http://127.0.0.1/mcp-${activeVersion}.tar.gz`,
                  },
                  {
                    name: "mcp-latest.json",
                    browser_download_url: `http://127.0.0.1/mcp-latest.json`,
                  },
                ],
              },
            ]),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        const current = archives.get(activeVersion)!;
        if (href.endsWith("mcp-latest.json")) {
          return new Response(current.manifestText, { status: 200 });
        }
        if (href.endsWith(`mcp-${activeVersion}.tar.gz`)) {
          return new Response(current.buf, { status: 200 });
        }
        return new Response("not found", { status: 404 });
      },
    });
    const prevBase = process.env.EXTENSIONS_TEST_API_BASE;
    process.env.EXTENSIONS_TEST_API_BASE = "http://127.0.0.1";
    try {
      // While busy, v0.1.0 is downloaded & staged but not applied yet.
      const r1 = await manager.autoUpdatePack("mcp");
      assert.equal(r1.waitingForIdle, true);
      assert.equal(r1.updated, false);
      assert.equal(manager.overview().packs.mcp.stagedVersion, "v0.1.0");

      // Once idle, v0.1.0 applies cleanly.
      idle = true;
      const r2 = await manager.autoUpdatePack("mcp");
      assert.equal(r2.updated, true);
      assert.equal(r2.version, "v0.1.0");
      assert.equal(manager.loadedPlugins()[0]?.manifest.name, "demo-v1");

      // v0.2.0 replaces v0.1.0 at the same path and ESM cache busting loads demo-v2.
      activeVersion = "v0.2.0";
      const r3 = await manager.autoUpdatePack("mcp");
      assert.equal(r3.updated, true);
      assert.equal(manager.loadedPlugins()[0]?.manifest.name, "demo-v2");

      // Broken v0.3.0 fails plugin health check and auto-rolls back to v0.2.0.
      activeVersion = "v0.3.0";
      const r4 = await manager.autoUpdatePack("mcp");
      assert.equal(r4.rolledBack, true);
      assert.equal(manager.overview().packs.mcp.currentVersion, "v0.2.0");
      assert.equal(manager.loadedPlugins()[0]?.manifest.name, "demo-v2");

      // Blocked broken version is not silently retried.
      const r5 = await manager.autoUpdatePack("mcp");
      assert.equal(r5.updated, false);
      assert.equal(r5.rolledBack, false);
    } finally {
      if (prevBase === undefined) delete process.env.EXTENSIONS_TEST_API_BASE;
      else process.env.EXTENSIONS_TEST_API_BASE = prevBase;
      store.close();
    }
  }));

test("ExtensionManager bootstrapInitialPacks installs skills and mcp on first boot and fails open on network errors", async () =>
  withTempDir(async (dir) => {
    const repo = "PVPGOOD/agent-platform-extensions";
    const buildPack = (pack: "skills" | "mcp", version: string) => {
      const stage = join(dir, `boot-${pack}-${version}`);
      if (pack === "skills") {
        makeSkill(join(stage, "skills"), "chat", "boot-skill", "Boot body");
      } else {
        mkdirSync(join(stage, "mcp", "plugins", "boot-demo"), { recursive: true });
        writeFileSync(
          join(stage, "mcp", "catalog.json"),
          JSON.stringify({ schemaVersion: 1, servers: {} }),
          "utf8",
        );
        writeFileSync(
          join(stage, "mcp", "plugins", "boot-demo", "index.mjs"),
          `export const manifest = { schemaVersion: 1, id: "boot-demo", name: "Boot Demo", description: "demo", category: "research", defaultEnabled: true, secretSlots: [], tools: [] }; export async function call() { return { text: "ok" }; }\n`,
          "utf8",
        );
      }
      writeFileSync(join(stage, "VERSION"), `${version}\n`, "utf8");
      writeFileSync(join(stage, "PACK"), `${pack}\n`, "utf8");
      const archivePath = join(dir, `${pack}-${version}.tar.gz`);
      execFileSync("tar", ["-czf", archivePath, pack, "VERSION", "PACK"], {
        cwd: stage,
        windowsHide: true,
      });
      const buf = readFileSync(archivePath);
      const sha256 = createHash("sha256").update(buf).digest("hex");
      const manifest = {
        pack,
        repository: repo,
        version,
        schemaVersion: 1 as const,
        minPlatformVersion: "0.16.6",
        maxPlatformVersion: null,
        commit: "3".repeat(40),
        builtAt: "2026-12-27T00:00:00Z",
        asset: { file: `${pack}-${version}.tar.gz`, sha256, size: buf.byteLength },
      };
      return { buf, manifestText: JSON.stringify(manifest) };
    };

    const skillsPack = buildPack("skills", "v0.1.0");
    const mcpPack = buildPack("mcp", "v0.1.0");
    let fetchCalls = 0;
    let offline = true;

    const store = new PlatformStore(":memory:");
    const mcp = new McpExtensions(store, {});
    const builtins = new BuiltinMcpRegistry();
    const vault = new CredentialVault(join(dir, "master.key"));
    const manager = new ExtensionManager(store, mcp, {
      dataDir: dir,
      platformVersion: "0.18.1",
      defaultRepo: repo,
      defaultAutoCheck: true,
      builtinRegistry: builtins,
      vault,
      isIdle: () => true,
      allowLoopbackFetch: true,
      fetchImpl: async (url) => {
        fetchCalls++;
        if (offline) throw new Error("network down");
        const href = String(url);
        if (href.includes("/releases?")) {
          return new Response(
            JSON.stringify([
              {
                tag_name: "skills-v0.1.0",
                draft: false,
                prerelease: false,
                published_at: "2026-12-27T00:00:00Z",
                assets: [
                  {
                    name: "skills-v0.1.0.tar.gz",
                    browser_download_url: "http://127.0.0.1/skills-v0.1.0.tar.gz",
                  },
                  {
                    name: "skills-latest.json",
                    browser_download_url: "http://127.0.0.1/skills-latest.json",
                  },
                ],
              },
              {
                tag_name: "mcp-v0.1.0",
                draft: false,
                prerelease: false,
                published_at: "2026-12-27T00:00:00Z",
                assets: [
                  {
                    name: "mcp-v0.1.0.tar.gz",
                    browser_download_url: "http://127.0.0.1/mcp-v0.1.0.tar.gz",
                  },
                  {
                    name: "mcp-latest.json",
                    browser_download_url: "http://127.0.0.1/mcp-latest.json",
                  },
                ],
              },
            ]),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        if (href.endsWith("skills-latest.json")) return new Response(skillsPack.manifestText);
        if (href.endsWith("skills-v0.1.0.tar.gz")) return new Response(skillsPack.buf);
        if (href.endsWith("mcp-latest.json")) return new Response(mcpPack.manifestText);
        if (href.endsWith("mcp-v0.1.0.tar.gz")) return new Response(mcpPack.buf);
        return new Response("not found", { status: 404 });
      },
    });
    const prevBase = process.env.EXTENSIONS_TEST_API_BASE;
    process.env.EXTENSIONS_TEST_API_BASE = "http://127.0.0.1";
    try {
      // Offline first boot fails open without throwing and flags hasUninstalled for short retry.
      await manager.bootstrapInitialPacks(5_000);
      const offlineCycle = await manager.runAutoUpdateCycle();
      assert.equal(offlineCycle.hasUninstalled, true);

      // Once network recovers, bootstrap installs both skills and mcp and mounts plugins.
      offline = false;
      await manager.bootstrapInitialPacks(5_000);
      const overview = manager.overview();
      assert.equal(overview.packs.skills.currentVersion, "v0.1.0");
      assert.equal(overview.packs.mcp.currentVersion, "v0.1.0");
      assert.equal(overview.packs.mcp.state, "healthy");
      assert.equal(builtins.has("boot-demo"), true);
      assert.equal(builtins.get("boot-demo").builtinView().enabled, true);

      // Subsequent bootstrap call is a no-op once both packs are installed.
      const callsAfterInstall = fetchCalls;
      await manager.bootstrapInitialPacks(5_000);
      assert.equal(fetchCalls, callsAfterInstall);
    } finally {
      if (prevBase === undefined) delete process.env.EXTENSIONS_TEST_API_BASE;
      else process.env.EXTENSIONS_TEST_API_BASE = prevBase;
      configureSkillsOverlay({ packDir: null, localDir: null });
      store.close();
    }
  }));

test("AgentMcp autoServers framework auto-assigns current and future tools while respecting per-tool exclusions", () =>
  withTempDir(() => {
    const store = new PlatformStore(":memory:");
    const mcp = new McpExtensions(store, {});
    let toolNames = ["ops_status", "ops_list"];
    const makeEntry = (name: string) => {
      const contract = {
        name,
        description: name,
        requiredRole: "admin" as const,
        risk: "read" as const,
        sideEffects: false,
        idempotent: true,
        scope: "conversation" as const,
        timeoutMs: 10_000,
        category: "external" as const,
        serverId: "ops",
        remoteName: name.slice(4),
      };
      return {
        assigned: true as const,
        contract,
        inputSchema: { type: "object", properties: {} },
        bind: () => ({
          contract,
          inputSchema: { type: "object", properties: {} },
          parseInput: (x: unknown) => x,
          handler: async () => "ok",
        }),
      };
    };
    const plugin: BuiltinMcpPlugin = {
      id: "ops",
      defaultAssignAgents: ["chat.main"],
      builtinView: () => ({
        id: "ops",
        title: "Ops",
        navLabel: "Ops",
        icon: "wrench",
        description: "ops",
        revision: 1,
        enabled: true,
        supportsCheck: false,
        status: "ok",
        statusSummary: null,
        checkedAt: null,
        fields: [],
        toolsets: [],
        tools: toolNames.map((name) => ({ name, description: name })),
      }),
      patchBuiltin: () => plugin.builtinView(),
      tools: () => toolNames.map(makeEntry),
    };
    const builtins = new BuiltinMcpRegistry().register(plugin);
    const agentMcp = new AgentMcp(store, mcp, builtins);

    try {
      // Simulate a legacy custom snapshot containing only 1 older tool.
      store.settings.set("agent-mcp:chat.main", {
        revision: 1,
        custom: true,
        toolIds: ["ops_status"],
      });

      // Both current tools are auto-assigned immediately.
      assert.deepEqual(agentMcp.view("chat.main").autoServers, ["ops"]);
      assert.deepEqual(agentMcp.view("chat.main").toolIds.sort(), ["ops_list", "ops_status"]);

      // A newly added tool on the plugin is automatically picked up without saving.
      toolNames = ["ops_status", "ops_list", "ops_new_audit"];
      assert.deepEqual(agentMcp.view("chat.main").toolIds.sort(), [
        "ops_list",
        "ops_new_audit",
        "ops_status",
      ]);
      assert.equal(agentMcp.tools("chat.main").length, 3);

      // Explicitly unchecking ops_list excludes only ops_list; future tools still auto-assign.
      const before = agentMcp.view("chat.main");
      agentMcp.save("chat.main", {
        revision: before.revision,
        toolIds: ["ops_status", "ops_new_audit"],
        autoServers: ["ops"],
      });
      toolNames = ["ops_status", "ops_list", "ops_new_audit", "ops_future_v2"];
      assert.deepEqual(agentMcp.view("chat.main").toolIds.sort(), [
        "ops_future_v2",
        "ops_new_audit",
        "ops_status",
      ]);

      // Explicitly clearing autoServers disables auto-assignment for this agent.
      const v2 = agentMcp.view("chat.main");
      agentMcp.save("chat.main", {
        revision: v2.revision,
        toolIds: ["ops_status"],
        autoServers: [],
      });
      assert.deepEqual(agentMcp.view("chat.main").toolIds, ["ops_status"]);
    } finally {
      store.close();
    }
  }));

test("memory.listSubjects surfaces orphaned imported memory subjects", () => {
  const store = new PlatformStore(":memory:");
  try {
    store.data.importDomainData(
      ["memory"],
      {
        memory: {
          memory_items: [
            {
              id: "item-1",
              conversation_key: '["c","qq","g"]',
              subject: "user:orphan-uuid-123456",
              kind: "profile",
              slot: "偏好",
              horizon: "long",
              activation: "global",
              scope_mode: "global",
              tags: "[]",
              meta_version: 0,
            },
          ],
          memory_versions: [
            {
              item_id: "item-1",
              revision: 1,
              content: "喜欢喝乌龙茶",
              status: "active",
              source: "consolidate",
              evidence_id: null,
              valid_from: "2026-12-20T00:00:00Z",
              valid_to: null,
            },
          ],
        },
      },
      { createBackup: false },
    );
    const subjects = store.memory.listSubjects();
    const orphan = subjects.find((s) => s.id === "user:orphan-uuid-123456");
    assert.ok(orphan, "orphan subject should be visible on #memory");
    assert.equal(orphan.activeCount, 1);
    assert.equal(orphan.platform, "imported");
    assert.equal(store.memory.listBySubject(orphan.id).length, 1);
  } finally {
    store.close();
  }
});

test("ExtensionPluginMcpAdapter validates static inputs in parseInput and converts isError payloads to ExtensionToolExecutionError", () =>
  withTempDir(async (dir) => {
    const pluginFile = join(dir, "demo-plugin.mjs");
    writeFileSync(
      pluginFile,
      `export const manifest = {
        schemaVersion: 1,
        id: "demo-ext",
        name: "Demo Ext",
        category: "external",
        defaultEnabled: true,
        secretSlots: [],
        tools: [
          {
            name: "demo_ping",
            description: "Ping target",
            requiredRole: "member",
            risk: "read",
            inputSchema: {
              type: "object",
              required: ["target"],
              properties: {
                target: { type: "string", minLength: 1, maxLength: 10 },
              },
            },
          },
        ],
      };
      export async function call(_toolName, args) {
        if (args.target === "bad") return { data: { isError: true, error: "agent not found" } };
        return { text: "pong:" + args.target };
      }`,
      "utf8",
    );
    const store = new PlatformStore(":memory:");
    try {
      const vault = new CredentialVault(join(dir, "master.key"));
      const adapter = await ExtensionPluginMcpAdapter.create({
        entryFilePath: pluginFile,
        catalogDir: dir,
        store,
        vault,
      });
      const audits: ToolAudit[] = [];
      const registry = new ToolRegistry((entry) => audits.push(entry), undefined, false);
      for (const entry of adapter.tools()) {
        registry.register(entry.bind({ read: () => ({}) }));
      }
      const ctx = {
        actorId: "u1",
        role: "owner" as const,
        conversationId: "c1",
        runId: "r1",
        allowedTools: ["demo_ping"],
        signal: new AbortController().signal,
      };

      assert.equal(await registry.call("demo_ping", { target: "ok" }, ctx), "pong:ok");
      assert.equal(audits.at(-1)?.ok, true);

      await assert.rejects(
        registry.call("demo_ping", { target: "01234567890" }, ctx),
        (err: unknown) =>
          err instanceof Error &&
          err.cause instanceof ExtensionToolValidationError &&
          /target:string\[<=10\]/.test(err.message),
      );
      assert.equal(audits.at(-1)?.ok, false);

      await assert.rejects(
        registry.call("demo_ping", { target: "bad" }, ctx),
        (err: unknown) =>
          err instanceof ExtensionToolExecutionError && err.message === "agent not found",
      );
      assert.equal(audits.at(-1)?.ok, false);
      assert.match(audits.at(-1)?.reason ?? "", /agent not found/);
    } finally {
      store.close();
    }
  }));

test("sibling agent-platform-extensions repo passes hard skill budget & layer validation gates", () => {
  const validatorPath = join(
    process.cwd(),
    "..",
    "agent-platform-extensions",
    "scripts",
    "validate.mjs",
  );
  if (!existsSync(validatorPath)) return;
  const output = execFileSync(process.execPath, [validatorPath, "all"], {
    encoding: "utf8",
    windowsHide: true,
  });
  assert.match(output, /0 errors/);
  assert.match(output, /Validation passed\./);
});
