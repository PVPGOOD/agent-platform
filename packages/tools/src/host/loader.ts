import { pathToFileURL } from "node:url";
import { detectHeadlessBrowser, renderPageWithBrowser } from "./browser.js";
import { createHostHttp, createHostText, type HostHttpOptions } from "./http.js";
import { createVaultFetch } from "./vault-fetch.js";
import type {
  ExtensionCallContext,
  ExtensionHost,
  ExtensionPluginCheckResult,
  ExtensionPluginManifest,
  ExtensionPluginModule,
  ExtensionPluginResult,
  ExtensionPluginUiResult,
  ExtensionToolManifest,
  ExtensionToolSchema,
  HostStorage,
} from "./types.js";

const STORAGE_KEY_RE = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,95}$/;
const MAX_STORAGE_VALUE_BYTES = 256 * 1024;
const MAX_STORAGE_KEYS = 200;

/**
 * Create a bounded, namespace-isolated KV storage adapter for a plugin.
 * Plugins never see other plugins' keys or raw SQLite access.
 */
export function createScopedHostStorage(
  backing: {
    get(key: string): unknown;
    set(key: string, value: unknown): void;
    delete(key: string): void;
    listKeys(prefix: string): string[];
  },
  pluginId: string,
): HostStorage {
  const ns = `mcp-storage:${pluginId}:`;
  const checkKey = (key: string) => {
    if (!STORAGE_KEY_RE.test(key)) {
      throw new Error(`Invalid plugin storage key: "${key}"`);
    }
    return `${ns}${key}`;
  };
  return {
    get<T = unknown>(key: string): T | null {
      const value = backing.get(checkKey(key));
      return value === undefined ? null : (value as T);
    },
    set(key: string, value: unknown): void {
      const fullKey = checkKey(key);
      const serialized = JSON.stringify(value);
      if (serialized === undefined) {
        throw new Error(`Plugin storage value for "${key}" must be JSON-serializable`);
      }
      if (Buffer.byteLength(serialized, "utf8") > MAX_STORAGE_VALUE_BYTES) {
        throw new Error(
          `Plugin storage value for "${key}" exceeds ${MAX_STORAGE_VALUE_BYTES} bytes`,
        );
      }
      const existing = backing.listKeys(ns);
      if (!existing.includes(fullKey) && existing.length >= MAX_STORAGE_KEYS) {
        throw new Error(`Plugin "${pluginId}" storage limit reached (${MAX_STORAGE_KEYS} keys)`);
      }
      backing.set(fullKey, JSON.parse(serialized));
    },
    delete(key: string): void {
      backing.delete(checkKey(key));
    },
    listKeys(prefix = ""): string[] {
      return backing
        .listKeys(ns)
        .map((k) => k.slice(ns.length))
        .filter((k) => !prefix || k.startsWith(prefix));
    },
  };
}

export function createMemoryStorageBacking() {
  const map = new Map<string, unknown>();
  return {
    get: (key: string) => map.get(key),
    set: (key: string, value: unknown) => {
      map.set(key, value);
    },
    delete: (key: string) => {
      map.delete(key);
    },
    listKeys: (prefix: string) => [...map.keys()].filter((k) => k.startsWith(prefix)),
  };
}

export class ExtensionToolValidationError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "ExtensionToolValidationError";
  }
}

export class ExtensionToolExecutionError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "ExtensionToolExecutionError";
  }
}

/** Lightweight zero-dep JSON Schema validator for host-managed extension tools. */
export function validateToolArgs(
  schema: ExtensionToolSchema,
  rawArgs: unknown,
): Record<string, unknown> {
  if (rawArgs === undefined || rawArgs === null) rawArgs = {};
  if (typeof rawArgs !== "object" || Array.isArray(rawArgs)) {
    throw new ExtensionToolValidationError("Tool arguments must be a JSON object");
  }
  const input = rawArgs as Record<string, unknown>;
  const out: Record<string, unknown> = {};

  if (schema.additionalProperties !== true) {
    for (const key of Object.keys(input)) {
      if (!Object.hasOwn(schema.properties, key)) {
        throw new ExtensionToolValidationError(`Unexpected tool argument: ${key}`);
      }
    }
  } else {
    Object.assign(out, input);
  }

  for (const [key, rule] of Object.entries(schema.properties)) {
    let value = input[key];
    if (value === undefined) {
      if (rule.default !== undefined) value = rule.default;
      else if (schema.required?.includes(key)) {
        throw new ExtensionToolValidationError(`Missing required tool argument: ${key}`);
      } else {
        continue;
      }
    }

    if (rule.type === "string") {
      if (typeof value !== "string")
        throw new ExtensionToolValidationError(`Argument "${key}" must be a string`);
      if (rule.minLength !== undefined && value.length < rule.minLength)
        throw new ExtensionToolValidationError(
          `Argument "${key}" length must be >= ${rule.minLength}`,
        );
      if (rule.maxLength !== undefined && value.length > rule.maxLength)
        throw new ExtensionToolValidationError(
          `Argument "${key}" length must be <= ${rule.maxLength}`,
        );
    } else if (rule.type === "number" || rule.type === "integer") {
      if (typeof value !== "number" || !Number.isFinite(value))
        throw new ExtensionToolValidationError(`Argument "${key}" must be a finite number`);
      if (rule.type === "integer" && !Number.isInteger(value))
        throw new ExtensionToolValidationError(`Argument "${key}" must be an integer`);
      if (rule.minimum !== undefined && value < rule.minimum)
        throw new ExtensionToolValidationError(`Argument "${key}" must be >= ${rule.minimum}`);
      if (rule.maximum !== undefined && value > rule.maximum)
        throw new ExtensionToolValidationError(`Argument "${key}" must be <= ${rule.maximum}`);
    } else if (rule.type === "boolean") {
      if (typeof value !== "boolean")
        throw new ExtensionToolValidationError(`Argument "${key}" must be a boolean`);
    } else if (rule.type === "array") {
      if (!Array.isArray(value))
        throw new ExtensionToolValidationError(`Argument "${key}" must be an array`);
      if (rule.maxItems !== undefined && value.length > rule.maxItems)
        throw new ExtensionToolValidationError(
          `Argument "${key}" items must be <= ${rule.maxItems}`,
        );
      if (rule.items?.type) {
        for (const item of value) {
          if (typeof item !== rule.items.type) {
            throw new ExtensionToolValidationError(
              `Argument "${key}" items must be ${rule.items.type}`,
            );
          }
        }
      }
    }

    if (rule.enum && !rule.enum.includes(value as string | number | boolean)) {
      throw new ExtensionToolValidationError(
        `Argument "${key}" must be one of: ${rule.enum.join(", ")}`,
      );
    }
    out[key] = value;
  }

  return out;
}

export function assertValidPluginManifest(raw: unknown): ExtensionPluginManifest {
  if (!raw || typeof raw !== "object") throw new Error("Plugin manifest must be an object");
  const m = raw as Partial<ExtensionPluginManifest>;
  if (m.schemaVersion !== 1 || typeof m.id !== "string" || !/^[a-z][a-z0-9_-]{0,31}$/.test(m.id)) {
    throw new Error("Invalid plugin manifest schemaVersion or id");
  }
  if (!Array.isArray(m.tools) || !Array.isArray(m.secretSlots)) {
    throw new Error("Plugin manifest requires tools[] and secretSlots[]");
  }
  for (const slot of m.secretSlots) {
    const hasStatic = Array.isArray(slot.allowedOrigins) && slot.allowedOrigins.length > 0;
    const hasDynamic =
      typeof slot.allowConfiguredOriginFromField === "string" &&
      slot.allowConfiguredOriginFromField.length > 0;
    if (!slot.slot || (!hasStatic && !hasDynamic)) {
      throw new Error(`Invalid secretSlot declaration in plugin "${m.id}"`);
    }
    for (const origin of slot.allowedOrigins ?? []) {
      const parsed = new URL(origin);
      if (parsed.protocol !== "https:" || parsed.origin !== origin) {
        throw new Error(`secretSlot origin must be exact HTTPS origin: ${origin}`);
      }
    }
  }
  return m as ExtensionPluginManifest;
}

export interface LoadedExtensionPlugin {
  readonly manifest: ExtensionPluginManifest;
  readonly supportsCheck: boolean;
  readonly supportsUi: boolean;
  readonly supportsActions: boolean;
  setDynamicTools(tools: readonly ExtensionToolManifest[]): void;
  invoke(
    toolName: string,
    rawArgs: unknown,
    context?: ExtensionCallContext,
  ): Promise<ExtensionPluginResult>;
  check(context?: ExtensionCallContext): Promise<ExtensionPluginCheckResult>;
  renderView(
    viewId: string,
    request: {
      state?: Record<string, string | number | boolean>;
      action?: { id: string; payload?: Record<string, string | number | boolean> };
    },
    context?: ExtensionCallContext,
  ): Promise<ExtensionPluginUiResult>;
  handleAction(
    actionId: string,
    payload: unknown,
    context?: ExtensionCallContext,
  ): Promise<unknown>;
}

export interface LoadExtensionPluginOptions {
  resolveSecret?: (slot: string) => string | null;
  resolveSecrets?: (slot: string) => readonly string[];
  resolveConfigField?: (field: string) => string | undefined;
  storageBacking?: {
    get(key: string): unknown;
    set(key: string, value: unknown): void;
    delete(key: string): void;
    listKeys(prefix: string): string[];
  };
  catalogDir?: string;
  httpOptions?: HostHttpOptions;
  enableBrowser?: boolean;
  browserImpl?: ExtensionHost["browser"];
  cacheBust?: boolean;
}

export async function loadExtensionPlugin(
  entryFilePath: string,
  options: LoadExtensionPluginOptions = {},
): Promise<LoadedExtensionPlugin> {
  const baseUrl = pathToFileURL(entryFilePath).href;
  const url = options.cacheBust ? `${baseUrl}?t=${Date.now()}` : baseUrl;
  const mod = (await import(url)) as Partial<ExtensionPluginModule>;
  const manifest = assertValidPluginManifest(mod.manifest);
  if (typeof mod.call !== "function") {
    throw new Error(`Plugin "${manifest.id}" must export an async call(tool, args, host) function`);
  }
  const dynamicOriginFields = manifest.secretSlots
    .map((s) => s.allowConfiguredOriginFromField)
    .filter((f): f is string => Boolean(f));
  const http = createHostHttp({
    ...options.httpOptions,
    ...(dynamicOriginFields.length &&
    options.resolveConfigField &&
    !options.httpOptions?.allowConfiguredOrigin
      ? {
          allowConfiguredOrigin: (origin: string) =>
            dynamicOriginFields.some((field) => {
              const raw = options.resolveConfigField?.(field);
              if (!raw) return false;
              try {
                return new URL(raw).origin === origin;
              } catch {
                return false;
              }
            }),
        }
      : {}),
  });
  const host: ExtensionHost = {
    http,
    text: createHostText(),
    storage: createScopedHostStorage(
      options.storageBacking ?? createMemoryStorageBacking(),
      manifest.id,
    ),
    ...(options.browserImpl
      ? { browser: options.browserImpl }
      : options.enableBrowser !== false
        ? {
            browser: {
              detect: (preferredPath?: string) => detectHeadlessBrowser(preferredPath),
              render: (targetUrl, opts) => renderPageWithBrowser(targetUrl, opts),
            },
          }
        : {}),
    vault: createVaultFetch({
      rules: manifest.secretSlots,
      ...(options.resolveSecret ? { resolveSecret: options.resolveSecret } : {}),
      ...(options.resolveSecrets ? { resolveSecrets: options.resolveSecrets } : {}),
      ...(options.resolveConfigField ? { resolveConfigField: options.resolveConfigField } : {}),
      http,
    }),
    ...(options.catalogDir ? { catalogDir: options.catalogDir } : {}),
  };
  const toolsByName = new Map(manifest.tools.map((t) => [t.name, t]));
  const dynamicToolsByName = new Map<string, ExtensionToolManifest>();
  return {
    manifest,
    supportsCheck: typeof mod.check === "function",
    supportsUi: typeof mod.renderView === "function",
    supportsActions: typeof mod.handleAction === "function",
    setDynamicTools(tools) {
      dynamicToolsByName.clear();
      for (const tool of tools) dynamicToolsByName.set(tool.name, tool);
    },
    async invoke(toolName, rawArgs, context) {
      const staticTool = toolsByName.get(toolName);
      const dynamicTool = dynamicToolsByName.get(toolName);
      if (!staticTool && !dynamicTool) {
        throw new Error(`Unknown tool "${toolName}" in plugin "${manifest.id}"`);
      }
      const args = staticTool
        ? validateToolArgs(staticTool.inputSchema, rawArgs)
        : rawArgs && typeof rawArgs === "object" && !Array.isArray(rawArgs)
          ? (rawArgs as Record<string, unknown>)
          : {};
      return mod.call!(toolName, args, host, context);
    },
    async check(context) {
      if (typeof mod.check !== "function") {
        return { status: "ok", summary: "已就绪" };
      }
      return mod.check(host, context);
    },
    async renderView(viewId, request, context) {
      if (typeof mod.renderView !== "function") {
        throw new Error(`Plugin "${manifest.id}" does not export renderView()`);
      }
      return mod.renderView(viewId, request, host, context);
    },
    async handleAction(actionId, payload, context) {
      if (typeof mod.handleAction !== "function") {
        throw new Error(`Plugin "${manifest.id}" does not export handleAction()`);
      }
      return mod.handleAction(actionId, payload, host, context);
    },
  };
}
