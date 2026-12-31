import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export type PersonaTier = "compact" | "full";
export type SkillSource = "bundled" | "pack" | "local";

export interface SkillDefinition {
  name: string;
  kind: "system" | "ondemand";
  /** Optional system-skill category (e.g. "persona" loaded via persona.ts instead of global policy). */
  category?: string;
  title: string;
  whenToUse: string;
  resumeHint?: string;
  content: string;
  /** Optional agent ID allowlist (e.g. ["chat.main", "worker.fast"]). Empty/omitted means all agents. */
  agents?: readonly string[];
  references?: readonly string[];
  /** Optional declared helper scripts under scripts/ (metadata only; never auto-executed by host). */
  scripts?: readonly string[];
  /** Optional static templates/resources under assets/. */
  assets?: readonly string[];
  scenePages?: readonly string[];
  /** Origin layer for diagnostics and extension UI. */
  source?: SkillSource;
  /** Category folder name (e.g. "chat", "coding", "research", "shared", "persona"). */
  folder?: string;
}

export interface LoadedReference {
  skill: string;
  reference: string;
  content: string;
}

export interface ReadSkillsOptions {
  /** Calling agent ID; enforces skill agent-scope isolation when provided. */
  agentId?: string | undefined;
}

export interface SkillsOverlayConfig {
  packDir?: string | null;
  localDir?: string | null;
}

export interface SkillsOverlayInfo {
  generation: number;
  packDir: string | null;
  localDir: string | null;
  bundledCount: number;
  packCount: number;
  localCount: number;
  totalOndemand: number;
  totalSystem: number;
}

const BUNDLED_SKILLS_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../skills");
const SIBLING_EXTENSIONS_SKILLS_DIR = path.resolve(
  BUNDLED_SKILLS_DIR,
  "../../../../agent-platform-extensions/skills",
);
const EFFECTIVE_BUNDLED_SKILLS_DIR = fs.existsSync(BUNDLED_SKILLS_DIR)
  ? BUNDLED_SKILLS_DIR
  : SIBLING_EXTENSIONS_SKILLS_DIR;

function stripQuotes(value: string): string {
  const trimmed = value.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

function parseListField(raw?: string): string[] {
  if (!raw) return [];
  const trimmed = raw.trim();
  const inner = trimmed.startsWith("[") && trimmed.endsWith("]") ? trimmed.slice(1, -1) : trimmed;
  return inner
    .split(",")
    .map((item) => stripQuotes(item))
    .filter(Boolean);
}

const ONDEMAND_SKILL_NAME_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const SYSTEM_SKILL_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const MAX_DESCRIPTION_CHARS = 1024;
const ALLOWED_SKILL_SUBDIRS = new Set(["references", "scripts", "assets"]);

function parseFrontmatter(raw: string): {
  hasFrontmatter: boolean;
  meta: Record<string, string>;
  body: string;
} {
  const normalized = raw.replace(/\r\n/g, "\n").replace(/^\uFEFF/, "");
  const match = /^---[ \t]*\n([\s\S]*?)\n---[ \t]*(?:\n([\s\S]*))?$/.exec(normalized);
  if (!match) return { hasFrontmatter: false, meta: {}, body: normalized.trim() };
  const meta: Record<string, string> = {};
  let activeListKey: string | null = null;
  for (const line of match[1]!.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    if (activeListKey && /^-\s+/.test(trimmed)) {
      const item = stripQuotes(trimmed.replace(/^-\s+/, ""));
      if (item)
        meta[activeListKey] = meta[activeListKey] ? `${meta[activeListKey]}, ${item}` : item;
      continue;
    }
    const colon = line.indexOf(":");
    if (colon <= 0) {
      activeListKey = null;
      continue;
    }
    const key = line.slice(0, colon).trim();
    const value = stripQuotes(line.slice(colon + 1));
    if (key) {
      meta[key] = value;
      activeListKey = value === "" ? key : null;
    }
  }
  return { hasFrontmatter: true, meta, body: (match[2] ?? "").trim() };
}

function listSubdirFiles(skillDir: string, subdir: string, ext?: string): string[] {
  const targetDir = path.join(skillDir, subdir);
  if (!fs.existsSync(targetDir)) return [];
  return fs
    .readdirSync(targetDir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && (!ext || entry.name.endsWith(ext)))
    .map((entry) => entry.name)
    .sort();
}

function findDeadReferenceLinks(body: string, availableRefs: readonly string[]): string[] {
  const set = new Set(availableRefs);
  const dead = new Set<string>();
  const matches = body.match(/references\/([A-Za-z0-9_.-]+\.md)/g) ?? [];
  for (const rel of matches) {
    const file = rel.slice("references/".length);
    if (!set.has(file)) dead.add(rel);
  }
  return [...dead];
}

function scanSkillsDirectory(
  rootDir: string,
  source: SkillSource,
  options?: { allowSystem?: boolean; rejectSymlinks?: boolean },
): {
  skills: SkillDefinition[];
  skillDirs: Map<string, string>;
  errors: string[];
} {
  const loaded: SkillDefinition[] = [];
  const skillDirs = new Map<string, string>();
  const errors: string[] = [];
  const allowSystem = options?.allowSystem ?? source === "bundled";
  const rejectSymlinks = options?.rejectSymlinks ?? source !== "bundled";

  const scanDir = (dir: string) => {
    if (!fs.existsSync(dir)) return;
    const entries = fs
      .readdirSync(dir, { withFileTypes: true })
      .sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      const rel = path.relative(rootDir, full).replace(/\\/g, "/");
      if (entry.isSymbolicLink()) {
        if (rejectSymlinks) {
          errors.push(`${rel}: symlinks are not allowed`);
        }
        continue;
      }
      if (entry.isDirectory()) {
        const skillFile = path.join(full, "SKILL.md");
        if (fs.existsSync(skillFile)) {
          if (rejectSymlinks && fs.lstatSync(skillFile).isSymbolicLink()) {
            errors.push(`${rel}/SKILL.md: symlinks are not allowed`);
            continue;
          }
          const raw = fs.readFileSync(skillFile, "utf8");
          const { hasFrontmatter, meta, body } = parseFrontmatter(raw);
          if (!hasFrontmatter) {
            errors.push(`${rel}/SKILL.md: missing YAML frontmatter`);
            continue;
          }
          if (!body) {
            errors.push(`${rel}/SKILL.md: empty body`);
            continue;
          }
          const kind = meta.kind === "system" ? "system" : "ondemand";
          if (kind === "system" && !allowSystem) {
            errors.push(
              `${rel}/SKILL.md: protected kind=system skill cannot be loaded from ${source}`,
            );
            continue;
          }
          const name = meta.name?.trim() ?? "";
          if (!name) {
            errors.push(`${rel}/SKILL.md: missing required frontmatter field "name"`);
            continue;
          }
          const namePattern = kind === "system" ? SYSTEM_SKILL_NAME_RE : ONDEMAND_SKILL_NAME_RE;
          if (!namePattern.test(name)) {
            errors.push(`${rel}/SKILL.md: invalid skill name "${name}"`);
            continue;
          }
          if (name !== entry.name) {
            errors.push(
              `${rel}/SKILL.md: frontmatter name "${name}" must match directory name "${entry.name}"`,
            );
            continue;
          }
          const description = meta.description?.trim() ?? "";
          if (!description) {
            errors.push(`${rel}/SKILL.md: missing required frontmatter field "description"`);
            continue;
          }
          if (description.length > MAX_DESCRIPTION_CHARS) {
            errors.push(`${rel}/SKILL.md: description exceeds ${MAX_DESCRIPTION_CHARS} characters`);
            continue;
          }
          let badSubdir = false;
          for (const child of fs.readdirSync(full, { withFileTypes: true })) {
            if (child.name === "SKILL.md") continue;
            if (child.isSymbolicLink() && rejectSymlinks) {
              errors.push(`${rel}/${child.name}: symlinks are not allowed`);
              badSubdir = true;
              continue;
            }
            if (child.isDirectory() && !ALLOWED_SKILL_SUBDIRS.has(child.name)) {
              errors.push(
                `${rel}/${child.name}: unsupported skill subdirectory (allowed: references, scripts, assets)`,
              );
              badSubdir = true;
            }
          }
          if (badSubdir) continue;

          const pages = listSubdirFiles(full, "references", ".md");
          const scripts = listSubdirFiles(full, "scripts");
          const assets = listSubdirFiles(full, "assets");
          const deadLinks = findDeadReferenceLinks(body, pages);
          if (deadLinks.length) {
            errors.push(`${rel}/SKILL.md: dead reference link(s): ${deadLinks.join(", ")}`);
            continue;
          }
          const category = meta.category?.trim() || undefined;
          const title = meta.title?.trim() || name;
          const agents = parseListField(meta.agents);
          const exposed = parseListField(meta.publicReferences);
          const references =
            kind === "system" ? pages.filter((file) => exposed.includes(file)) : pages;
          const scenePages = parseListField(meta.scenePages).filter((line) =>
            references.includes(line.split(":")[0] + ".md"),
          );
          const relDir = path.relative(rootDir, dir).replace(/\\/g, "/");
          const folder = relDir.split("/").filter(Boolean).at(-1) || undefined;
          loaded.push({
            ...(scenePages.length ? { scenePages } : {}),
            name,
            kind,
            ...(category ? { category } : {}),
            title,
            whenToUse: description,
            content: body,
            ...(meta.resumeHint ? { resumeHint: meta.resumeHint } : {}),
            ...(agents.length ? { agents } : {}),
            ...(references.length ? { references } : {}),
            ...(scripts.length ? { scripts } : {}),
            ...(assets.length ? { assets } : {}),
            source,
            ...(folder ? { folder } : {}),
          });
          skillDirs.set(name, full);
        } else {
          scanDir(full);
        }
      } else if (entry.isFile() && entry.name.endsWith(".md")) {
        // Strict contract: flat .md skills are not registered; every skill must be <name>/SKILL.md.
        errors.push(`${rel}: flat .md skill is not allowed; move to <name>/SKILL.md`);
      }
    }
  };

  scanDir(rootDir);
  if (new Set(loaded.map((s) => s.name)).size !== loaded.length) {
    throw new Error(`Duplicate skill name in ${source} skills directory`);
  }
  return { skills: loaded, skillDirs, errors };
}

export function validateSkillsDirectory(dir: string): {
  count: number;
  names: string[];
} {
  if (!fs.existsSync(dir)) {
    throw new Error(`Skills directory does not exist: ${dir}`);
  }
  const { skills, errors } = scanSkillsDirectory(dir, "pack", {
    allowSystem: true,
    rejectSymlinks: true,
  });
  if (errors.length) {
    throw new Error(`Invalid skills directory:\n- ${errors.join("\n- ")}`);
  }
  return { count: skills.length, names: skills.map((s) => s.name).sort() };
}

const overlayState: {
  packDir: string | null;
  localDir: string | null;
  generation: number;
} = {
  packDir: null,
  localDir: process.env.EXTENSIONS_SKILLS_DIR?.trim()
    ? path.resolve(process.env.EXTENSIONS_SKILLS_DIR.trim())
    : null,
  generation: 0,
};

const systemSkillsMutable: SkillDefinition[] = [];
const ondemandSkillsMutable: SkillDefinition[] = [];
const skillDirsMap = new Map<string, string>();
// Cache only static pages. Authorization and path checks still run on every lookup.
const pageCache = new Map<string, { version: string; content: string }>();

function applySkillsSnapshot(): SkillsOverlayInfo {
  const bundled = scanSkillsDirectory(EFFECTIVE_BUNDLED_SKILLS_DIR, "bundled", {
    allowSystem: true,
    rejectSymlinks: false,
  });
  const byName = new Map<string, SkillDefinition>();
  const dirs = new Map<string, string>();

  for (const skill of bundled.skills) {
    byName.set(skill.name, skill);
    const d = bundled.skillDirs.get(skill.name);
    if (d) dirs.set(skill.name, d);
  }

  const applyLayer = (dir: string | null, source: "pack" | "local") => {
    if (!dir || !fs.existsSync(dir)) return;
    const scanned = scanSkillsDirectory(dir, source, {
      allowSystem: true,
      rejectSymlinks: true,
    });
    if (scanned.errors.length) {
      for (const err of scanned.errors) {
        console.warn(`[skills] Skipped non-conforming skill (${source}): ${err}`);
      }
    }
    for (const skill of scanned.skills) {
      byName.set(skill.name, skill);
      const d = scanned.skillDirs.get(skill.name);
      if (d) dirs.set(skill.name, d);
      else dirs.delete(skill.name);
    }
  };

  applyLayer(overlayState.packDir, "pack");
  applyLayer(overlayState.localDir, "local");

  const merged = [...byName.values()].sort((a, b) => a.name.localeCompare(b.name, "en"));
  const nextSystem = merged.filter((s) => s.kind === "system");
  const nextOndemand = merged.filter((s) => s.kind === "ondemand");

  // Mutate exported arrays in place so all module consumers stay live after reloadSkills().
  systemSkillsMutable.splice(0, systemSkillsMutable.length, ...nextSystem);
  ondemandSkillsMutable.splice(0, ondemandSkillsMutable.length, ...nextOndemand);
  skillDirsMap.clear();
  for (const [name, dir] of dirs) skillDirsMap.set(name, dir);
  pageCache.clear();
  overlayState.generation += 1;

  return getSkillsOverlayInfo();
}

export function getSkillsOverlayInfo(): SkillsOverlayInfo {
  const ondemand = ondemandSkillsMutable;
  return {
    generation: overlayState.generation,
    packDir: overlayState.packDir,
    localDir: overlayState.localDir,
    bundledCount: ondemand.filter((s) => s.source === "bundled").length,
    packCount: ondemand.filter((s) => s.source === "pack").length,
    localCount: ondemand.filter((s) => s.source === "local").length,
    totalOndemand: ondemand.length,
    totalSystem: systemSkillsMutable.length,
  };
}

export function configureSkillsOverlay(config: SkillsOverlayConfig): SkillsOverlayInfo {
  const prevPack = overlayState.packDir;
  const prevLocal = overlayState.localDir;
  if (config.packDir !== undefined) {
    overlayState.packDir = config.packDir ? path.resolve(config.packDir) : null;
  }
  if (config.localDir !== undefined) {
    overlayState.localDir = config.localDir ? path.resolve(config.localDir) : null;
  }
  try {
    return applySkillsSnapshot();
  } catch (error) {
    overlayState.packDir = prevPack;
    overlayState.localDir = prevLocal;
    throw error;
  }
}

export function reloadSkills(): SkillsOverlayInfo {
  return applySkillsSnapshot();
}

// Initial synchronous load (falls back to bundled-only if env overlay is invalid? Let explicit errors surface).
applySkillsSnapshot();

export const SYSTEM_SKILLS: readonly SkillDefinition[] = systemSkillsMutable;
export const ONDEMAND_SKILLS: readonly SkillDefinition[] = ondemandSkillsMutable;

const LEGACY_SKILL_AGENT_EQUIV: Readonly<Record<string, readonly string[]>> = {
  "worker.fast": ["worker.fast", "research.agent"],
  "worker.heavy": ["worker.heavy", "coding.specialist"],
  "research.agent": ["research.agent", "worker.fast"],
  "coding.specialist": ["coding.specialist", "worker.heavy"],
};

export function skillAllowedForAgent(skill: SkillDefinition, agentId?: string): boolean {
  if (!agentId || !skill.agents?.length) return true;
  if (skill.agents.includes(agentId)) return true;
  // If a skill already declares explicit new worker tier(s), enforce exact match without legacy cross-mapping.
  const usesExplicitWorkerTier =
    skill.agents.includes("worker.fast") || skill.agents.includes("worker.heavy");
  if (usesExplicitWorkerTier) return false;
  const equiv = LEGACY_SKILL_AGENT_EQUIV[agentId];
  return equiv ? equiv.some((candidate) => skill.agents!.includes(candidate)) : false;
}

export function skillsForAgent(agentId: string): readonly SkillDefinition[] {
  return ONDEMAND_SKILLS.filter((skill) => skillAllowedForAgent(skill, agentId));
}

export function resolvePersonaTier(modelNameOrId?: string | null): PersonaTier {
  if (!modelNameOrId) return "full";
  const normalized = modelNameOrId.toLowerCase();
  if (/\b(?:flash|lite|mini|haiku|nano|mock)\b/.test(normalized)) return "full";
  return "compact";
}

export function formatSkillsIndex(skills: readonly SkillDefinition[] = ONDEMAND_SKILLS): string {
  if (!skills.length) return "";
  // Level 1 progressive disclosure: keep the base system prompt compact by exposing only
  // name/title/trigger description. References are disclosed inside each SKILL.md (Level 2).
  const lines = [
    "[按需 Skills 目录（首次需要时批量 skills_read，续聊优先沿用已有要点，仅补缺项）]",
    ...skills.map((skill) => `- ${skill.name}: ${skill.whenToUse}`),
  ];
  return lines.join("\n");
}

export function formatSkillsIndexForAgent(agentId: string): string {
  return formatSkillsIndex(skillsForAgent(agentId));
}

export function loadSystemSkillContent(name: string): string {
  const found = SYSTEM_SKILLS.find((skill) => skill.name === name);
  return found?.content.trim() ?? "";
}

export function formatSystemSkillsForAgent(agentId: string): string {
  const matched = SYSTEM_SKILLS.filter(
    (skill) =>
      skill.category !== "persona" &&
      skill.category !== "agent" &&
      skillAllowedForAgent(skill, agentId),
  );
  return matched
    .map((skill) => skill.content.trim())
    .filter(Boolean)
    .join("\n\n");
}

function resolveReference(
  spec: string,
  allowedSkills: ReadonlyMap<string, SkillDefinition>,
): LoadedReference | null {
  const parts = spec.split("/").filter(Boolean);
  if (parts.length < 2 || parts.includes("..") || parts.includes(".")) return null;
  let skillName = parts[0]!;
  let rawRefFile: string;
  if (skillName === "references" && parts.length === 2) {
    // Support bare `references/<file.md>` specs copied directly from a SKILL.md body
    // only when the filename resolves uniquely within the agent's authorized skills.
    const candidate = parts[1]!.endsWith(".md") ? parts[1]! : `${parts[1]!}.md`;
    const owners = [...allowedSkills.values()].filter((s) => s.references?.includes(candidate));
    if (owners.length !== 1) return null;
    skillName = owners[0]!.name;
    rawRefFile = candidate;
  } else {
    rawRefFile = parts[1] === "references" ? parts.slice(2).join("/") : parts.slice(1).join("/");
  }
  const skill = allowedSkills.get(skillName);
  if (!skill) return null;
  if (!rawRefFile || rawRefFile.includes("/") || rawRefFile.includes("\\")) return null;
  const refFile = rawRefFile.endsWith(".md") ? rawRefFile : `${rawRefFile}.md`;
  if (!skill.references?.includes(refFile)) return null;
  const skillDir = skillDirsMap.get(skillName);
  if (!skillDir) return null;
  const refRoot = path.resolve(skillDir, "references");
  if (!fs.existsSync(refRoot)) return null;
  const target = path.resolve(refRoot, refFile);
  const expectedPrefix = refRoot + path.sep;
  if (!target.startsWith(expectedPrefix) || !fs.existsSync(target)) return null;
  // Harden against symlink escapes outside references/.
  const realRoot = fs.realpathSync(refRoot);
  const realTarget = fs.realpathSync(target);
  if (
    realRoot !== path.join(fs.realpathSync(skillDir), "references") ||
    realTarget !== path.join(realRoot, refFile)
  )
    return null;
  const stat = fs.statSync(realTarget, { bigint: true });
  if (!stat.isFile()) return null;
  const version = [stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(":");
  let cached = pageCache.get(realTarget);
  if (cached?.version !== version) {
    cached = { version, content: fs.readFileSync(realTarget, "utf8").trim() };
    pageCache.set(realTarget, cached);
  }
  return {
    skill: skillName,
    reference: refFile,
    content: cached.content,
  };
}

export function skillContentVersion(key: string, agentId?: string): string | undefined {
  const normalized = key.trim().replace(/\\/g, "/").replace(/^\/+/, "");
  const result = readSkills([normalized], { agentId });
  const content = result.skills[0]?.content ?? result.references[0]?.content;
  if (!content) return undefined;
  return createHash("sha256").update(content).digest("hex").slice(0, 8);
}

export function resolveCurrentGuideKey(rawKey: string, agentId?: string): string | null {
  const sep = rawKey.lastIndexOf("@");
  if (sep <= 0) return rawKey;
  const key = rawKey.slice(0, sep);
  const hash = rawKey.slice(sep + 1);
  const current = skillContentVersion(key, agentId);
  if (!current || current !== hash) return null;
  return key;
}

export function formatGuideKey(key: string, agentId?: string): string {
  const hash = skillContentVersion(key, agentId);
  return hash ? `${key}@${hash}` : key;
}

export function readSkills(
  names: readonly string[],
  options?: ReadSkillsOptions,
): {
  skills: SkillDefinition[];
  references: LoadedReference[];
  missing: string[];
} {
  // Never expose system-tier skills through the tool surface; enforce optional per-agent scoping.
  const visible = ONDEMAND_SKILLS.filter((skill) => skillAllowedForAgent(skill, options?.agentId));
  const index = new Map(visible.map((skill) => [skill.name, skill]));
  // System bodies never enter the lookup index. Only explicitly published pages
  // are addressable, with an explicit agent identity and matching scope.
  const pages = new Map(index);
  for (const skill of SYSTEM_SKILLS) {
    if (options?.agentId && skill.references?.length && skill.agents?.includes(options.agentId)) {
      pages.set(skill.name, skill);
    }
  }
  const skills: SkillDefinition[] = [];
  const references: LoadedReference[] = [];
  const missing: string[] = [];
  const seenSkill = new Set<string>();
  const seenRef = new Set<string>();
  const seenMissing = new Set<string>();
  for (const raw of names) {
    const normalized = raw
      .trim()
      .replace(/\\/g, "/")
      .replace(/^\/+/, "")
      .replace(/^skills\//i, "");
    if (!normalized) continue;
    // Normalize `<skill>/SKILL.md` or `<skill>.md` to main skill lookup so `.md` variants always resolve.
    const skillMdMatch = /^([^/]+)\/SKILL\.md$/i.exec(normalized);
    if (skillMdMatch) {
      const skillName = skillMdMatch[1]!;
      const found = index.get(skillName);
      if (found) {
        if (!seenSkill.has(found.name)) {
          seenSkill.add(found.name);
          skills.push(found);
        }
      } else if (!seenMissing.has(raw.trim())) {
        seenMissing.add(raw.trim());
        missing.push(raw.trim());
      }
      continue;
    }
    if (normalized.includes("/")) {
      const ref = resolveReference(normalized, pages);
      if (ref) {
        const refKey = `${ref.skill}/${ref.reference}`;
        if (!seenRef.has(refKey)) {
          seenRef.add(refKey);
          references.push(ref);
        }
      } else if (!seenMissing.has(raw.trim())) {
        seenMissing.add(raw.trim());
        missing.push(raw.trim());
      }
      continue;
    }
    const baseName = normalized.toLowerCase().endsWith(".md")
      ? normalized.slice(0, -3)
      : normalized;
    const found = index.get(normalized) ?? index.get(baseName);
    if (found) {
      if (!seenSkill.has(found.name)) {
        seenSkill.add(found.name);
        skills.push(found);
      }
    } else if (!seenMissing.has(raw.trim())) {
      seenMissing.add(raw.trim());
      missing.push(raw.trim());
    }
  }
  return { skills, references, missing };
}
