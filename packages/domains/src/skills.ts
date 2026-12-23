import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export type PersonaTier = "compact" | "full";

export interface SkillDefinition {
  name: string;
  kind: "system" | "ondemand";
  /** Optional system-skill category (e.g. "persona" loaded via persona.ts instead of global policy). */
  category?: string;
  title: string;
  whenToUse: string;
  resumeHint?: string;
  content: string;
  /** Optional agent ID allowlist (e.g. ["chat.main", "research.agent"]). Empty/omitted means all agents. */
  agents?: readonly string[];
  references?: readonly string[];
  scenePages?: readonly string[];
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

const SKILLS_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../skills");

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

function parseFrontmatter(raw: string): { meta: Record<string, string>; body: string } {
  const normalized = raw.replace(/\r\n/g, "\n").replace(/^\uFEFF/, "");
  const match = /^---[ \t]*\n([\s\S]*?)\n---[ \t]*(?:\n([\s\S]*))?$/.exec(normalized);
  if (!match) return { meta: {}, body: normalized.trim() };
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
  return { meta, body: (match[2] ?? "").trim() };
}

function listReferenceFiles(skillDir: string): string[] {
  const refDir = path.join(skillDir, "references");
  if (!fs.existsSync(refDir)) return [];
  return fs
    .readdirSync(refDir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(".md"))
    .map((entry) => entry.name)
    .sort();
}

function loadSkills(): {
  skills: readonly SkillDefinition[];
  skillDirs: ReadonlyMap<string, string>;
} {
  const loaded: SkillDefinition[] = [];
  const skillDirs = new Map<string, string>();

  const scanDir = (dir: string) => {
    if (!fs.existsSync(dir)) return;
    const entries = fs
      .readdirSync(dir, { withFileTypes: true })
      .sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        const skillFile = path.join(full, "SKILL.md");
        if (fs.existsSync(skillFile)) {
          const raw = fs.readFileSync(skillFile, "utf8");
          const { meta, body } = parseFrontmatter(raw);
          if (!body) continue;
          const name = meta.name || entry.name;
          const kind = meta.kind === "system" ? "system" : "ondemand";
          const category = meta.category?.trim() || undefined;
          const title = meta.title || name;
          const whenToUse = meta.description || meta.whenToUse || "";
          const agents = parseListField(meta.agents);
          const pages = listReferenceFiles(full);
          const exposed = parseListField(meta.publicReferences);
          const references =
            kind === "system" ? pages.filter((file) => exposed.includes(file)) : pages;
          const scenePages = parseListField(meta.scenePages).filter((line) =>
            references.includes(line.split(":")[0] + ".md"),
          );
          loaded.push({
            ...(scenePages.length ? { scenePages } : {}),
            name,
            kind,
            ...(category ? { category } : {}),
            title,
            whenToUse,
            content: body,
            ...(meta.resumeHint ? { resumeHint: meta.resumeHint } : {}),
            ...(agents.length ? { agents } : {}),
            ...(references.length ? { references } : {}),
          });
          skillDirs.set(name, full);
        } else {
          scanDir(full);
        }
      } else if (entry.isFile() && entry.name.endsWith(".md") && entry.name !== "SKILL.md") {
        const raw = fs.readFileSync(full, "utf8");
        const { meta, body } = parseFrontmatter(raw);
        if (!body) continue;
        const name = meta.name || path.basename(entry.name, ".md");
        const kind = meta.kind === "system" ? "system" : "ondemand";
        const category = meta.category?.trim() || undefined;
        const title = meta.title || name;
        const whenToUse = meta.description || meta.whenToUse || "";
        const agents = parseListField(meta.agents);
        loaded.push({
          name,
          kind,
          ...(category ? { category } : {}),
          title,
          whenToUse,
          content: body,
          ...(agents.length ? { agents } : {}),
        });
      }
    }
  };

  scanDir(SKILLS_DIR);
  // Keep prompt order stable when folders are reorganized.
  loaded.sort((a, b) => a.name.localeCompare(b.name, "en"));
  if (new Set(loaded.map((s) => s.name)).size !== loaded.length) {
    throw new Error("Duplicate skill name");
  }
  return { skills: loaded, skillDirs };
}

const { skills: ALL_SKILLS, skillDirs: SKILL_DIRS } = loadSkills();

export const SYSTEM_SKILLS: readonly SkillDefinition[] = ALL_SKILLS.filter(
  (skill) => skill.kind === "system",
);

export const ONDEMAND_SKILLS: readonly SkillDefinition[] = ALL_SKILLS.filter(
  (skill) => skill.kind === "ondemand",
);

export function skillAllowedForAgent(skill: SkillDefinition, agentId?: string): boolean {
  if (!agentId || !skill.agents?.length) return true;
  return skill.agents.includes(agentId);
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
  if (!found?.content.trim()) {
    throw new Error(`Missing required system skill: ${name}`);
  }
  return found.content.trim();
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

// Cache only static pages. Authorization and path checks still run on every lookup.
const pageCache = new Map<string, { version: string; content: string }>();

function resolveReference(
  spec: string,
  allowedSkills: ReadonlyMap<string, SkillDefinition>,
): LoadedReference | null {
  const parts = spec.split("/").filter(Boolean);
  if (parts.length < 2 || parts.includes("..") || parts.includes(".")) return null;
  const skillName = parts[0]!;
  const skill = allowedSkills.get(skillName);
  if (!skill) return null;
  const rawRefFile =
    parts[1] === "references" ? parts.slice(2).join("/") : parts.slice(1).join("/");
  if (!rawRefFile || rawRefFile.includes("/") || rawRefFile.includes("\\")) return null;
  const refFile = rawRefFile.endsWith(".md") ? rawRefFile : `${rawRefFile}.md`;
  if (!skill.references?.includes(refFile)) return null;
  const skillDir = SKILL_DIRS.get(skillName);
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
