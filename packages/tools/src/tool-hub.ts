import { hasRole, type Role } from "@agent-platform/protocol";
import { z } from "zod";
import { annotateToolEntry, type ToolAnnotation } from "./annotations.js";
import type { BuiltinToolHandlers, ToolCatalogEntry } from "./builtins.js";
import type { ToolCategory, ToolContract } from "./registry.js";

export interface RegisteredToolEntry {
  entry: ToolCatalogEntry;
  annotation: ToolAnnotation;
}

export interface DefineCatalogToolOptions<S extends z.ZodType> {
  name: string;
  description: string;
  schema: S;
  category: ToolCategory;
  requiredRole?: Role;
  risk?: ToolContract["risk"];
  sideEffects?: boolean;
  idempotent?: boolean;
  scope?: ToolContract["scope"];
  timeoutMs?: number;
  capability?: string;
  archiveResult?: boolean;
  assigned?: true;
  defaultWorkspaceCommand?: true;
  serverId?: string;
  remoteName?: string;
  handler: (
    input: z.infer<S>,
    context: Parameters<ReturnType<ToolCatalogEntry["bind"]>["handler"]>[1],
    handlers: BuiltinToolHandlers,
  ) => Promise<unknown>;
}

/**
 * Unified helper to declare a strongly-typed ToolCatalogEntry with stripped JSON Schema
 * and clean metadata for registration into ToolHub.
 */
export function defineCatalogTool<S extends z.ZodType>(
  options: DefineCatalogToolOptions<S>,
): ToolCatalogEntry {
  const { $schema: _dialect, ...inputSchema } = z.toJSONSchema(options.schema, { io: "input" });
  const contract: ToolContract = {
    name: options.name,
    description: options.description,
    requiredRole: options.requiredRole ?? "member",
    risk: options.risk ?? "read",
    sideEffects: options.sideEffects ?? false,
    idempotent: options.idempotent ?? true,
    scope: options.scope ?? "conversation",
    timeoutMs: options.timeoutMs ?? 30_000,
    category: options.category,
    ...(options.capability ? { capability: options.capability } : {}),
    ...(options.archiveResult !== undefined ? { archiveResult: options.archiveResult } : {}),
    ...(options.serverId ? { serverId: options.serverId } : {}),
    ...(options.remoteName ? { remoteName: options.remoteName } : {}),
  };
  return {
    contract,
    inputSchema,
    ...(options.assigned ? { assigned: true as const } : {}),
    ...(options.defaultWorkspaceCommand ? { defaultWorkspaceCommand: true as const } : {}),
    bind: (handlers) => ({
      contract,
      inputSchema,
      parseInput: (input) => options.schema.parse(input),
      handler: (input, context) => options.handler(input as z.infer<S>, context, handlers),
    }),
  };
}

/**
 * Unified tool registration & annotation hub consumed by upstream runtimes
 * (`@agent-platform/core`, server, CLI). Centralizes registration, annotation
 * extraction, role/allowlist visibility, and eager vs. lazy partitioning.
 */
export class ToolHub {
  private readonly records: RegisteredToolEntry[] = [];
  private readonly byName = new Map<string, RegisteredToolEntry>();
  private readonly byAlias = new Map<string, RegisteredToolEntry>();

  constructor(initial: readonly ToolCatalogEntry[] = []) {
    this.registerMany(initial);
  }

  register(entry: ToolCatalogEntry): this {
    if (this.byName.has(entry.contract.name)) {
      throw new Error(`Duplicate tool in ToolHub: ${entry.contract.name}`);
    }
    const annotation = annotateToolEntry(entry);
    const record: RegisteredToolEntry = { entry, annotation };
    this.records.push(record);
    this.byName.set(entry.contract.name, record);
    for (const alias of annotation.aliases) {
      const lower = alias.toLowerCase();
      if (!this.byAlias.has(lower)) this.byAlias.set(lower, record);
    }
    return this;
  }

  registerMany(entries: readonly ToolCatalogEntry[]): this {
    for (const entry of entries) this.register(entry);
    return this;
  }

  entries(): readonly ToolCatalogEntry[] {
    return this.records.map((r) => r.entry);
  }

  eagerEntries(): ToolCatalogEntry[] {
    return this.records.filter((r) => !r.annotation.lazy).map((r) => r.entry);
  }

  lazyEntries(): ToolCatalogEntry[] {
    return this.records.filter((r) => r.annotation.lazy).map((r) => r.entry);
  }

  lazyRecords(): readonly RegisteredToolEntry[] {
    return this.records.filter((r) => r.annotation.lazy);
  }

  annotations(filter?: {
    role?: Role;
    allowedTools?: readonly string[];
    lazyOnly?: boolean;
    group?: string;
  }): ToolAnnotation[] {
    const allowed = filter?.allowedTools ? new Set(filter.allowedTools) : null;
    const groupLower = filter?.group?.trim().toLowerCase();
    return this.records
      .map((r) => r.annotation)
      .filter((ann) => {
        if (filter?.lazyOnly && !ann.lazy) return false;
        if (allowed && !allowed.has(ann.name)) return false;
        if (filter?.role && !hasRole(filter.role, ann.requiredRole)) return false;
        if (groupLower && ann.group.toLowerCase() !== groupLower) return false;
        return true;
      });
  }

  resolve(toolRef: string): RegisteredToolEntry | undefined {
    return this.byAlias.get(toolRef.trim().toLowerCase());
  }

  get(name: string): RegisteredToolEntry | undefined {
    return this.byName.get(name);
  }
}
