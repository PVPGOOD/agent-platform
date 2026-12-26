import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import type {
  ExtensionPack,
  ExtensionPackState,
  ExtensionPackStatus,
  ExtensionSettingsPatch,
  ExtensionSettingsView,
  ExtensionsOverview,
  SkillsCatalog,
} from "@agent-platform/api-contracts";
import {
  ONDEMAND_SKILLS,
  SYSTEM_SKILLS,
  configureSkillsOverlay,
  getSkillsOverlayInfo,
  skillContentVersion,
  validateSkillsDirectory,
} from "@agent-platform/domains";
import type { PlatformStore } from "@agent-platform/store";
import { loadExtensionPlugin, type LoadedExtensionPlugin } from "@agent-platform/tools/host";
import type { BuiltinMcpRegistry } from "../builtin-mcp.js";
import type { CredentialVault } from "../credentials.js";
import { HttpError } from "../errors.js";
import type { KnowledgeSourceEntry } from "../knowledge-refresh.js";
import type { McpExtensions } from "../mcp.js";
import {
  loadOfficialMcpCatalogFile,
  officialMcpServers,
  type OfficialMcpServer,
} from "../official-mcp.js";
import { ExtensionPluginMcpAdapter } from "./plugin-adapter.js";
import { nextLifecycleState } from "./lifecycle.js";
import {
  MAX_PACK_ARCHIVE_BYTES,
  NEUTRAL_USER_AGENT,
  compareSemver,
  extractArchiveSafe,
  extractLatestReleaseForPack,
  isPlatformCompatible,
  parseExtensionManifest,
  repositoryPattern,
  sha256File,
} from "./manifest.js";

const SETTINGS_KEY = "extensions:config";
const ALLOWED_GITHUB_ORIGINS = new Set([
  "https://api.github.com",
  "https://github.com",
  "https://release-assets.githubusercontent.com",
  "https://objects.githubusercontent.com",
]);

interface StoredSettings {
  revision: number;
  repository: string;
  publicKey?: string | null;
  autoCheck: boolean;
}

interface StoredPackState {
  currentVersion: string | null;
  previousVersion: string | null;
  stagedVersion: string | null;
  stagedSummary: string | null;
  latestVersion: string | null;
  latestArchiveSize: number | null;
  latestBuiltAt: string | null;
  latestNotesUrl: string | null;
  latestArchiveUrl: string | null;
  latestManifestUrl: string | null;
  actionVersion: string | null;
  minPlatformVersion: string | null;
  compatible: boolean;
  downloadReceivedBytes: number;
  downloadTotalBytes: number | null;
  checkedAt: string | null;
  appliedAt: string | null;
  healthOk: boolean | null;
  healthMessage: string | null;
  healthCheckedAt: string | null;
  failedStage: string | null;
  error: string | null;
  state: ExtensionPackState;
}

export interface ExtensionManagerOptions {
  dataDir: string;
  platformVersion?: string;
  defaultRepo?: string;
  defaultPublicKey?: string;
  defaultAutoCheck?: boolean;
  localSkillsDir?: string;
  localMcpCatalog?: string;
  officialDocsMcp?: boolean;
  builtinRegistry?: BuiltinMcpRegistry;
  vault?: CredentialVault;
  fetchImpl?: typeof fetch;
  isIdle?: () => boolean;
  onPackUpdated?: (event: {
    pack: ExtensionPack;
    version: string;
    previousVersion: string | null;
  }) => void;
  /** Allow custom loopback HTTP origin during tests only. */
  allowLoopbackFetch?: boolean;
}

function emptyPackState(): StoredPackState {
  return {
    currentVersion: null,
    previousVersion: null,
    stagedVersion: null,
    stagedSummary: null,
    latestVersion: null,
    latestArchiveSize: null,
    latestBuiltAt: null,
    latestNotesUrl: null,
    latestArchiveUrl: null,
    latestManifestUrl: null,
    actionVersion: null,
    minPlatformVersion: null,
    compatible: true,
    downloadReceivedBytes: 0,
    downloadTotalBytes: null,
    checkedAt: null,
    appliedAt: null,
    healthOk: null,
    healthMessage: null,
    healthCheckedAt: null,
    failedStage: null,
    error: null,
    state: "idle",
  };
}

function replaceDir(src: string, dest: string): void {
  rmSync(dest, { recursive: true, force: true });
  try {
    renameSync(src, dest);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code !== "EPERM" && code !== "EXDEV" && code !== "EACCES") throw err;
    // Windows AV/indexer can briefly hold directory handles during rename; fall back to copy+remove.
    cpSync(src, dest, { recursive: true });
    rmSync(src, { recursive: true, force: true });
  }
}

export class ExtensionManager {
  private readonly rootDir: string;
  private readonly fetchFn: typeof fetch;
  private readonly baseOfficialPresets: Readonly<Record<string, OfficialMcpServer>>;
  private readonly busy = new Set<ExtensionPack>();
  private readonly plugins = new Map<string, LoadedExtensionPlugin>();
  private readonly mountedPluginIds = new Set<string>();
  private readonly adapters = new Map<string, ExtensionPluginMcpAdapter>();
  private pluginErrors: string[] = [];
  private readonly blockedAutoVersions = new Set<string>();
  private readonly autoAbort = new AbortController();
  private autoTimer: ReturnType<typeof setTimeout> | undefined;
  private autoRunning = false;
  private autoStopped = false;

  constructor(
    private readonly store: PlatformStore,
    private readonly mcp: McpExtensions,
    private readonly options: ExtensionManagerOptions,
  ) {
    this.rootDir = resolve(options.dataDir, "extensions");
    this.fetchFn = options.fetchImpl ?? fetch;
    this.baseOfficialPresets = options.officialDocsMcp ? officialMcpServers : {};
  }

  private packDir(pack: ExtensionPack, slot: "current" | "previous" | "staged"): string {
    return join(this.rootDir, pack, slot);
  }

  private stateKey(pack: ExtensionPack): string {
    return `extensions:state:${pack}`;
  }

  private readSettings(): StoredSettings {
    const stored = this.store.settings.get<StoredSettings>(SETTINGS_KEY);
    if (stored) return stored;
    return {
      revision: 1,
      repository: this.options.defaultRepo?.trim() ?? "",
      publicKey: this.options.defaultPublicKey?.trim() || null,
      autoCheck: this.options.defaultAutoCheck ?? false,
    };
  }

  private settingsView(): ExtensionSettingsView {
    const s = this.readSettings();
    const pub = s.publicKey?.trim() || this.options.defaultPublicKey?.trim() || "";
    return {
      revision: s.revision,
      repository: s.repository,
      hasPublicKey: Boolean(pub),
      ...(pub ? { publicKey: pub } : {}),
      autoCheck: s.autoCheck,
    };
  }

  private activePublicKey(): string | undefined {
    const s = this.readSettings();
    return s.publicKey?.trim() || this.options.defaultPublicKey?.trim() || undefined;
  }

  private readPackState(pack: ExtensionPack): StoredPackState {
    return {
      ...emptyPackState(),
      ...(this.store.settings.get<Partial<StoredPackState>>(this.stateKey(pack)) ?? {}),
    };
  }

  private savePackState(pack: ExtensionPack, next: StoredPackState): void {
    this.store.settings.set(this.stateKey(pack), next);
  }

  private transition(
    pack: ExtensionPack,
    to: ExtensionPackState,
    patch: Partial<StoredPackState> = {},
  ): StoredPackState {
    const current = this.readPackState(pack);
    const next = nextLifecycleState(current, to, patch);
    this.savePackState(pack, next);
    return next;
  }

  /** Apply any already-installed local/pack overlays on server boot, failing open to baseline. */
  loadInstalledOverlays(): void {
    const skillsPackDir = join(this.packDir("skills", "current"), "skills");
    const hasSkillsPack = existsSync(skillsPackDir);
    const config: { packDir: string | null; localDir?: string | null } = {
      packDir: hasSkillsPack ? skillsPackDir : null,
    };
    if (this.options.localSkillsDir !== undefined) {
      config.localDir = this.options.localSkillsDir.trim() || null;
    }
    try {
      configureSkillsOverlay(config);
    } catch {
      configureSkillsOverlay({ packDir: null });
    }
    this.reloadMcpPresets();
  }

  private reloadMcpPresets(): void {
    const merged: Record<string, OfficialMcpServer> = { ...this.baseOfficialPresets };
    const packCatalogPath = join(this.packDir("mcp", "current"), "mcp", "catalog.json");
    if (existsSync(packCatalogPath)) {
      try {
        Object.assign(merged, loadOfficialMcpCatalogFile(packCatalogPath));
      } catch {
        // Keep base presets if a persisted pack file is damaged.
      }
    }
    if (this.options.localMcpCatalog?.trim() && existsSync(this.options.localMcpCatalog.trim())) {
      try {
        Object.assign(merged, loadOfficialMcpCatalogFile(this.options.localMcpCatalog.trim()));
      } catch {
        // Keep pack/base presets if local override is invalid.
      }
    }
    this.mcp.reloadOfficialPresets(merged);
  }

  loadedPlugins(): readonly LoadedExtensionPlugin[] {
    return [...this.plugins.values()];
  }

  pluginAdapter(id: string): ExtensionPluginMcpAdapter | undefined {
    return this.adapters.get(id);
  }

  knowledgeSources(): readonly KnowledgeSourceEntry[] {
    const candidates = [
      this.options.localMcpCatalog?.trim()
        ? join(dirname(this.options.localMcpCatalog.trim()), "knowledge-sources.json")
        : null,
      join(this.packDir("mcp", "current"), "mcp", "knowledge-sources.json"),
    ].filter((p): p is string => Boolean(p && existsSync(p)));
    for (const file of candidates) {
      try {
        const raw = JSON.parse(readFileSync(file, "utf8")) as {
          sources?: Array<{
            id?: unknown;
            name?: unknown;
            url?: unknown;
            tags?: unknown;
            catalog?: unknown;
          }>;
        };
        if (!Array.isArray(raw?.sources)) continue;
        return raw.sources.flatMap((s) => {
          if (
            typeof s.id !== "string" ||
            typeof s.name !== "string" ||
            typeof s.url !== "string" ||
            !/^https:\/\//i.test(s.url)
          ) {
            return [];
          }
          return [
            {
              id: s.id,
              name: s.name,
              url: s.url,
              tags: Array.isArray(s.tags)
                ? s.tags.filter((t): t is string => typeof t === "string")
                : [],
              catalog: typeof s.catalog === "string" ? s.catalog : s.url,
            },
          ];
        });
      } catch {
        // Skip invalid knowledge sources file cleanly.
      }
    }
    return [];
  }

  async reloadMcpPlugins(resolveSecret?: (slot: string) => string | null): Promise<number> {
    const candidateDirs = [
      join(this.packDir("mcp", "current"), "mcp"),
      this.options.localMcpCatalog?.trim() ? dirname(this.options.localMcpCatalog.trim()) : null,
    ].filter((d): d is string => Boolean(d && existsSync(join(d, "plugins"))));

    const nextPlugins = new Map<string, LoadedExtensionPlugin>();
    const nextAdapters = new Map<string, ExtensionPluginMcpAdapter>();
    const nextErrors: string[] = [];
    const registry = this.options.builtinRegistry;
    const vault = this.options.vault;

    for (const mcpDir of candidateDirs) {
      const pluginsDir = join(mcpDir, "plugins");
      for (const entry of readdirSync(pluginsDir, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const entryFile = join(pluginsDir, entry.name, "index.mjs");
        if (!existsSync(entryFile)) continue;
        try {
          if (registry && vault) {
            const adapter = await ExtensionPluginMcpAdapter.create({
              entryFilePath: entryFile,
              catalogDir: mcpDir,
              store: this.store,
              vault,
              cacheBust: true,
            });
            nextAdapters.set(adapter.id, adapter);
            nextPlugins.set(adapter.id, adapter.getPlugin());
          } else {
            const loaded = await loadExtensionPlugin(entryFile, {
              catalogDir: mcpDir,
              cacheBust: true,
              ...(resolveSecret ? { resolveSecret } : {}),
            });
            nextPlugins.set(loaded.manifest.id, loaded);
          }
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          nextErrors.push(`${entry.name}: ${message}`);
          console.warn(`[extensions] Failed to load MCP plugin "${entry.name}": ${message}`);
        }
      }
    }

    if (registry) {
      for (const oldId of this.mountedPluginIds) {
        if (!nextAdapters.has(oldId)) registry.unregister(oldId);
      }
      this.mountedPluginIds.clear();
      for (const [id, adapter] of nextAdapters) {
        // Host-owned plugins (e.g. sandbox) always take precedence if ID collides.
        if (registry.has(id) && !this.adapters.has(id)) continue;
        registry.upsert(adapter);
        this.mountedPluginIds.add(id);
      }
    }

    this.adapters.clear();
    for (const [id, adapter] of nextAdapters) this.adapters.set(id, adapter);
    this.plugins.clear();
    for (const [id, plugin] of nextPlugins) this.plugins.set(id, plugin);
    this.pluginErrors = nextErrors;
    return this.plugins.size;
  }

  private packStatus(pack: ExtensionPack): ExtensionPackStatus {
    const settings = this.readSettings();
    const st = this.readPackState(pack);
    const hasPub = Boolean(this.activePublicKey());
    const hasUpdate = Boolean(
      st.latestVersion &&
      (!st.currentVersion || compareSemver(st.latestVersion, st.currentVersion) > 0),
    );
    const shared = {
      pack,
      repository: settings.repository,
      currentVersion: st.currentVersion,
      previousVersion: st.previousVersion,
      stagedVersion: st.stagedVersion,
      stagedSummary: st.stagedSummary,
      latestVersion: st.latestVersion,
      latestArchiveSize: st.latestArchiveSize,
      latestBuiltAt: st.latestBuiltAt,
      latestNotesUrl: st.latestNotesUrl,
      actionVersion: st.actionVersion,
      minPlatformVersion: st.minPlatformVersion,
      compatible: st.compatible,
      updateAvailable: hasUpdate,
      state: st.state,
      downloadReceivedBytes: st.downloadReceivedBytes,
      downloadTotalBytes: st.downloadTotalBytes,
      checkedAt: st.checkedAt,
      appliedAt: st.appliedAt,
      healthOk: st.healthOk,
      healthMessage: st.healthMessage,
      healthCheckedAt: st.healthCheckedAt,
      failedStage: st.failedStage,
      error: st.error,
      hasSignatureKey: hasPub,
    };

    if (pack === "skills") {
      const info = getSkillsOverlayInfo();
      const source = info.localCount > 0 ? "local" : info.packCount > 0 ? "pack" : "bundled";
      const summary =
        source === "local"
          ? `本地调试覆盖 ${info.localCount} 项（共 ${info.totalOndemand} 项按需技能）`
          : source === "pack"
            ? `扩展包已生效 ${info.packCount} 项（兜底内置 ${info.bundledCount} 项）`
            : info.bundledCount > 0
              ? `使用主仓内置（${info.bundledCount} 项按需技能）`
              : "尚未加载按需技能包";
      return { ...shared, currentSource: source, itemCount: info.totalOndemand, summary };
    }

    const packCatalogPath = join(this.packDir("mcp", "current"), "mcp", "catalog.json");
    const hasLocal = Boolean(
      this.options.localMcpCatalog?.trim() && existsSync(this.options.localMcpCatalog.trim()),
    );
    const hasPack = existsSync(packCatalogPath);
    const source = hasLocal ? "local" : hasPack ? "pack" : "bundled";
    const mcpServers = this.mcp.catalog().servers;
    const mcpTools = mcpServers.reduce((acc, s) => acc + s.tools.length, 0);
    const pluginCount = this.plugins.size;
    const pluginTools = [...this.plugins.values()].reduce(
      (acc, p) => acc + p.manifest.tools.length,
      0,
    );
    return {
      ...shared,
      currentSource: source,
      itemCount: mcpTools + pluginTools,
      summary: `${mcpServers.length} 个预设服务（${mcpTools} 工具）${pluginCount > 0 ? ` · ${pluginCount} 个零依赖插件（${pluginTools} 工具）` : ""}`,
    };
  }

  overview(): ExtensionsOverview {
    return {
      settings: this.settingsView(),
      packs: {
        skills: this.packStatus("skills"),
        mcp: this.packStatus("mcp"),
      },
    };
  }

  skillsCatalog(): SkillsCatalog {
    const info = getSkillsOverlayInfo();
    const all = [...ONDEMAND_SKILLS, ...SYSTEM_SKILLS];
    return {
      generation: info.generation,
      bundledCount: info.bundledCount,
      packCount: info.packCount,
      localCount: info.localCount,
      skills: all.map((skill) => {
        const version = skill.kind === "ondemand" ? skillContentVersion(skill.name) : undefined;
        return {
          name: skill.name,
          kind: skill.kind,
          ...(skill.category ? { category: skill.category } : {}),
          ...(skill.folder ? { folder: skill.folder } : {}),
          title: skill.title,
          whenToUse: skill.whenToUse,
          agents: skill.agents ? [...skill.agents] : [],
          references: skill.references ? [...skill.references] : [],
          source: skill.source ?? "bundled",
          ...(version ? { version } : {}),
        };
      }),
    };
  }

  patchSettings(input: ExtensionSettingsPatch): ExtensionsOverview {
    const current = this.readSettings();
    if (input.revision !== current.revision) {
      throw new HttpError(409, "REVISION_CONFLICT", "扩展更新配置已变化，请刷新后重试");
    }
    const repository = input.repository.trim();
    if (repository && !repositoryPattern.test(repository)) {
      throw new HttpError(400, "INVALID_REPOSITORY", "仓库格式必须为 owner/repo");
    }
    const next: StoredSettings = {
      revision: current.revision + 1,
      repository,
      publicKey: input.publicKey === undefined ? (current.publicKey ?? null) : input.publicKey,
      autoCheck: input.autoCheck ?? current.autoCheck,
    };
    this.store.settings.set(SETTINGS_KEY, next);
    this.store.settings.audit("extensions.settings.updated", {
      repository: next.repository,
      autoCheck: next.autoCheck,
      hasPublicKey: Boolean(next.publicKey),
    });
    return this.overview();
  }

  private assertAllowedUrl(rawUrl: string): URL {
    const url = new URL(rawUrl);
    if (url.username || url.password) throw new Error("Credentials in URL not allowed");
    if (
      this.options.allowLoopbackFetch &&
      ["127.0.0.1", "localhost", "::1"].includes(url.hostname)
    ) {
      return url;
    }
    if (!ALLOWED_GITHUB_ORIGINS.has(url.origin)) {
      throw new Error(`Disallowed extension download origin: ${url.origin}`);
    }
    return url;
  }

  private async safeFetch(rawUrl: string, accept: string, timeoutMs = 20_000): Promise<Response> {
    let url = this.assertAllowedUrl(rawUrl);
    for (let hop = 0; hop < 5; hop++) {
      const response = await this.fetchFn(url.href, {
        redirect: "manual",
        signal: AbortSignal.timeout(timeoutMs),
        headers: {
          "User-Agent": NEUTRAL_USER_AGENT,
          Accept: accept,
        },
      });
      if (response.ok) return response;
      const loc = response.headers.get("location");
      if (loc && [301, 302, 303, 307, 308].includes(response.status)) {
        await response.body?.cancel();
        url = this.assertAllowedUrl(new URL(loc, url).href);
        continue;
      }
      await response.body?.cancel();
      throw new Error(`HTTP ${response.status}`);
    }
    throw new Error("Too many redirects");
  }

  async check(pack: ExtensionPack): Promise<ExtensionPackStatus> {
    const settings = this.readSettings();
    if (!settings.repository) {
      throw new HttpError(400, "EXTENSIONS_REPO_UNSET", "请先配置扩展仓库（owner/repo）");
    }
    if (this.busy.has(pack)) {
      throw new HttpError(409, "EXTENSIONS_BUSY", `${pack} 正在执行更新操作，请稍后再试`);
    }
    this.busy.add(pack);
    const prev = this.readPackState(pack);
    this.transition(pack, "checking", { error: null, failedStage: null });
    try {
      const apiBase = this.options.allowLoopbackFetch
        ? process.env.EXTENSIONS_TEST_API_BASE ||
          `https://api.github.com/repos/${settings.repository}`
        : `https://api.github.com/repos/${settings.repository}`;
      const res = await this.safeFetch(
        `${apiBase}/releases?per_page=30`,
        "application/vnd.github+json",
      );
      const releases: unknown = await res.json();
      const latest = extractLatestReleaseForPack(releases, pack);
      const checkedAt = new Date().toISOString();
      if (!latest) {
        this.transition(pack, prev.stagedVersion ? "ready_to_apply" : "idle", {
          latestVersion: null,
          latestArchiveSize: null,
          latestBuiltAt: null,
          latestNotesUrl: null,
          latestArchiveUrl: null,
          latestManifestUrl: null,
          checkedAt,
          error: null,
          failedStage: null,
        });
      } else {
        const hasNew =
          !prev.currentVersion || compareSemver(latest.version, prev.currentVersion) > 0;
        const nextState: ExtensionPackState = prev.stagedVersion
          ? "ready_to_apply"
          : hasNew
            ? "update_available"
            : "idle";
        this.transition(pack, nextState, {
          latestVersion: latest.version,
          latestArchiveSize: latest.archiveSize,
          latestBuiltAt: latest.publishedAt,
          latestNotesUrl: latest.htmlUrl,
          latestArchiveUrl: latest.archiveUrl,
          latestManifestUrl: latest.manifestUrl,
          checkedAt,
          error: null,
          failedStage: null,
        });
      }
      return this.packStatus(pack);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.transition(pack, "failed", {
        checkedAt: new Date().toISOString(),
        failedStage: "checking",
        error: `检查更新失败：${message}`,
      });
      throw new HttpError(502, "EXTENSIONS_CHECK_FAILED", `检查 ${pack} 更新失败：${message}`);
    } finally {
      this.busy.delete(pack);
    }
  }

  async download(pack: ExtensionPack): Promise<ExtensionPackStatus> {
    const settings = this.readSettings();
    const prev = this.readPackState(pack);
    if (!settings.repository || !prev.latestManifestUrl || !prev.latestArchiveUrl) {
      throw new HttpError(400, "EXTENSIONS_NO_RELEASE", "请先检查更新并确认存在可用版本");
    }
    if (this.busy.has(pack)) {
      throw new HttpError(409, "EXTENSIONS_BUSY", `${pack} 正在执行更新操作，请稍后再试`);
    }
    this.busy.add(pack);
    this.transition(pack, "downloading", {
      downloadReceivedBytes: 0,
      downloadTotalBytes: prev.latestArchiveSize,
      error: null,
      failedStage: null,
    });
    mkdirSync(join(this.rootDir, pack), { recursive: true });
    const tmpDir = mkdtempSync(join(this.rootDir, pack, ".tmp-"));
    let stage = "downloading";
    try {
      const manifestRes = await this.safeFetch(prev.latestManifestUrl, "application/json");
      const manifestText = await manifestRes.text();
      const manifest = parseExtensionManifest(
        manifestText,
        pack,
        settings.repository,
        this.activePublicKey(),
      );
      const compatible = isPlatformCompatible(
        this.options.platformVersion,
        manifest.minPlatformVersion,
        manifest.maxPlatformVersion,
      );
      if (!compatible) {
        stage = "verifying";
        throw new Error(
          `当前平台版本不兼容（要求 >= ${manifest.minPlatformVersion ?? "-"}，<= ${manifest.maxPlatformVersion ?? "-"}）`,
        );
      }

      const archiveRes = await this.safeFetch(
        prev.latestArchiveUrl,
        "application/octet-stream",
        60_000,
      );
      const chunks: Uint8Array[] = [];
      let received = 0;
      if (archiveRes.body) {
        const reader = archiveRes.body.getReader();
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value) {
            received += value.byteLength;
            if (received > MAX_PACK_ARCHIVE_BYTES) {
              throw new Error(`Archive size exceeds limit (${MAX_PACK_ARCHIVE_BYTES} bytes)`);
            }
            chunks.push(value);
          }
        }
      } else {
        const fallback = new Uint8Array(await archiveRes.arrayBuffer());
        received = fallback.byteLength;
        chunks.push(fallback);
      }
      const archiveBytes = new Uint8Array(received);
      let offset = 0;
      for (const chunk of chunks) {
        archiveBytes.set(chunk, offset);
        offset += chunk.byteLength;
      }

      stage = "verifying";
      this.transition(pack, "verifying", {
        downloadReceivedBytes: received,
        downloadTotalBytes: manifest.asset.size,
      });

      if (received === 0 || received !== manifest.asset.size) {
        throw new Error("Archive size does not match manifest");
      }
      const archivePath = join(tmpDir, manifest.asset.file);
      writeFileSync(archivePath, archiveBytes);
      const actualSha = await sha256File(archivePath);
      if (actualSha !== manifest.asset.sha256) {
        throw new Error("Archive SHA-256 checksum mismatch");
      }

      const extractedDir = join(tmpDir, "unpacked");
      mkdirSync(extractedDir, { recursive: true });
      await extractArchiveSafe(archivePath, extractedDir, pack);

      let stagedSummary: string;
      if (pack === "skills") {
        const res = validateSkillsDirectory(join(extractedDir, "skills"));
        stagedSummary = `${res.count} 项技能已通过验签与格式校验`;
      } else {
        const servers = loadOfficialMcpCatalogFile(join(extractedDir, "mcp", "catalog.json"));
        const serverCount = Object.keys(servers).length;
        const toolCount = Object.values(servers).reduce(
          (acc, s) => acc + Object.keys(s.tools).length,
          0,
        );
        stagedSummary = `${serverCount} 个服务 · ${toolCount} 个工具已通过验签与契约校验`;
      }
      writeFileSync(join(extractedDir, "manifest.json"), JSON.stringify(manifest, null, 2), "utf8");

      const stagedDir = this.packDir(pack, "staged");
      replaceDir(extractedDir, stagedDir);

      this.transition(pack, "ready_to_apply", {
        stagedVersion: manifest.version,
        stagedSummary,
        actionVersion: `schema v${manifest.schemaVersion} · ${manifest.commit.slice(0, 7)}`,
        minPlatformVersion: manifest.minPlatformVersion ?? null,
        compatible: true,
        downloadReceivedBytes: received,
        downloadTotalBytes: manifest.asset.size,
        error: null,
        failedStage: null,
      });
      this.store.settings.audit("extensions.downloaded", {
        pack,
        version: manifest.version,
        sha256: manifest.asset.sha256,
      });
      return this.packStatus(pack);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.transition(pack, "failed", {
        failedStage: stage,
        error: `${stage === "verifying" ? "验签/校验失败" : "下载失败"}：${message}`,
      });
      throw new HttpError(502, "EXTENSIONS_DOWNLOAD_FAILED", `下载或校验 ${pack} 失败：${message}`);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
      this.busy.delete(pack);
    }
  }

  private runHealthProbe(pack: ExtensionPack): { ok: boolean; message: string } {
    if (pack === "skills") {
      const info = getSkillsOverlayInfo();
      const ok = info.totalOndemand > 0 || info.totalSystem > 0 || info.packDir === null;
      return {
        ok,
        message: ok
          ? `健康：已加载 ${info.totalOndemand} 项按需技能 / ${info.totalSystem} 项系统技能（gen #${info.generation}）`
          : "异常：技能加载器未返回有效技能集",
      };
    }
    const mcpServers = this.mcp.catalog().servers;
    const tools = mcpServers.reduce((acc, s) => acc + s.tools.length, 0);
    const pluginCount = this.plugins.size;
    const pluginTools = [...this.plugins.values()].reduce(
      (acc, p) => acc + p.manifest.tools.length,
      0,
    );
    if (this.pluginErrors.length > 0) {
      return {
        ok: false,
        message: `异常：${this.pluginErrors.length} 个插件加载失败（${this.pluginErrors.join("；")}）`,
      };
    }
    return {
      ok: true,
      message: `健康：已注册 ${mcpServers.length} 个预设/外部 MCP（${tools} 工具）${pluginCount > 0 ? `，已加载 ${pluginCount} 个原生插件（${pluginTools} 工具）` : ""}`,
    };
  }

  healthCheck(pack: ExtensionPack): ExtensionPackStatus {
    this.transition(pack, "health_checking", { error: null, failedStage: null });
    const result = this.runHealthProbe(pack);
    this.transition(pack, result.ok ? "healthy" : "failed", {
      healthOk: result.ok,
      healthMessage: result.message,
      healthCheckedAt: new Date().toISOString(),
      ...(result.ok
        ? { failedStage: null, error: null }
        : { failedStage: "health_checking", error: result.message }),
    });
    return this.packStatus(pack);
  }

  apply(pack: ExtensionPack): ExtensionPackStatus {
    const stagedDir = this.packDir(pack, "staged");
    const currentDir = this.packDir(pack, "current");
    const previousDir = this.packDir(pack, "previous");
    const prev = this.readPackState(pack);
    if (!existsSync(stagedDir) || !prev.stagedVersion) {
      throw new HttpError(400, "EXTENSIONS_NOTHING_STAGED", "当前没有待应用的已下载版本");
    }
    if (this.busy.has(pack)) {
      throw new HttpError(409, "EXTENSIONS_BUSY", `${pack} 正在执行更新操作，请稍后再试`);
    }
    this.busy.add(pack);
    this.transition(pack, "applying", { error: null, failedStage: null });
    try {
      const backupOld = existsSync(currentDir);
      if (backupOld) {
        rmSync(previousDir, { recursive: true, force: true });
        cpSync(currentDir, previousDir, { recursive: true });
        rmSync(currentDir, { recursive: true, force: true });
      }
      replaceDir(stagedDir, currentDir);

      try {
        if (pack === "skills") {
          configureSkillsOverlay({ packDir: join(currentDir, "skills") });
        } else {
          this.reloadMcpPresets();
        }
      } catch (reloadError) {
        rmSync(currentDir, { recursive: true, force: true });
        if (backupOld && existsSync(previousDir)) {
          cpSync(previousDir, currentDir, { recursive: true });
        }
        throw reloadError;
      }

      const appliedAt = new Date().toISOString();
      this.transition(pack, "health_checking", {
        previousVersion: prev.currentVersion,
        currentVersion: prev.stagedVersion,
        stagedVersion: null,
        stagedSummary: null,
        appliedAt,
      });
      const probe = this.runHealthProbe(pack);
      this.transition(pack, probe.ok ? "healthy" : "failed", {
        healthOk: probe.ok,
        healthMessage: probe.message,
        healthCheckedAt: new Date().toISOString(),
        ...(probe.ok
          ? { failedStage: null, error: null }
          : { failedStage: "health_checking", error: probe.message }),
      });
      this.store.settings.audit("extensions.applied", {
        pack,
        version: prev.stagedVersion,
        previousVersion: prev.currentVersion,
        healthOk: probe.ok,
      });
      return this.packStatus(pack);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.transition(pack, "failed", {
        failedStage: "applying",
        error: `应用失败：${message}`,
      });
      throw new HttpError(400, "EXTENSIONS_APPLY_FAILED", `应用 ${pack} 失败：${message}`);
    } finally {
      this.busy.delete(pack);
    }
  }

  rollback(pack: ExtensionPack): ExtensionPackStatus {
    const currentDir = this.packDir(pack, "current");
    const previousDir = this.packDir(pack, "previous");
    const prev = this.readPackState(pack);
    if (!existsSync(previousDir) && !prev.currentVersion) {
      throw new HttpError(400, "EXTENSIONS_NO_ROLLBACK", "当前没有可回滚的上一版本");
    }
    if (this.busy.has(pack)) {
      throw new HttpError(409, "EXTENSIONS_BUSY", `${pack} 正在执行更新操作，请稍后再试`);
    }
    this.busy.add(pack);
    try {
      const targetVersion = existsSync(previousDir) ? prev.previousVersion : null;
      rmSync(currentDir, { recursive: true, force: true });
      if (existsSync(previousDir)) {
        replaceDir(previousDir, currentDir);
      }
      if (pack === "skills") {
        const skillsDir = join(currentDir, "skills");
        configureSkillsOverlay({ packDir: existsSync(skillsDir) ? skillsDir : null });
      } else {
        this.reloadMcpPresets();
      }
      const probe = this.runHealthProbe(pack);
      this.transition(pack, "rolled_back", {
        currentVersion: targetVersion,
        previousVersion: null,
        appliedAt: new Date().toISOString(),
        healthOk: probe.ok,
        healthMessage: probe.message,
        healthCheckedAt: new Date().toISOString(),
        failedStage: null,
        error: null,
      });
      this.store.settings.audit("extensions.rolled_back", {
        pack,
        from: prev.currentVersion,
        to: targetVersion ?? "bundled",
      });
      return this.packStatus(pack);
    } finally {
      this.busy.delete(pack);
    }
  }

  private hasLocalOverride(pack: ExtensionPack): boolean {
    if (pack === "skills") {
      return Boolean(this.options.localSkillsDir?.trim());
    }
    return Boolean(
      this.options.localMcpCatalog?.trim() && existsSync(this.options.localMcpCatalog.trim()),
    );
  }

  /**
   * Silently check, download, verify, apply when idle, health-check, and auto-rollback on failure.
   */
  async autoUpdatePack(pack: ExtensionPack): Promise<{
    updated: boolean;
    rolledBack: boolean;
    waitingForIdle: boolean;
    skipped: boolean;
    version: string | null;
  }> {
    const settings = this.readSettings();
    if (!settings.autoCheck || !settings.repository || this.busy.has(pack)) {
      return {
        updated: false,
        rolledBack: false,
        waitingForIdle: false,
        skipped: true,
        version: null,
      };
    }
    if (this.hasLocalOverride(pack)) {
      return {
        updated: false,
        rolledBack: false,
        waitingForIdle: false,
        skipped: true,
        version: null,
      };
    }

    const checked = await this.check(pack);
    const targetVersion = checked.latestVersion;
    const needsDownload =
      Boolean(targetVersion && checked.updateAvailable) &&
      checked.stagedVersion !== targetVersion &&
      !this.blockedAutoVersions.has(`${pack}:${targetVersion}`);

    let readyVersion =
      checked.stagedVersion && !this.blockedAutoVersions.has(`${pack}:${checked.stagedVersion}`)
        ? checked.stagedVersion
        : null;

    if (needsDownload && targetVersion) {
      const downloaded = await this.download(pack);
      readyVersion = downloaded.stagedVersion;
    }

    if (!readyVersion) {
      return {
        updated: false,
        rolledBack: false,
        waitingForIdle: false,
        skipped: false,
        version: null,
      };
    }

    if (this.options.isIdle && !this.options.isIdle()) {
      return {
        updated: false,
        rolledBack: false,
        waitingForIdle: true,
        skipped: false,
        version: readyVersion,
      };
    }

    let status = this.apply(pack);
    if (pack === "mcp") {
      await this.reloadMcpPlugins();
      status = this.healthCheck("mcp");
    }

    if (status.healthOk === false) {
      this.blockedAutoVersions.add(`${pack}:${readyVersion}`);
      this.rollback(pack);
      if (pack === "mcp") {
        await this.reloadMcpPlugins();
      }
      this.store.settings.audit("extensions.auto_rolled_back", {
        pack,
        version: readyVersion,
        reason: status.healthMessage ?? status.error ?? "health check failed",
      });
      console.warn(
        `[extensions] Auto-update rolled back ${pack} ${readyVersion}: ${status.healthMessage ?? status.error ?? "health check failed"}`,
      );
      return {
        updated: false,
        rolledBack: true,
        waitingForIdle: false,
        skipped: false,
        version: readyVersion,
      };
    }

    this.store.settings.audit("extensions.auto_updated", {
      pack,
      version: readyVersion,
      previousVersion: status.previousVersion,
    });
    this.options.onPackUpdated?.({
      pack,
      version: readyVersion,
      previousVersion: status.previousVersion,
    });
    console.log(`[extensions] Auto-updated ${pack} to ${readyVersion}`);
    return {
      updated: true,
      rolledBack: false,
      waitingForIdle: false,
      skipped: false,
      version: readyVersion,
    };
  }

  async runAutoUpdateCycle(): Promise<{ waitingForIdle: boolean }> {
    if (this.autoRunning || this.autoStopped) return { waitingForIdle: false };
    this.autoRunning = true;
    let waitingForIdle = false;
    try {
      for (const pack of ["skills", "mcp"] as const) {
        if (this.autoStopped || this.autoAbort.signal.aborted) break;
        try {
          const res = await this.autoUpdatePack(pack);
          if (res.waitingForIdle) waitingForIdle = true;
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          console.warn(`[extensions] Silent update skipped for ${pack}: ${message}`);
        }
      }
    } finally {
      this.autoRunning = false;
    }
    return { waitingForIdle };
  }

  startAutoUpdate(options?: {
    initialDelayMs?: number;
    intervalMs?: number;
    idleRetryMs?: number;
  }): void {
    if (this.autoTimer || this.autoStopped) return;
    const intervalMs = options?.intervalMs ?? 6 * 60 * 60_000;
    const idleRetryMs = options?.idleRetryMs ?? 60_000;
    const hasInstalled =
      this.readPackState("skills").currentVersion !== null &&
      this.readPackState("mcp").currentVersion !== null;
    const initialDelayMs = options?.initialDelayMs ?? (hasInstalled ? 60_000 : 5_000);

    const schedule = (delayMs: number) => {
      if (this.autoStopped || this.autoAbort.signal.aborted) return;
      this.autoTimer = setTimeout(() => {
        this.autoTimer = undefined;
        void this.runAutoUpdateCycle().then((result) => {
          schedule(result.waitingForIdle ? idleRetryMs : intervalMs);
        });
      }, delayMs);
      this.autoTimer.unref?.();
    };

    schedule(initialDelayMs);
  }

  stopAutoUpdate(): void {
    this.autoStopped = true;
    this.autoAbort.abort();
    if (this.autoTimer) {
      clearTimeout(this.autoTimer);
      this.autoTimer = undefined;
    }
  }
}
