import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
import { McpExtensions } from "../backends/server/src/mcp.js";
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
