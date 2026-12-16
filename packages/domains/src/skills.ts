import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export type PersonaTier = "compact" | "full";

export interface SkillDefinition {
  name: string;
  kind: "system" | "ondemand";
  title: string;
  whenToUse: string;
  content: string;
  references?: readonly string[];
}

export interface LoadedReference {
  skill: string;
  reference: string;
  content: string;
}

const SKILLS_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../skills");

function parseFrontmatter(raw: string): { meta: Record<string, string>; body: string } {
  const normalized = raw.replace(/\r\n/g, "\n");
  const match = /^---\n([\s\S]*?)\n---\n([\s\S]*)$/.exec(normalized);
  if (!match) return { meta: {}, body: normalized.trim() };
  const meta: Record<string, string> = {};
  for (const line of match[1]!.split("\n")) {
    const colon = line.indexOf(":");
    if (colon <= 0) continue;
    const key = line.slice(0, colon).trim();
    const value = line.slice(colon + 1).trim();
    if (key) meta[key] = value;
  }
  return { meta, body: match[2]!.trim() };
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
    const entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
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
          const title = meta.title || name;
          const whenToUse = meta.description || meta.whenToUse || "";
          const references = listReferenceFiles(full);
          loaded.push({
            name,
            kind,
            title,
            whenToUse,
            content: body,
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
        const title = meta.title || name;
        const whenToUse = meta.description || meta.whenToUse || "";
        loaded.push({ name, kind, title, whenToUse, content: body });
      }
    }
  };

  scanDir(SKILLS_DIR);
  return { skills: loaded, skillDirs };
}

const { skills: ALL_SKILLS, skillDirs: SKILL_DIRS } = loadSkills();

export const SYSTEM_SKILLS: readonly SkillDefinition[] = ALL_SKILLS.filter(
  (skill) => skill.kind === "system",
);

export const ONDEMAND_SKILLS: readonly SkillDefinition[] = ALL_SKILLS.filter(
  (skill) => skill.kind === "ondemand",
);

export function resolvePersonaTier(modelNameOrId?: string | null): PersonaTier {
  if (!modelNameOrId) return "full";
  const normalized = modelNameOrId.toLowerCase();
  if (/\b(?:flash|lite|mini|haiku|nano|mock)\b/.test(normalized)) return "full";
  return "compact";
}

export function formatSkillsIndex(skills: readonly SkillDefinition[] = ONDEMAND_SKILLS): string {
  if (!skills.length) return "";
  const lines = [
    "[按需 Skills 目录（遇到对应场景时调用 skills_read 按名称加载；若 Skill 返回了 references，可用 `<skill>/<ref>` 按需深读）]",
    ...skills.map((skill) => {
      const refHint = skill.references?.length
        ? ` [references: ${skill.references.join(", ")}]`
        : "";
      return `- ${skill.name}（${skill.title}）：${skill.whenToUse}${refHint}`;
    }),
  ];
  return lines.join("\n");
}

function resolveReference(spec: string): LoadedReference | null {
  const parts = spec.split("/").filter(Boolean);
  if (parts.length < 2 || parts.includes("..")) return null;
  const skillName = parts[0]!;
  const refFile = parts[1] === "references" ? parts.slice(2).join("/") : parts.slice(1).join("/");
  if (!refFile || refFile.includes("/") || refFile.includes("\\") || !refFile.endsWith(".md")) {
    return null;
  }
  const skillDir = SKILL_DIRS.get(skillName);
  if (!skillDir) return null;
  const target = path.resolve(skillDir, "references", refFile);
  const expectedBase = path.resolve(skillDir, "references") + path.sep;
  if (!target.startsWith(expectedBase) || !fs.existsSync(target)) return null;
  return {
    skill: skillName,
    reference: refFile,
    content: fs.readFileSync(target, "utf8").trim(),
  };
}

export function readSkills(names: readonly string[]): {
  skills: SkillDefinition[];
  references: LoadedReference[];
  missing: string[];
} {
  const index = new Map(ALL_SKILLS.map((skill) => [skill.name, skill]));
  const skills: SkillDefinition[] = [];
  const references: LoadedReference[] = [];
  const missing: string[] = [];
  const seen = new Set<string>();
  for (const raw of names) {
    const name = raw.trim();
    if (!name || seen.has(name)) continue;
    seen.add(name);
    if (name.includes("/")) {
      const ref = resolveReference(name);
      if (ref) references.push(ref);
      else missing.push(name);
      continue;
    }
    const found = index.get(name);
    if (found) skills.push(found);
    else missing.push(name);
  }
  return { skills, references, missing };
}
