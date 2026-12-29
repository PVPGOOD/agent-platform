import vm from "node:vm";
import { hasRole, type Role } from "@agent-platform/protocol";
import type { ToolCatalogEntry, ToolDiscoverInput, ToolExecInput } from "./builtins.js";
import { ToolPolicyError } from "./registry.js";
import {
  formatToolParam,
  type CompactParamAnnotation,
  type ToolAnnotation,
} from "./annotations.js";
import { ToolHub, type RegisteredToolEntry } from "./tool-hub.js";

const MAX_SCRIPT_TOOL_CALLS = 16;
const MAX_SCRIPT_LOGS = 60;
const MAX_SCRIPT_LOG_CHARS = 32_000;
const DEFAULT_SCRIPT_TIMEOUT_MS = 30_000;
const BLOCKED_SCRIPT_EAGER_TOOLS = new Set([
  "tool_discover",
  "tool_call",
  "tool_exec",
  "subagent_spawn",
  "subagent_control",
]);

export type CompactParamSpec = CompactParamAnnotation;

export interface LazyToolSchemaView {
  name: string;
  group: string;
  scriptCall: string;
  description: string;
  requiredRole?: Role;
  params: Record<string, CompactParamSpec>;
}

export interface LazyScriptInvocationResult {
  rawCleanResult: unknown;
  archivedRecordId?: string | undefined;
}

function formatLogArg(value: unknown): string {
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean" || value === null) {
    return String(value);
  }
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

/**
 * Upstream-consumable lazy tool discovery, alias resolution, and sandboxed async
 * JS script runtime (`tool_discover` / `tool_call` / `tool_exec`).
 * Backed by `ToolHub` so tool annotations & schemas have a single source of truth.
 */
export class LazyToolRuntime {
  readonly hub: ToolHub;

  constructor(catalogOrHub: readonly ToolCatalogEntry[] | ToolHub) {
    this.hub = catalogOrHub instanceof ToolHub ? catalogOrHub : new ToolHub(catalogOrHub);
  }

  hasLazyTools(): boolean {
    return this.hub.lazyRecords().length > 0;
  }

  isLazyName(name: string): boolean {
    return Boolean(this.hub.get(name)?.annotation.lazy);
  }

  private visibleLazy(role: Role, allowedTools: readonly string[]): RegisteredToolEntry[] {
    const allowed = new Set(allowedTools);
    return this.hub
      .lazyRecords()
      .filter(
        ({ annotation }) => allowed.has(annotation.name) && hasRole(role, annotation.requiredRole),
      );
  }

  private restrictedLazy(role: Role, allowedTools: readonly string[]): RegisteredToolEntry[] {
    const allowed = new Set(allowedTools);
    return this.hub
      .lazyRecords()
      .filter(
        ({ annotation }) => allowed.has(annotation.name) && !hasRole(role, annotation.requiredRole),
      );
  }

  /**
   * Summarizes tool groups that exist and are allowed on this Agent, but require a higher
   * platform role than the current speaker (`admin` / `owner`). Exposes only group, requiredRole,
   * and count (never parameter schemas) so the model can honestly explain permission requirements
   * instead of claiming the capability does not exist.
   */
  summarizeRestrictedGroups(
    role: Role,
    allowedTools: readonly string[],
  ): Record<string, { requiredRole: Role; count: number }> {
    const rank: Record<Role, number> = { member: 0, admin: 1, owner: 2 };
    const grouped: Record<string, { requiredRole: Role; count: number }> = {};
    for (const { annotation } of this.restrictedLazy(role, allowedTools)) {
      const existing = grouped[annotation.group];
      if (!existing) {
        grouped[annotation.group] = { requiredRole: annotation.requiredRole, count: 1 };
      } else {
        existing.count += 1;
        if (rank[annotation.requiredRole] < rank[existing.requiredRole]) {
          existing.requiredRole = annotation.requiredRole;
        }
      }
    }
    return grouped;
  }

  /**
   * Produces a compact group -> method(params) directory for dynamic `context` tail injection
   * (zero verbose JSON schemas, zero 32-char hashes, strictly role-filtered per speaker).
   * Include compact names, types and short enums so callers can build a valid JSON object.
   */
  summarizeVisibleGroups(role: Role, allowedTools: readonly string[]): Record<string, string[]> {
    const grouped: Record<string, string[]> = {};
    for (const { annotation } of this.visibleLazy(role, allowedTools)) {
      const list = (grouped[annotation.group] ??= []);
      const paramEntries = Object.entries(annotation.params).sort(
        ([, a], [, b]) => Number(Boolean(b.required)) - Number(Boolean(a.required)),
      );
      if (!paramEntries.length) {
        list.push(annotation.method);
      } else {
        const shown = paramEntries.slice(0, 9).map(([name, info]) => formatToolParam(name, info));
        if (paramEntries.length > 9) shown.push(`+${paramEntries.length - 9}`);
        list.push(`${annotation.method}(${shown.join(",")})`);
      }
    }
    return grouped;
  }

  resolveName(toolRef: string, role: Role, allowedTools: readonly string[]): string | null {
    const found = this.hub.resolve(toolRef);
    if (found && found.annotation.lazy && allowedTools.includes(found.annotation.name)) {
      // Return canonical name even when role < requiredRole so ToolRegistry emits exact permission_denied.
      void role;
      return found.annotation.name;
    }
    // Generic fallback: if the bare remote/method name is unambiguous across allowed lazy tools, resolve it.
    const needle = toolRef.trim().toLowerCase();
    if (!needle || needle.includes(".") || needle.includes("/")) return null;
    const allowed = new Set(allowedTools);
    const exact = this.hub
      .lazyRecords()
      .filter(
        ({ entry, annotation }) =>
          allowed.has(annotation.name) &&
          (annotation.method.toLowerCase() === needle ||
            entry.contract.remoteName?.toLowerCase() === needle),
      );
    return exact.length === 1 ? exact[0]!.annotation.name : null;
  }

  /**
   * Resolves authorized read-only eager tools (e.g. `research_read`, `artifact_read`) so
   * `tool_exec` scripts calling `call("research_read", ...)` do not fail with false
   * not-authorized errors. Side-effecting and meta/orchestration tools remain excluded.
   */
  private resolveScriptableEagerName(
    toolRef: string,
    allowedTools: readonly string[],
  ): string | null {
    const found = this.hub.resolve(toolRef);
    if (!found || found.annotation.lazy) return null;
    const name = found.annotation.name;
    if (BLOCKED_SCRIPT_EAGER_TOOLS.has(name)) return null;
    if (!allowedTools.includes(name)) return null;
    if (found.annotation.sideEffects || found.annotation.risk !== "read") return null;
    return name;
  }

  suggestNames(toolRef: string, role: Role, allowedTools: readonly string[], limit = 3): string[] {
    const needle = toolRef.trim().toLowerCase();
    if (!needle) return [];
    const tokens = needle.split(/[^a-z0-9]+/).filter((t) => t.length >= 2);
    return this.visibleLazy(role, allowedTools)
      .map(({ annotation }) => {
        const hay =
          `${annotation.name} ${annotation.scriptCall} ${annotation.method}`.toLowerCase();
        let score = 0;
        if (hay.includes(needle)) score += 10;
        for (const tok of tokens) {
          if (hay.includes(tok)) score += 2;
        }
        return { call: annotation.scriptCall, score };
      })
      .filter((x) => x.score > 0)
      .sort((a, b) => b.score - a.score)
      .slice(0, limit)
      .map((x) => x.call);
  }

  discover(
    input: ToolDiscoverInput,
    role: Role,
    allowedTools: readonly string[],
  ): {
    groups?: { group: string; count: number; tools: string[] }[];
    restrictedGroups?: { group: string; requiredRole: Role; count: number }[];
    tools?: LazyToolSchemaView[];
    deniedByRole?: { tool: string; requiredRole: Role }[];
    missing?: string[];
  } {
    const visible = this.visibleLazy(role, allowedTools);
    const restrictedSummary = this.summarizeRestrictedGroups(role, allowedTools);
    const restrictedGroups = Object.entries(restrictedSummary).map(([group, info]) => ({
      group,
      requiredRole: info.requiredRole,
      count: info.count,
    }));
    const hasFilter = Boolean(input.group || input.query || input.tools?.length);
    if (!hasFilter) {
      const byGroup = new Map<string, string[]>();
      for (const { annotation } of visible) {
        const list = byGroup.get(annotation.group) ?? [];
        list.push(annotation.scriptCall);
        byGroup.set(annotation.group, list);
      }
      return {
        groups: [...byGroup.entries()].map(([group, tools]) => ({
          group,
          count: tools.length,
          tools,
        })),
        ...(restrictedGroups.length ? { restrictedGroups } : {}),
      };
    }

    const toView = (ann: ToolAnnotation): LazyToolSchemaView => ({
      name: ann.name,
      group: ann.group,
      scriptCall: ann.scriptCall,
      description: ann.description,
      ...(ann.requiredRole !== "member" ? { requiredRole: ann.requiredRole } : {}),
      params: ann.params,
    });

    if (input.tools?.length) {
      const visibleSet = new Set(visible.map((r) => r.annotation.name));
      const allowedSet = new Set(allowedTools);
      const matched: LazyToolSchemaView[] = [];
      const seen = new Set<string>();
      const deniedByRole: { tool: string; requiredRole: Role }[] = [];
      const missing: string[] = [];
      for (const ref of input.tools) {
        const found = this.hub.resolve(ref);
        if (found && visibleSet.has(found.annotation.name)) {
          if (!seen.has(found.annotation.name)) {
            seen.add(found.annotation.name);
            matched.push(toView(found.annotation));
          }
        } else if (
          found &&
          found.annotation.lazy &&
          allowedSet.has(found.annotation.name) &&
          !hasRole(role, found.annotation.requiredRole)
        ) {
          deniedByRole.push({
            tool: found.annotation.scriptCall,
            requiredRole: found.annotation.requiredRole,
          });
        } else {
          missing.push(ref);
        }
      }
      return {
        tools: matched,
        ...(deniedByRole.length ? { deniedByRole } : {}),
        ...(missing.length ? { missing } : {}),
      };
    }

    const groupFilter = input.group?.trim().toLowerCase();
    const queryTerms = input.query?.trim().toLowerCase().split(/\s+/).filter(Boolean) ?? [];
    const matched = visible
      .filter(({ annotation }) => {
        if (groupFilter && annotation.group.toLowerCase() !== groupFilter) return false;
        if (queryTerms.length) {
          const hay =
            `${annotation.name} ${annotation.scriptCall} ${annotation.group} ${annotation.description}`.toLowerCase();
          return queryTerms.every((term) => hay.includes(term));
        }
        return true;
      })
      .slice(0, 20)
      .map(({ annotation }) => toView(annotation));
    const matchedRestricted = restrictedGroups.filter(({ group }) => {
      if (groupFilter) return group.toLowerCase() === groupFilter;
      if (queryTerms.length) {
        return queryTerms.some((term) => group.toLowerCase().includes(term));
      }
      return false;
    });

    return {
      tools: matched,
      ...(matchedRestricted.length ? { restrictedGroups: matchedRestricted } : {}),
    };
  }

  /**
   * Executes a hardened `node:vm` async JS script where authorized lazy tools are
   * projected as VM-realm async namespace functions behind a host-function membrane.
   */
  async execScript(
    input: ToolExecInput,
    role: Role,
    allowedTools: readonly string[],
    parentSignal: AbortSignal,
    invokeInner: (
      toolName: string,
      args: Record<string, unknown>,
      signal: AbortSignal,
    ) => Promise<LazyScriptInvocationResult>,
  ): Promise<{
    logs: string[];
    result?: unknown;
    toolCalls: number;
    recordIds?: string[];
  }> {
    const visible = this.visibleLazy(role, allowedTools);
    const timeoutMs = Math.max(
      1_000,
      Math.min(90_000, input.timeoutMs ?? DEFAULT_SCRIPT_TIMEOUT_MS),
    );
    const deadline = AbortSignal.timeout(timeoutMs);
    const scriptController = new AbortController();
    const scriptSignal = AbortSignal.any([parentSignal, deadline, scriptController.signal]);

    const logs: string[] = [];
    let logChars = 0;
    const recordIds = new Set<string>();
    let toolCalls = 0;
    let scriptSettled = false;

    const appendLog = (...args: unknown[]) => {
      if (logs.length >= MAX_SCRIPT_LOGS || logChars >= MAX_SCRIPT_LOG_CHARS) return;
      const line = args.map(formatLogArg).join(" ").slice(0, 4_000);
      logChars += line.length;
      logs.push(line);
    };

    const callTool = async (canonicalName: string, rawArgs: unknown): Promise<unknown> => {
      if (scriptSettled) return undefined;
      scriptSignal.throwIfAborted();
      if (++toolCalls > MAX_SCRIPT_TOOL_CALLS) {
        throw new Error(`单次脚本工具调用次数超出上限（最多 ${MAX_SCRIPT_TOOL_CALLS} 次）`);
      }
      const argsObj =
        rawArgs === undefined || rawArgs === null
          ? {}
          : typeof rawArgs === "object" && !Array.isArray(rawArgs)
            ? (rawArgs as Record<string, unknown>)
            : (() => {
                throw new Error(`工具 ${canonicalName} 参数必须是 JSON 对象`);
              })();
      try {
        const outcome = await invokeInner(canonicalName, argsObj, scriptSignal);
        if (scriptSettled) return undefined;
        if (outcome.archivedRecordId) recordIds.add(outcome.archivedRecordId);
        return outcome.rawCleanResult;
      } catch (error) {
        // After execScript settles, finally aborts sibling/unawaited in-flight tool calls with
        // "script_settled". Swallow that post-settlement rejection so orphaned VM promises never
        // escape as process-crashing unhandledRejections.
        if (scriptSettled) return undefined;
        throw error;
      }
    };

    const context = vm.createContext(Object.create(null), {
      codeGeneration: { strings: false, wasm: false },
    });

    const vmJsonParse = vm.runInContext("JSON.parse", context) as (text: string) => unknown;
    const vmJsonStringify = vm.runInContext("JSON.stringify", context) as (val: unknown) => string;
    const cloneIntoVm = (val: unknown): unknown => {
      if (val === undefined || val === null) return val;
      const serialized = JSON.stringify(val);
      return serialized === undefined ? undefined : vmJsonParse(serialized);
    };

    const hostBridge = (
      op: "call" | "resolveCall" | "log",
      nameOrRef: string | undefined,
      payload: unknown,
    ): unknown => {
      if (op === "log") {
        const list = Array.isArray(payload) ? payload : [payload];
        appendLog(...list);
        return undefined;
      }
      const argsObj = typeof payload === "string" ? (JSON.parse(payload) as unknown) : payload;
      if (op === "resolveCall") {
        if (typeof nameOrRef !== "string" || !nameOrRef.trim()) {
          return Promise.reject(new Error("call(tool, args) 的第一个参数必须是非空工具名"));
        }
        const resolved =
          this.resolveName(nameOrRef, role, allowedTools) ??
          this.resolveScriptableEagerName(nameOrRef, allowedTools);
        if (!resolved) {
          return Promise.reject(
            new ToolPolicyError(
              `工具 ${nameOrRef} 不存在或未对当前角色授权`,
              undefined,
              "not_authorized",
            ),
          );
        }
        return callTool(resolved, argsObj).then((val) =>
          scriptSettled ? undefined : cloneIntoVm(val),
        );
      }
      return callTool(nameOrRef!, argsObj).then((val) =>
        scriptSettled ? undefined : cloneIntoVm(val),
      );
    };

    const setupMembrane = vm.runInContext(
      `(function(bridge, specs) {
        const safeArgs = (a) => a === undefined ? undefined : JSON.stringify(a);
        const attachTextAlias = (val) => {
          if (val && typeof val === "object" && !Array.isArray(val) && typeof val.content === "string" && !("text" in val)) {
            Object.defineProperty(val, "text", { value: val.content, enumerable: false, configurable: true });
          }
          return val;
        };
        const makeTool = (canonical) => async (args) => attachTextAlias(await bridge("call", canonical, safeArgs(args)));
        const ns = Object.create(null);
        const mcpNs = Object.create(null);
        for (const s of specs) {
          const fn = makeTool(s.canonical);
          if (s.isMcp) {
            const b = mcpNs[s.namespace] || (mcpNs[s.namespace] = Object.create(null));
            b[s.method] = fn;
          } else {
            const b = ns[s.namespace] || (ns[s.namespace] = Object.create(null));
            b[s.method] = fn;
            if (s.group && s.group !== s.namespace && /^[A-Za-z_][A-Za-z0-9_]*$/.test(s.group)) {
              const gb = ns[s.group] || (ns[s.group] = Object.create(null));
              if (!gb[s.method]) gb[s.method] = fn;
            }
          }
          if (s.canonical.includes("_") && /^[A-Za-z_][A-Za-z0-9_]*$/.test(s.canonical) && !(s.canonical in globalThis)) {
            globalThis[s.canonical] = fn;
          }
        }
        for (const k of Object.keys(ns)) globalThis[k] = Object.freeze(ns[k]);
        const mcpKeys = Object.keys(mcpNs);
        if (mcpKeys.length) {
          for (const k of mcpKeys) mcpNs[k] = Object.freeze(mcpNs[k]);
          globalThis.mcp = Object.freeze(mcpNs);
        }
        globalThis.call = async (ref, args) => attachTextAlias(await bridge("resolveCall", String(ref), safeArgs(args)));
        const logFn = (...args) => { bridge("log", undefined, args.map((x) => typeof x === "string" ? x : (() => { try { return JSON.stringify(x); } catch { return String(x); } })())); };
        globalThis.print = logFn;
        globalThis.console = Object.freeze({ log: logFn, info: logFn, warn: logFn, error: logFn });
      })`,
      context,
    ) as (
      bridge: typeof hostBridge,
      specs: {
        canonical: string;
        namespace: string;
        group: string;
        method: string;
        isMcp: boolean;
      }[],
    ) => void;

    const eagerScriptable = this.hub
      .annotations({ role, allowedTools })
      .filter(
        (annotation) =>
          !annotation.lazy &&
          !BLOCKED_SCRIPT_EAGER_TOOLS.has(annotation.name) &&
          !annotation.sideEffects &&
          annotation.risk === "read",
      );

    setupMembrane(
      hostBridge,
      cloneIntoVm(
        [...visible.map((v) => v.annotation), ...eagerScriptable].map((annotation) => ({
          canonical: annotation.name,
          namespace: annotation.namespace,
          group: annotation.group,
          method: annotation.method,
          isMcp: annotation.group.startsWith("mcp."),
        })),
      ) as {
        canonical: string;
        namespace: string;
        group: string;
        method: string;
        isMcp: boolean;
      }[],
    );

    const wrappedSource = `(async () => {\n${input.code}\n})()`;
    const script = new vm.Script(wrappedSource, { filename: "mcp-tool-exec.js" });

    let value: unknown;
    try {
      const promise = script.runInContext(context, {
        timeout: Math.min(timeoutMs, 10_000),
      }) as Promise<unknown>;
      value = await new Promise<unknown>((resolve, reject) => {
        if (scriptSignal.aborted) {
          reject(scriptSignal.reason ?? new Error("脚本执行超时或已取消"));
          return;
        }
        const onAbort = () => reject(scriptSignal.reason ?? new Error("脚本执行超时或已取消"));
        scriptSignal.addEventListener("abort", onAbort, { once: true });
        Promise.resolve(promise).then(
          (res) => {
            scriptSignal.removeEventListener("abort", onAbort);
            resolve(res);
          },
          (err) => {
            scriptSignal.removeEventListener("abort", onAbort);
            reject(err);
          },
        );
      });
    } catch (error) {
      if (error instanceof ToolPolicyError) throw error;
      if (parentSignal.aborted || deadline.aborted) throw new Error("脚本执行超时或已取消");
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(`脚本执行失败：${message}`);
    } finally {
      // Mark settled BEFORE aborting sibling/unawaited in-flight tool calls so their rejection
      // settles quietly inside callTool instead of escaping as an unhandledRejection.
      scriptSettled = true;
      if (!scriptController.signal.aborted) {
        scriptController.abort(new Error("script_settled"));
      }
    }

    const serializableResult =
      value === undefined
        ? undefined
        : (() => {
            try {
              const str = vmJsonStringify(value);
              return str === undefined ? undefined : (JSON.parse(str) as unknown);
            } catch {
              return formatLogArg(value);
            }
          })();

    return {
      logs,
      ...(serializableResult !== undefined ? { result: serializableResult } : {}),
      toolCalls,
      ...(recordIds.size ? { recordIds: [...recordIds] } : {}),
    };
  }
}
