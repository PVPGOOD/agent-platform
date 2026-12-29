import {
  ONDEMAND_SKILLS,
  resolveAgentIdAlias,
  resolveCurrentGuideKey,
  resolveTemplateAlias,
  skillAllowedForAgent,
} from "@agent-platform/domains";
import type { SubagentSession } from "@agent-platform/store";

// Sessions are already scoped to the current actor, conversation and role.
// Only reuse compact, author-provided hints. Never replay whole guides or references.
export function restoreGuides(
  agentId: string,
  loaded: Set<string>,
  sessions: readonly SubagentSession[],
  resume: string[] = [],
) {
  const canonicalAgent = resolveAgentIdAlias(agentId);
  const candidates = sessions.flatMap((s) => {
    const canonicalTemplate = resolveTemplateAlias(s.template);
    const sameWorker =
      (canonicalTemplate === "heavy" && canonicalAgent === "worker.heavy") ||
      (canonicalTemplate === "fast" && canonicalAgent === "worker.fast");
    return sameWorker ? (s.skillKeys ?? []) : [];
  });

  const keys = new Set(
    [...loaded, ...resume, ...candidates].flatMap((raw) => {
      const resolved = resolveCurrentGuideKey(raw, agentId);
      return resolved ? [resolved] : [];
    }),
  );
  loaded.clear();
  if (!keys.size) return;
  let tail = "已读指南要点，仅复用主文档。需求变化时用 skills_read 补读对应的 技能名/文件名。";
  const menus: string[] = [];
  for (const key of keys) {
    const skill = ONDEMAND_SKILLS.find((s) => s.name === key);
    if (!skill?.resumeHint || !skillAllowedForAgent(skill, agentId)) continue;
    const line = "\n" + skill.name + " " + skill.resumeHint;
    if (tail.length + line.length > 400) continue;
    loaded.add(skill.name);
    tail += line;
    if (skill.references?.length) menus.push("\n" + key + "/ 可选页 " + skill.references.join(" "));
  }
  for (const menu of menus) if (tail.length + menu.length <= 400) tail += menu;
  return loaded.size ? tail : undefined;
}
