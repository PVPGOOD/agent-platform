import { type Role } from "@agent-platform/protocol";
import type { ToolCatalogEntry } from "./builtins.js";
import type { ToolCategory, ToolContract } from "./registry.js";

export interface CompactParamAnnotation {
  type: string;
  required?: true;
  enum?: unknown[];
  min?: number;
  max?: number;
  maxLength?: number;
  desc?: string;
  requiredItemKeys?: string[];
}

export function formatToolParam(name: string, param: CompactParamAnnotation): string {
  const values = param.enum;
  const constraint =
    values?.length &&
    (values.length <= 4 ||
      (["action", "scope", "timeRange", "category", "depth"].includes(name) &&
        values.length <= 10 &&
        values.join("|").length <= 100)) &&
    values.every((value) => typeof value === "string" && /^[\w.-]{1,16}$/.test(value))
      ? values.join("|")
      : param.requiredItemKeys
        ? `{${param.requiredItemKeys.join(",")}}[]`
        : param.type;
  const bounds =
    param.min !== undefined || param.max !== undefined
      ? `[${param.min ?? ""}..${param.max ?? ""}]`
      : constraint === "string" && param.maxLength !== undefined && param.maxLength <= 160
        ? `[<=${param.maxLength}]`
        : "";
  return `${name}${param.required ? "" : "?"}:${constraint}${bounds}`;
}

export interface ToolAnnotation {
  name: string;
  group: string;
  namespace: string;
  method: string;
  scriptCall: string;
  aliases: readonly string[];
  description: string;
  category: ToolCategory;
  lazy: boolean;
  requiredRole: Role;
  risk: ToolContract["risk"];
  sideEffects: boolean;
  params: Record<string, CompactParamAnnotation>;
}

function sanitizeIdent(raw: string): string {
  const cleaned = raw.replace(/[^A-Za-z0-9_]+/g, "_").replace(/^_+/, "");
  if (!cleaned) return "fn";
  return /^[0-9]/.test(cleaned) ? `_${cleaned}` : cleaned;
}

export function isLazyToolEntry(entry: ToolCatalogEntry): boolean {
  const category = entry.contract.category;
  if (category === "builtin") return false;
  if (
    category === "platform" ||
    category === "research" ||
    category === "sandbox" ||
    category === "external"
  ) {
    return true;
  }
  return Boolean(entry.assigned);
}

/**
 * Extracts compact, noise-free parameter annotations (type, required, enum, short desc)
 * from a JSON Schema so discovery views never dump verbose `$schema` boilerplate.
 */
export function extractParamAnnotations(
  inputSchema?: Record<string, unknown>,
): Record<string, CompactParamAnnotation> {
  if (!inputSchema || typeof inputSchema !== "object") return {};
  const properties = inputSchema.properties;
  if (!properties || typeof properties !== "object" || Array.isArray(properties)) return {};
  const required = new Set(
    Array.isArray(inputSchema.required)
      ? inputSchema.required.filter((item): item is string => typeof item === "string")
      : [],
  );
  const params: Record<string, CompactParamAnnotation> = {};
  for (const [key, rawRule] of Object.entries(properties as Record<string, unknown>)) {
    if (!rawRule || typeof rawRule !== "object" || Array.isArray(rawRule)) continue;
    const rule = rawRule as Record<string, unknown>;
    const item = rule.items as { type?: unknown; required?: unknown } | null | undefined;
    const requiredItemKeys =
      rule.type === "array" &&
      item?.type === "object" &&
      Array.isArray(item.required) &&
      item.required.length > 0 &&
      item.required.length <= 4 &&
      item.required.every((key) => typeof key === "string" && /^[a-zA-Z_]\w{0,23}$/.test(key))
        ? item.required
        : undefined;
    const type =
      typeof rule.type === "string" ? rule.type : Array.isArray(rule.anyOf) ? "union" : "any";
    const desc =
      typeof rule.description === "string" ? rule.description.trim().slice(0, 100) : undefined;
    const enumValues = Array.isArray(rule.enum) ? rule.enum.slice(0, 12) : undefined;
    params[key] = {
      type: type === "array" && typeof item?.type === "string" ? `${item.type}[]` : type,
      ...(requiredItemKeys ? { requiredItemKeys } : {}),
      ...(required.has(key) ? { required: true as const } : {}),
      ...(enumValues ? { enum: enumValues } : {}),
      ...(desc ? { desc } : {}),
      ...(typeof rule.minimum === "number" ? { min: rule.minimum } : {}),
      ...(typeof rule.maximum === "number" ? { max: rule.maximum } : {}),
      ...(typeof rule.maxLength === "number" ? { maxLength: rule.maxLength } : {}),
    };
  }
  return params;
}

/**
 * Derives a unified ToolAnnotation (namespace, scriptCall, aliases, compact param docs)
 * from any ToolCatalogEntry (builtin, platform, builtin MCP, or external MCP).
 */
export function annotateToolEntry(entry: ToolCatalogEntry): ToolAnnotation {
  const { name, description, requiredRole, risk, sideEffects, serverId, remoteName } =
    entry.contract;
  const category: ToolCategory =
    entry.contract.category ?? (entry.assigned ? "external" : "builtin");
  const lazy = isLazyToolEntry(entry);
  const params = extractParamAnnotations(entry.inputSchema);

  let group: string;
  let namespace: string;
  let method: string;
  let scriptCall: string;
  let aliases: string[];

  if (serverId && remoteName) {
    namespace = sanitizeIdent(serverId);
    method = sanitizeIdent(remoteName);
    group = `mcp.${namespace}`;
    scriptCall = `mcp.${namespace}.${method}`;
    aliases = [name, scriptCall, `${serverId}/${remoteName}`, `${serverId}.${remoteName}`];
  } else if (name.startsWith("github_")) {
    group = "github";
    namespace = "github";
    method = sanitizeIdent(name.slice("github_".length));
    scriptCall = `github.${method}`;
    aliases = [name, scriptCall];
  } else if (name === "web_search" || name === "web_fetch") {
    group = "web";
    namespace = "web";
    method = name === "web_search" ? "search" : "fetch";
    scriptCall = `web.${method}`;
    aliases = [name, scriptCall];
  } else if (name.startsWith("sandbox_")) {
    group = "sandbox";
    namespace = "sandbox";
    method = sanitizeIdent(name.slice("sandbox_".length));
    scriptCall = `sandbox.${method}`;
    aliases = [name, scriptCall];
  } else if (category === "platform" || name.startsWith("platform_") || name.startsWith("agent_")) {
    group = "platform";
    namespace = "platform";
    method = name.startsWith("platform_")
      ? sanitizeIdent(name.slice("platform_".length))
      : sanitizeIdent(name);
    scriptCall = `platform.${method}`;
    aliases = [name, scriptCall, `platform.${name}`];
  } else if (
    name.startsWith("info_feeds_") ||
    name.startsWith("info_") ||
    name.startsWith("feeds_") ||
    name.startsWith("wiki_") ||
    name.startsWith("rss_")
  ) {
    group = "feeds";
    namespace = "feeds";
    method = sanitizeIdent(name.replace(/^(?:info_feeds_|feeds_)/, ""));
    scriptCall = `feeds.${method}`;
    aliases = [...new Set([name, scriptCall, `${category}.${method}`, `tools.${method}`])];
  } else {
    group = category;
    namespace = category === "builtin" ? "builtin" : "tools";
    method = sanitizeIdent(name);
    scriptCall = `${namespace}.${method}`;
    aliases = [...new Set([name, scriptCall, `${group}.${method}`])];
  }

  return {
    name,
    group,
    namespace,
    method,
    scriptCall,
    aliases,
    description: description.slice(0, 180),
    category,
    lazy,
    requiredRole,
    risk,
    sideEffects,
    params,
  };
}
