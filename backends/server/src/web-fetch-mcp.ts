import { basename, dirname } from "node:path";
import type { BuiltinMcpPatch, BuiltinMcpView } from "@agent-platform/api-contracts";
import type { PlatformStore } from "@agent-platform/store";
import {
  callImageInspectMcp,
  callWebFetchMcp,
  detectHeadlessBrowser,
  imageInspectDescription,
  imageInspectInput,
  imageInspectName,
  imageInspectSchema,
  ToolPolicyError,
  WebFetchClient,
  webFetchDescription,
  webFetchInput,
  webFetchName,
  webFetchSchema,
  type ToolCatalogEntry,
} from "@agent-platform/tools";
import type { BuiltinMcpPlugin } from "./builtin-mcp.js";
import { HttpError } from "./errors.js";

type State = {
  revision: number;
  enabled: boolean;
  browserPath: string;
  enableBrowserFallback: boolean;
  timeoutSeconds: number;
  status: BuiltinMcpView["status"];
  detectedBrowser: string | null;
  checkedAt: string | null;
};

const setting = "builtin-web-fetch:configuration";

export class WebFetchMcpConfiguration implements BuiltinMcpPlugin {
  readonly id = "web-fetch";

  constructor(
    private readonly store: PlatformStore,
    private readonly client = new WebFetchClient(),
  ) {}

  private read(): State {
    return (
      this.store.settings.get<State>(setting) ?? {
        revision: 1,
        enabled: false,
        browserPath: "",
        enableBrowserFallback: true,
        timeoutSeconds: 20,
        status: "unchecked",
        detectedBrowser: null,
        checkedAt: null,
      }
    );
  }

  builtinView(): BuiltinMcpView {
    const state = this.read();
    const detected = state.detectedBrowser ?? detectHeadlessBrowser(state.browserPath);
    const browserLabel = detected
      ? detected.toLowerCase().includes(".cloakbrowser")
        ? `CloakBrowser (${basename(dirname(detected))})`
        : basename(detected)
      : null;
    const summary = browserLabel
      ? `无头浏览器可用：${browserLabel}`
      : "未检测到本机 CloakBrowser / Chrome / Edge，仅支持 HTTP 静态抓取";
    return {
      id: this.id,
      title: "网页抓取与无头浏览器（内置只读）",
      navLabel: "网页抓取",
      icon: "globe",
      description:
        "支持公开网页抓取与官网/文档读取：默认 HTTP 极速抓取，遇到 SPA 页面自动回退 CloakBrowser（优先）或本机 Chrome/Edge 无头渲染，内置 SSRF 内网防护。",
      revision: state.revision,
      enabled: state.enabled,
      supportsCheck: true,
      status: state.status === "unchecked" ? (detected ? "ok" : "unchecked") : state.status,
      statusSummary: summary,
      checkedAt: state.checkedAt,
      fields: [
        {
          kind: "boolean",
          key: "enableBrowserFallback",
          label: "SPA 页面自动回退无头浏览器渲染",
          value: state.enableBrowserFallback,
        },
        {
          kind: "text",
          key: "browserPath",
          label: "自定义 CloakBrowser / Chrome 路径（可选）",
          description: "留空自动优先探测 ~/.cloakbrowser，其次回退系统 Chrome / Edge。",
          placeholder: "留空自动探测",
          value: state.browserPath,
        },
        {
          kind: "number",
          key: "timeoutSeconds",
          label: "单次抓取超时（秒）",
          description: "范围 5–60 秒，包含无头浏览器渲染等待时间。",
          value: state.timeoutSeconds,
          min: 5,
          max: 60,
        },
      ],
      toolsets: [],
      tools: [
        { name: webFetchName, description: webFetchDescription },
        { name: imageInspectName, description: imageInspectDescription },
      ],
    };
  }

  patchBuiltin(input: BuiltinMcpPatch): BuiltinMcpView {
    const state = this.read();
    if (state.revision !== input.revision)
      throw new HttpError(409, "REVISION_CONFLICT", "网页抓取配置已变化，请重新加载");
    state.enabled = input.enabled;
    if (input.values) {
      if (typeof input.values.browserPath === "string") {
        state.browserPath = input.values.browserPath.trim();
        state.detectedBrowser = null;
        state.status = "unchecked";
      }
      if (typeof input.values.enableBrowserFallback === "boolean") {
        state.enableBrowserFallback = input.values.enableBrowserFallback;
      }
      if (
        typeof input.values.timeoutSeconds === "number" &&
        Number.isFinite(input.values.timeoutSeconds)
      ) {
        state.timeoutSeconds = Math.min(60, Math.max(5, Math.round(input.values.timeoutSeconds)));
      }
    }
    state.revision++;
    this.store.settings.set(setting, state);
    this.store.settings.audit("webfetch.mcp.updated", {
      enabled: state.enabled,
      enableBrowserFallback: state.enableBrowserFallback,
      timeoutSeconds: state.timeoutSeconds,
    });
    return this.builtinView();
  }

  resetDefaults(): BuiltinMcpView {
    const existing = this.store.settings.get<State>(setting);
    if (!existing) return this.builtinView();
    const next: State = {
      revision: existing.revision + 1,
      enabled: existing.enabled,
      browserPath: "",
      enableBrowserFallback: true,
      timeoutSeconds: 20,
      status: "unchecked",
      detectedBrowser: null,
      checkedAt: null,
    };
    this.store.settings.set(setting, next);
    this.store.settings.audit("webfetch.mcp.defaults_reset", { enabled: next.enabled });
    return this.builtinView();
  }

  async checkBuiltin(): Promise<BuiltinMcpView> {
    const state = this.read();
    const detected = detectHeadlessBrowser(state.browserPath);
    state.detectedBrowser = detected;
    state.status = detected || !state.enableBrowserFallback ? "ok" : "unavailable";
    state.checkedAt = new Date().toISOString();
    this.store.settings.set(setting, state);
    return this.builtinView();
  }

  tools(): ToolCatalogEntry[] {
    const current = this.read();
    if (!current.enabled) return [];
    const timeoutMs = Math.min(60, Math.max(5, current.timeoutSeconds)) * 1000;
    const fetchContract = {
      name: webFetchName,
      description: webFetchDescription,
      capability: "web.fetch",
      risk: "read" as const,
      requiredRole: "member" as const,
      sideEffects: false,
      idempotent: true,
      scope: "conversation" as const,
      timeoutMs: timeoutMs + 5_000,
      category: "research" as const,
      archiveResult: true,
    };
    const imageContract = {
      name: imageInspectName,
      description: imageInspectDescription,
      capability: "web.image_inspect",
      risk: "read" as const,
      requiredRole: "member" as const,
      sideEffects: false,
      idempotent: true,
      scope: "conversation" as const,
      timeoutMs: timeoutMs + 5_000,
      category: "research" as const,
      archiveResult: true,
    };
    return [
      {
        contract: fetchContract,
        inputSchema: webFetchSchema,
        assigned: true,
        bind: () => ({
          contract: fetchContract,
          inputSchema: webFetchSchema,
          parseInput: (input) => webFetchInput.parse(input),
          handler: async (input, context) => {
            const state = this.read();
            if (!state.enabled) throw new ToolPolicyError("网页抓取工具已禁用");
            return callWebFetchMcp(
              this.client,
              {
                ...(state.browserPath ? { browserPath: state.browserPath } : {}),
                enableBrowserFallback: state.enableBrowserFallback,
                timeoutMs: state.timeoutSeconds * 1000,
              },
              input,
              context.signal,
            );
          },
        }),
      },
      {
        contract: imageContract,
        inputSchema: imageInspectSchema,
        assigned: true,
        bind: () => ({
          contract: imageContract,
          inputSchema: imageInspectSchema,
          parseInput: (input) => imageInspectInput.parse(input),
          handler: async (input, context) => {
            const state = this.read();
            if (!state.enabled) throw new ToolPolicyError("网页抓取工具已禁用");
            return callImageInspectMcp(
              this.client,
              { timeoutMs: state.timeoutSeconds * 1000 },
              input,
              context.signal,
            );
          },
        }),
      },
    ];
  }
}
