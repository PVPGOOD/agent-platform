import type { ExecutionNodeView } from "@agent-platform/api-contracts";
export interface ParsedSkillEntry {
  name: string;
  title?: string;
  whenToUse?: string;
  content: string;
  references?: string[];
}

export interface ParsedSkillReference {
  skill: string;
  reference: string;
  content: string;
}

export interface ParsedSkillsReadOutput {
  requested: string[];
  skills: ParsedSkillEntry[];
  references: ParsedSkillReference[];
  alreadyLoaded: string[];
  missing: string[];
}

export function extractToolArgs(request: unknown): unknown {
  if (!request || typeof request !== "object") return request;
  const raw = request as Record<string, unknown>;
  if ("args" in raw && raw.args !== undefined) return raw.args;
  return request;
}

export function extractSkillNamesFromRequest(request: unknown): string[] {
  const args = extractToolArgs(request);
  if (!args || typeof args !== "object") return [];
  const names = (args as Record<string, unknown>).names;
  if (!Array.isArray(names)) return [];
  return names.filter((item): item is string => typeof item === "string" && item.trim().length > 0);
}

export function parseSkillsReadNode(node: ExecutionNodeView): ParsedSkillsReadOutput | null {
  if (node.name !== "skills_read") return null;
  const requested = extractSkillNamesFromRequest(node.request);
  const out =
    node.output && typeof node.output === "object"
      ? (node.output as Record<string, unknown>)
      : null;
  const skills: ParsedSkillEntry[] = Array.isArray(out?.skills)
    ? out.skills
        .filter((item): item is Record<string, unknown> =>
          Boolean(item && typeof item === "object"),
        )
        .map((item) => ({
          name: typeof item.name === "string" ? item.name : "",
          ...(typeof item.title === "string" && item.title ? { title: item.title } : {}),
          ...(typeof item.whenToUse === "string" && item.whenToUse
            ? { whenToUse: item.whenToUse }
            : {}),
          content: typeof item.content === "string" ? item.content : "",
          ...(Array.isArray(item.references)
            ? {
                references: item.references.filter(
                  (ref): ref is string => typeof ref === "string" && ref.trim().length > 0,
                ),
              }
            : {}),
        }))
        .filter((item) => Boolean(item.name))
    : [];
  const references: ParsedSkillReference[] = Array.isArray(out?.references)
    ? out.references
        .filter((item): item is Record<string, unknown> =>
          Boolean(item && typeof item === "object"),
        )
        .map((item) => ({
          skill: typeof item.skill === "string" ? item.skill : "",
          reference: typeof item.reference === "string" ? item.reference : "",
          content: typeof item.content === "string" ? item.content : "",
        }))
        .filter((item) => Boolean(item.skill && item.reference))
    : [];
  const alreadyLoaded: string[] = Array.isArray(out?.alreadyLoaded)
    ? out.alreadyLoaded.filter(
        (item): item is string => typeof item === "string" && item.trim().length > 0,
      )
    : [];
  const missing: string[] = Array.isArray(out?.missing)
    ? out.missing.filter(
        (item): item is string => typeof item === "string" && item.trim().length > 0,
      )
    : [];
  return { requested, skills, references, alreadyLoaded, missing };
}

export function summarizeToolRequest(request: unknown): string {
  const args = extractToolArgs(request);
  if (typeof args === "string") return args.length > 72 ? `${args.slice(0, 72)}…` : args;
  if (!args || typeof args !== "object") return "";
  const record = args as Record<string, unknown>;
  if (Array.isArray(record.names)) {
    const names = record.names.filter(
      (item): item is string => typeof item === "string" && item.trim().length > 0,
    );
    if (names.length) {
      const joined = names.join("、");
      return joined.length > 72 ? `${joined.slice(0, 72)}…` : joined;
    }
  }
  if (typeof record.owner === "string" && typeof record.repo === "string") {
    const path = typeof record.path === "string" && record.path ? `:${record.path}` : "";
    return `${record.owner}/${record.repo}${path}`;
  }
  if (typeof record.command === "string" && record.command.trim()) {
    const cwd = typeof record.cwd === "string" && record.cwd ? `[${record.cwd}] ` : "";
    const text = `${cwd}${record.command.trim()}`;
    return text.length > 72 ? `${text.slice(0, 72)}…` : text;
  }
  if (typeof record.cwd === "string" && typeof record.action === "string") {
    const q = typeof record.query === "string" && record.query ? ` · ${record.query}` : "";
    return `${record.cwd} · ${record.action}${q}`;
  }
  for (const key of [
    "url",
    "query",
    "pattern",
    "artifactId",
    "cwd",
    "owner",
    "slot",
    "category",
    "input",
    "task",
    "template",
    "path",
    "expression",
  ]) {
    const val = record[key];
    if (typeof val === "string" && val.trim()) {
      return val.length > 64 ? `${val.slice(0, 64)}…` : val;
    }
  }
  const first = Object.entries(record).find(
    ([, val]) => typeof val === "string" || typeof val === "number",
  );
  if (!first) return "";
  const str = String(first[1]);
  return `${first[0]}=${str.length > 48 ? `${str.slice(0, 48)}…` : str}`;
}

export function estimatePayloadTokens(value: unknown): number {
  if (value === undefined || value === null) return 0;
  let text: string;
  try {
    text = typeof value === "string" ? value : JSON.stringify(value);
  } catch {
    return 0;
  }
  if (!text) return 0;
  let cjk = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (
      (code >= 0x4e00 && code <= 0x9fff) ||
      (code >= 0x3000 && code <= 0x303f) ||
      (code >= 0xff00 && code <= 0xffef)
    ) {
      cjk++;
    }
  }
  const other = text.length - cjk;
  return Math.max(1, Math.round(cjk * 0.72 + other / 3.6));
}

export function formatTokenDelta(tokens: number): string {
  if (tokens <= 0) return "+0 tok";
  if (tokens < 1000) return `+${tokens} tok`;
  return `+${(tokens / 1000).toFixed(1)}k tok`;
}

export function classifyToolPayloadMode(node: ExecutionNodeView): {
  mode: "offloaded" | "compacted" | "inline";
  badge: string;
  artifactId?: string;
} {
  const modelOut = node.modelOutput;
  if (modelOut === undefined) {
    return { mode: "inline", badge: "直传 LLM" };
  }
  const rec =
    modelOut && typeof modelOut === "object" && !Array.isArray(modelOut)
      ? (modelOut as Record<string, unknown>)
      : null;
  const nested =
    rec?.result && typeof rec.result === "object" && !Array.isArray(rec.result)
      ? (rec.result as Record<string, unknown>)
      : null;
  const offloadedObj = rec?.offloaded === true ? rec : nested?.offloaded === true ? nested : null;
  if (offloadedObj) {
    const artifactId =
      typeof offloadedObj.artifactId === "string" ? offloadedObj.artifactId : undefined;
    return {
      mode: "offloaded",
      badge: artifactId ? `已落盘 ${artifactId}` : "已落盘",
      ...(artifactId ? { artifactId } : {}),
    };
  }
  if (rec?.refs && typeof rec.refs === "object") {
    return { mode: "compacted", badge: "已压缩 refs" };
  }
  return { mode: "compacted", badge: "已归档/精简" };
}
