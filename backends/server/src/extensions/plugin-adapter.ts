import type {
  BuiltinMcpField,
  BuiltinMcpPatch,
  BuiltinMcpView,
  McpUiRequest,
  McpUiResponse,
} from "@agent-platform/api-contracts";
import { mcpUiResponseSchema } from "@agent-platform/api-contracts";
import type { PlatformStore } from "@agent-platform/store";
import {
  ToolPolicyError,
  formatToolMessageContent,
  type ToolCatalogEntry,
} from "@agent-platform/tools";
import {
  ExtensionToolExecutionError,
  loadExtensionPlugin,
  validateToolArgs,
  type ExtensionToolManifest,
  type LoadedExtensionPlugin,
} from "@agent-platform/tools/host";
import type { BuiltinMcpPlugin } from "../builtin-mcp.js";
import type { CredentialVault } from "../credentials.js";
import { HttpError } from "../errors.js";

type StoredPluginState = {
  revision: number;
  enabled: boolean;
  toolsets?: string[];
  values?: Record<string, string | boolean | number>;
  encryptedSecrets?: Record<string, string>;
  status: BuiltinMcpView["status"];
  statusSummary: string | null;
  checkedAt: string | null;
  cachedTools?: ExtensionToolManifest[];
};

export interface ExtensionPluginAdapterOptions {
  entryFilePath: string;
  catalogDir: string;
  store: PlatformStore;
  vault: CredentialVault;
  enableBrowser?: boolean;
  cacheBust?: boolean;
}

function compactIfJson(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed || (trimmed[0] !== "{" && trimmed[0] !== "[")) return raw;
  try {
    return formatToolMessageContent(JSON.parse(trimmed));
  } catch {
    return raw;
  }
}

/**
 * Generic BuiltinMcpPlugin adapter wrapping any zero-dependency extension MCP plugin.
 * Handles settings persistence, CredentialVault secret encryption, dynamic UI rendering,
 * health checks, and ToolCatalogEntry binding without plugin-specific host code.
 */
export class ExtensionPluginMcpAdapter implements BuiltinMcpPlugin {
  readonly id: string;
  readonly defaultAssignAgents?: readonly string[];
  private plugin: LoadedExtensionPlugin;

  private constructor(
    plugin: LoadedExtensionPlugin,
    private readonly options: ExtensionPluginAdapterOptions,
  ) {
    this.id = plugin.manifest.id;
    if (plugin.manifest.defaultAssignAgents?.length) {
      this.defaultAssignAgents = [...plugin.manifest.defaultAssignAgents];
    }
    this.plugin = plugin;
  }

  private get settingKey(): string {
    return `mcp-plugin:${this.id}:config`;
  }

  static async create(options: ExtensionPluginAdapterOptions): Promise<ExtensionPluginMcpAdapter> {
    let adapterRef: ExtensionPluginMcpAdapter | undefined;
    const loaded = await loadExtensionPlugin(options.entryFilePath, {
      catalogDir: options.catalogDir,
      ...(options.enableBrowser !== undefined ? { enableBrowser: options.enableBrowser } : {}),
      ...(options.cacheBust ? { cacheBust: true } : {}),
      storageBacking: {
        get: (key) => options.store.settings.get(key),
        set: (key, value) => options.store.settings.set(key, value),
        delete: (key) => options.store.settings.delete(key),
        listKeys: (prefix) => options.store.settings.keys(prefix),
      },
      resolveSecret: (slot) => adapterRef?.decryptSlot(slot) ?? null,
      resolveSecrets: (slot) => adapterRef?.decryptSlotList(slot) ?? [],
      resolveConfigField: (field) => {
        const val = adapterRef?.currentConfig()[field];
        return typeof val === "string" ? val : undefined;
      },
    });
    const adapter = new ExtensionPluginMcpAdapter(loaded, options);
    adapterRef = adapter;
    const cached = adapter.read().cachedTools;
    if (cached?.length) loaded.setDynamicTools(cached);
    return adapter;
  }

  private read(): StoredPluginState {
    const stored = this.options.store.settings.get<StoredPluginState>(this.settingKey);
    const defaultToolsets = (this.plugin.manifest.toolsets ?? [])
      .filter((t) => t.defaultEnabled !== false)
      .map((t) => t.id);
    const defaultValues: Record<string, string | boolean | number> = {};
    for (const f of this.plugin.manifest.fields ?? []) {
      defaultValues[f.key] = f.default;
    }
    if (!stored) {
      return {
        revision: 1,
        enabled: this.plugin.manifest.defaultEnabled ?? false,
        toolsets: defaultToolsets,
        values: defaultValues,
        encryptedSecrets: {},
        status: "unchecked",
        statusSummary: null,
        checkedAt: null,
      };
    }
    return {
      ...stored,
      toolsets: stored.toolsets ?? defaultToolsets,
      values: { ...defaultValues, ...(stored.values ?? {}) },
      encryptedSecrets: stored.encryptedSecrets ?? {},
    };
  }

  private currentConfig(): Record<string, string | number | boolean> {
    return this.read().values ?? {};
  }

  private decryptSlot(slot: string): string | null {
    const encrypted = this.read().encryptedSecrets?.[slot];
    if (!encrypted) return null;
    try {
      return this.options.vault.decrypt(encrypted);
    } catch {
      return null;
    }
  }

  private decryptSlotList(slot: string): string[] {
    const single = this.decryptSlot(slot);
    if (!single) return [];
    return single
      .split(/[\r\n,]+/)
      .map((s) => s.trim())
      .filter(Boolean);
  }

  private activeTools(state: StoredPluginState): readonly ExtensionToolManifest[] {
    return state.cachedTools?.length ? state.cachedTools : this.plugin.manifest.tools;
  }

  private fields(state: StoredPluginState): BuiltinMcpField[] {
    const out: BuiltinMcpField[] = [];
    for (const slot of this.plugin.manifest.secretSlots) {
      const hasValue = Boolean(state.encryptedSecrets?.[slot.slot]);
      out.push({
        kind: "secret",
        key: slot.slot,
        label: slot.label ?? `${slot.slot} 密钥`,
        ...(slot.description ? { description: slot.description } : {}),
        placeholder: hasValue
          ? "已加密保存，输入新值可替换"
          : (slot.placeholder ?? "输入密钥（仅加密保存于服务端）"),
        hasValue,
        clearLabel: `清除已保存的 ${slot.label ?? slot.slot}`,
      });
    }
    for (const field of this.plugin.manifest.fields ?? []) {
      const value = state.values?.[field.key] ?? field.default;
      if (field.kind === "boolean") {
        out.push({
          kind: "boolean",
          key: field.key,
          label: field.label,
          ...(field.description ? { description: field.description } : {}),
          value: Boolean(value),
        });
      } else if (field.kind === "number") {
        out.push({
          kind: "number",
          key: field.key,
          label: field.label,
          ...(field.description ? { description: field.description } : {}),
          value: Number(value),
          ...(field.min !== undefined ? { min: field.min } : {}),
          ...(field.max !== undefined ? { max: field.max } : {}),
        });
      } else {
        out.push({
          kind: "text",
          key: field.key,
          label: field.label,
          ...(field.description ? { description: field.description } : {}),
          ...(field.placeholder ? { placeholder: field.placeholder } : {}),
          value: String(value),
        });
      }
    }
    return out;
  }

  builtinView(): BuiltinMcpView {
    const m = this.plugin.manifest;
    const state = this.read();
    const activeToolsetSet = new Set(state.toolsets ?? []);
    const allTools = this.activeTools(state);
    return {
      id: m.id,
      title: m.name,
      navLabel: m.navLabel ?? m.name,
      icon: m.icon ?? "wrench",
      description: m.description ?? `${m.name}（独立扩展插件，使用宿主统一组件与安全边界）`,
      revision: state.revision,
      enabled: state.enabled,
      supportsCheck: this.plugin.supportsCheck,
      status: state.status,
      statusSummary: state.statusSummary,
      checkedAt: state.checkedAt,
      fields: this.fields(state),
      toolsets: (m.toolsets ?? []).map((t) => ({
        id: t.id,
        label: t.label,
        enabled: activeToolsetSet.has(t.id),
      })),
      tools: allTools.map((t) => ({
        name: t.name,
        ...(t.toolset ? { toolset: t.toolset } : {}),
        description: t.description,
      })),
      ...(m.uiViews?.length ? { uiViews: [...m.uiViews] } : {}),
    };
  }

  patchBuiltin(input: BuiltinMcpPatch): BuiltinMcpView {
    const state = this.read();
    if (state.revision !== input.revision) {
      throw new HttpError(409, "REVISION_CONFLICT", `${this.id} 配置已变化，请重新加载`);
    }
    state.enabled = input.enabled;
    if (input.toolsets !== undefined && this.plugin.manifest.toolsets?.length) {
      const allowed = new Set(this.plugin.manifest.toolsets.map((t) => t.id));
      state.toolsets = input.toolsets.filter((id) => allowed.has(id));
    }
    if (input.values) {
      const nextValues = { ...(state.values ?? {}) };
      for (const field of this.plugin.manifest.fields ?? []) {
        if (!(field.key in input.values)) continue;
        const raw = input.values[field.key];
        if (field.kind === "boolean" && typeof raw === "boolean") {
          nextValues[field.key] = raw;
        } else if (field.kind === "number" && typeof raw === "number" && Number.isFinite(raw)) {
          const min = field.min ?? -Infinity;
          const max = field.max ?? Infinity;
          nextValues[field.key] = Math.min(max, Math.max(min, Math.round(raw)));
        } else if (field.kind === "text" && typeof raw === "string") {
          nextValues[field.key] = raw.trim().slice(0, 2000);
        }
      }
      state.values = nextValues;
      state.status = "unchecked";
      state.statusSummary = null;
    }
    if (input.secrets) {
      const nextSecrets = { ...(state.encryptedSecrets ?? {}) };
      const declared = new Set(this.plugin.manifest.secretSlots.map((s) => s.slot));
      for (const [slot, value] of Object.entries(input.secrets)) {
        if (!declared.has(slot)) continue;
        if (value === null) delete nextSecrets[slot];
        else if (value.trim()) nextSecrets[slot] = this.options.vault.encrypt(value.trim());
      }
      state.encryptedSecrets = nextSecrets;
      state.status = "unchecked";
      state.statusSummary = null;
      delete state.cachedTools;
    }
    state.revision++;
    this.options.store.settings.set(this.settingKey, state);
    this.options.store.settings.audit("builtin_mcp.updated", {
      id: this.id,
      enabled: state.enabled,
      source: "extension_plugin",
    });
    return this.builtinView();
  }

  resetDefaults(): BuiltinMcpView {
    const existing = this.options.store.settings.get<StoredPluginState>(this.settingKey);
    if (!existing) return this.builtinView();
    const defaultValues: Record<string, string | boolean | number> = {};
    for (const f of this.plugin.manifest.fields ?? []) {
      defaultValues[f.key] = f.default;
    }
    const next: StoredPluginState = {
      ...existing,
      revision: existing.revision + 1,
      toolsets: (this.plugin.manifest.toolsets ?? [])
        .filter((t) => t.defaultEnabled !== false)
        .map((t) => t.id),
      values: defaultValues,
      status: "unchecked",
      statusSummary: null,
      checkedAt: null,
    };
    this.options.store.settings.set(this.settingKey, next);
    this.options.store.settings.audit("builtin_mcp.defaults_reset", {
      id: this.id,
      enabled: next.enabled,
    });
    return this.builtinView();
  }

  async checkBuiltin(): Promise<BuiltinMcpView> {
    const state = this.read();
    const res = await this.plugin.check({
      config: state.values ?? {},
      enabledToolsets: state.toolsets ?? [],
    });
    const latest = this.read();
    if (latest.revision === state.revision) {
      latest.status = res.status;
      latest.statusSummary = res.summary;
      latest.checkedAt = new Date().toISOString();
      if (res.tools) {
        latest.cachedTools = [...res.tools];
        this.plugin.setDynamicTools(res.tools);
      }
      this.options.store.settings.set(this.settingKey, latest);
    }
    return this.builtinView();
  }

  revealSecret(key: string): string | null {
    return this.decryptSlot(key);
  }

  async renderUiView(viewId: string, request: McpUiRequest): Promise<McpUiResponse> {
    if (!this.plugin.supportsUi) {
      throw new HttpError(404, "UI_VIEW_NOT_SUPPORTED", `MCP ${this.id} 未提供组件视图`);
    }
    const declared = this.plugin.manifest.uiViews?.some((v) => v.id === viewId);
    if (!declared) {
      throw new HttpError(404, "UI_VIEW_NOT_FOUND", `MCP ${this.id} 不存在视图：${viewId}`);
    }
    const state = this.read();
    const result = await this.plugin.renderView(
      viewId,
      {
        ...(request.state ? { state: request.state } : {}),
        ...(request.action
          ? {
              action: {
                id: request.action.id,
                ...(request.action.payload ? { payload: request.action.payload } : {}),
              },
            }
          : {}),
      },
      {
        config: state.values ?? {},
        enabledToolsets: state.toolsets ?? [],
      },
    );
    const parsed = mcpUiResponseSchema.safeParse(result);
    if (!parsed.success) {
      throw new HttpError(
        502,
        "UI_VIEW_CONTRACT_ERROR",
        `扩展组件视图输出不符合宿主 UI 契约：${this.id}/${viewId}`,
      );
    }
    return parsed.data;
  }

  async invokeAction(actionId: string, payload: unknown): Promise<unknown> {
    if (!this.plugin.supportsActions) {
      throw new HttpError(404, "ACTION_NOT_SUPPORTED", `MCP ${this.id} 未提供扩展动作接口`);
    }
    const state = this.read();
    return this.plugin.handleAction(actionId, payload, {
      config: state.values ?? {},
      enabledToolsets: state.toolsets ?? [],
    });
  }

  tools(): ToolCatalogEntry[] {
    const state = this.read();
    if (!state.enabled) return [];
    const activeSet = new Set(state.toolsets ?? []);
    const hasToolsets = Boolean(this.plugin.manifest.toolsets?.length);
    const list = this.activeTools(state).filter(
      (t) => !hasToolsets || !t.toolset || activeSet.has(t.toolset),
    );
    const staticToolNames = new Set(this.plugin.manifest.tools.map((t) => t.name));
    return list.map((spec) => {
      const isExternal = this.plugin.manifest.category === "external";
      const prefix = `${this.id}_`;
      const remoteName = spec.name.startsWith(prefix) ? spec.name.slice(prefix.length) : spec.name;
      const isStatic = staticToolNames.has(spec.name);
      const contract = {
        name: spec.name,
        description: spec.description,
        capability: `${this.id}.${spec.name}`,
        requiredRole: spec.requiredRole,
        risk: spec.risk,
        sideEffects: spec.risk !== "read",
        idempotent: spec.risk === "read",
        scope: "conversation" as const,
        timeoutMs: spec.timeoutMs ?? 25_000,
        category: this.plugin.manifest.category,
        archiveResult: spec.risk === "read" && this.plugin.manifest.category === "research",
        ...(isExternal ? { serverId: this.id, remoteName } : {}),
      };
      const schema = spec.inputSchema as unknown as Record<string, unknown>;
      return {
        assigned: true as const,
        contract,
        inputSchema: schema,
        bind: () => ({
          contract,
          inputSchema: schema,
          parseInput: (input: unknown) =>
            isStatic ? validateToolArgs(spec.inputSchema, input) : input,
          handler: async (input: unknown, context: { signal: AbortSignal }) => {
            const current = this.read();
            if (!current.enabled) {
              throw new ToolPolicyError(`${this.plugin.manifest.navLabel ?? this.id} 未启用`);
            }
            const res = await this.plugin.invoke(spec.name, input, {
              signal: context.signal,
              config: current.values ?? {},
              enabledToolsets: current.toolsets ?? [],
            });
            if (
              res.data &&
              typeof res.data === "object" &&
              !Array.isArray(res.data) &&
              (res.data as Record<string, unknown>).isError === true
            ) {
              const rec = res.data as Record<string, unknown>;
              const errText =
                typeof rec.error === "string" && rec.error.trim()
                  ? rec.error.trim()
                  : typeof res.text === "string" && res.text.trim()
                    ? res.text.trim()
                    : `${spec.name} 返回错误`;
              throw new ExtensionToolExecutionError(errText);
            }
            const compactText =
              spec.risk === "read" && typeof res.text === "string"
                ? compactIfJson(res.text)
                : res.text;
            if (res.data !== undefined && compactText) {
              // Avoid duplicating large document payloads (`text` + `data.content`) that bloat
              // inline context and break top-level document shape detection on offload.
              const dataObj =
                res.data && typeof res.data === "object" && !Array.isArray(res.data)
                  ? (res.data as Record<string, unknown>)
                  : null;
              const dataContent =
                dataObj && typeof dataObj.content === "string" ? dataObj.content : null;
              if (
                dataObj &&
                dataContent !== null &&
                dataContent.length >= 120 &&
                compactText.includes(dataContent.slice(0, 120))
              ) {
                return res.sources && res.sources.length > 1 && !("sources" in dataObj)
                  ? { ...dataObj, sources: res.sources }
                  : dataObj;
              }
              return {
                text: compactText,
                ...(res.sources ? { sources: res.sources } : {}),
                data: res.data,
              };
            }
            if (res.data !== undefined) return res.data;
            return compactText ?? "";
          },
        }),
      };
    });
  }

  getPlugin(): LoadedExtensionPlugin {
    return this.plugin;
  }
}
