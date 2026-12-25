import type { BuiltinMcpPatch, BuiltinMcpView } from "@agent-platform/api-contracts";
import type { PlatformStore } from "@agent-platform/store";
import { ToolPolicyError, type ToolCatalogEntry } from "@agent-platform/tools";
import { z } from "zod";
import type { BuiltinMcpPlugin } from "./builtin-mcp.js";
import type { CredentialVault } from "./credentials.js";
import { HttpError } from "./errors.js";

type CachedTool = {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
};

type State = {
  revision: number;
  enabled: boolean;
  endpoint: string;
  encryptedApiKey?: string;
  timeoutSeconds: number;
  status: BuiltinMcpView["status"];
  statusSummary: string | null;
  checkedAt: string | null;
  tools: CachedTool[];
};

const setting = "builtin-moshiro:configuration";

const toolPrefix = "moshiro_";

const readToolPattern =
  /^(system_status|ip_lookup$|dns_lookup$|traffic_|audit_|update_status$|update_check$|notify_status$|agents_overview$|agents_list$|agents_tasks_list$|agents_results_list$|agents_probe_compare$|agents_diag_run$|agents_trace$|agents_ping$|agents_diag_tasks_list$|agents_diag_results_list$)/;

const inputSchemaObject = z.record(z.string(), z.unknown());

type RpcResponse = {
  result?: {
    tools?: Array<{
      name?: unknown;
      description?: unknown;
      inputSchema?: unknown;
    }>;
    content?: Array<{ type?: unknown; text?: unknown }>;
    isError?: unknown;
  };
  error?: { code?: unknown; message?: unknown };
};

function normalizeEndpoint(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    throw new HttpError(400, "INVALID_ENDPOINT", "Moshiro MCP 地址必须是合法的 http(s) URL");
  }
  if ((url.protocol !== "http:" && url.protocol !== "https:") || url.username || url.password) {
    throw new HttpError(
      400,
      "INVALID_ENDPOINT",
      "Moshiro MCP 地址仅支持不含凭据的 http:// 或 https:// URL",
    );
  }
  return url.toString();
}

export class MoshiroMcpConfiguration implements BuiltinMcpPlugin {
  readonly id = "moshiro";

  constructor(
    private readonly store: PlatformStore,
    private readonly vault: CredentialVault,
  ) {}

  private read(): State {
    return (
      this.store.settings.get<State>(setting) ?? {
        revision: 1,
        enabled: false,
        endpoint: "",
        timeoutSeconds: 20,
        status: "unchecked",
        statusSummary: null,
        checkedAt: null,
        tools: [],
      }
    );
  }

  private apiKey(state: State): string | undefined {
    return state.encryptedApiKey ? this.vault.decrypt(state.encryptedApiKey) : undefined;
  }

  revealSecret(key: string): string | null {
    if (key === "apiKey") return this.apiKey(this.read()) ?? null;
    return null;
  }

  private async rpc(
    endpoint: string,
    apiKey: string,
    timeoutMs: number,
    method: string,
    params?: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<RpcResponse> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const combined = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
    try {
      const response = await fetch(endpoint, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method,
          ...(params ? { params } : {}),
        }),
        signal: combined,
      });
      if (response.status === 401 || response.status === 403) {
        throw new HttpError(response.status, "MOSHIRO_AUTH_FAILED", "Moshiro API Key 认证失败");
      }
      if (!response.ok) {
        throw new HttpError(
          502,
          "MOSHIRO_HTTP_ERROR",
          `Moshiro MCP 返回异常状态 HTTP ${response.status}`,
        );
      }
      const data = (await response.json()) as RpcResponse;
      if (data.error) {
        const message =
          typeof data.error.message === "string" ? data.error.message : "Moshiro MCP 调用失败";
        throw new HttpError(502, "MOSHIRO_RPC_ERROR", message);
      }
      return data;
    } finally {
      clearTimeout(timer);
    }
  }

  builtinView(): BuiltinMcpView {
    const state = this.read();
    const hasKey = Boolean(state.encryptedApiKey);
    const hasEndpoint = Boolean(state.endpoint);
    const defaultSummary = !hasEndpoint
      ? "未配置远程地址"
      : !hasKey
        ? "未配置 API Key"
        : state.tools.length
          ? `已同步 ${state.tools.length} 个工具`
          : "已配置地址与密钥，请点击检查拉取工具";
    return {
      id: this.id,
      title: "Moshiro 探针与运维 MCP",
      navLabel: "Moshiro",
      icon: "wrench",
      description:
        "连接远程 Moshiro Streamable HTTP MCP 端点（如 /api/v1/mcp），供 owner/admin 查询 VPS 状态、节点探针、互测对比、Ping/Trace 诊断、流量审计与版本更新。API Key 仅加密保存于服务端。",
      revision: state.revision,
      enabled: state.enabled,
      supportsCheck: true,
      status: state.status,
      statusSummary: state.statusSummary ?? defaultSummary,
      checkedAt: state.checkedAt,
      fields: [
        {
          kind: "text",
          key: "endpoint",
          label: "远程 MCP 地址",
          description:
            "填完整 Streamable HTTP 端点 URL；同机可填 http://127.0.0.1:8081/api/v1/mcp，跨机填公网管理端地址。",
          placeholder: "https://moshirodash.example.com/api/v1/mcp",
          value: state.endpoint,
        },
        {
          kind: "secret",
          key: "apiKey",
          label: "Moshiro API Key",
          description: "在 Moshiro 管理后台创建的 API Key，按需授予 scope，仅加密保存于服务端。",
          placeholder: hasKey ? "已加密保存，输入新值可替换" : "输入 Moshiro API Key",
          hasValue: hasKey,
          clearLabel: "清除已保存的 Moshiro API Key",
        },
        {
          kind: "number",
          key: "timeoutSeconds",
          label: "单次请求超时（秒）",
          description: "范围 5–60 秒（Ping/Trace 等即时诊断建议保留 20 秒以上）。",
          value: state.timeoutSeconds,
          min: 5,
          max: 60,
        },
      ],
      toolsets: [],
      tools: state.tools.map((tool) => ({
        name: `${toolPrefix}${tool.name}`,
        description: tool.description,
      })),
    };
  }

  patchBuiltin(input: BuiltinMcpPatch): BuiltinMcpView {
    const state = this.read();
    if (state.revision !== input.revision) {
      throw new HttpError(409, "REVISION_CONFLICT", "Moshiro 配置已变化，请重新加载");
    }
    state.enabled = input.enabled;
    if (input.values) {
      if (typeof input.values.endpoint === "string") {
        const next = normalizeEndpoint(input.values.endpoint);
        if (next !== state.endpoint) {
          state.endpoint = next;
          state.status = "unchecked";
          state.statusSummary = null;
          state.checkedAt = null;
          state.tools = [];
        }
      }
      if (
        typeof input.values.timeoutSeconds === "number" &&
        Number.isFinite(input.values.timeoutSeconds)
      ) {
        state.timeoutSeconds = Math.min(60, Math.max(5, Math.round(input.values.timeoutSeconds)));
      }
    }
    const keyChange = input.secrets && "apiKey" in input.secrets ? input.secrets.apiKey : undefined;
    if (keyChange === null) {
      delete state.encryptedApiKey;
      state.status = "unchecked";
      state.statusSummary = null;
      state.checkedAt = null;
      state.tools = [];
    } else if (keyChange !== undefined) {
      const trimmed = keyChange.trim();
      if (trimmed) {
        state.encryptedApiKey = this.vault.encrypt(trimmed);
        state.status = "unchecked";
        state.statusSummary = null;
        state.checkedAt = null;
        state.tools = [];
      }
    }
    state.revision++;
    this.store.settings.set(setting, state);
    this.store.settings.audit("moshiro.mcp.updated", {
      enabled: state.enabled,
      hasEndpoint: Boolean(state.endpoint),
      hasApiKey: Boolean(state.encryptedApiKey),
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
      endpoint: existing.endpoint,
      ...(existing.encryptedApiKey ? { encryptedApiKey: existing.encryptedApiKey } : {}),
      timeoutSeconds: 20,
      status: existing.status,
      statusSummary: existing.statusSummary,
      checkedAt: existing.checkedAt,
      tools: existing.tools,
    };
    this.store.settings.set(setting, next);
    this.store.settings.audit("moshiro.mcp.defaults_reset", { enabled: next.enabled });
    return this.builtinView();
  }

  async checkBuiltin(): Promise<BuiltinMcpView> {
    const state = this.read();
    const key = this.apiKey(state);
    if (!state.endpoint) {
      state.status = "unavailable";
      state.statusSummary = "请先填写远程 MCP 地址并保存";
      state.checkedAt = new Date().toISOString();
      this.store.settings.set(setting, state);
      return this.builtinView();
    }
    if (!key) {
      state.status = "auth";
      state.statusSummary = "请先填写 Moshiro API Key 并保存";
      state.checkedAt = new Date().toISOString();
      this.store.settings.set(setting, state);
      return this.builtinView();
    }
    const timeoutMs = Math.min(60, Math.max(5, state.timeoutSeconds)) * 1000;
    try {
      await this.rpc(state.endpoint, key, timeoutMs, "initialize", {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name: "agent-platform", version: "1.0.0" },
      });
      const listRes = await this.rpc(state.endpoint, key, timeoutMs, "tools/list");
      const rawTools = Array.isArray(listRes.result?.tools) ? listRes.result.tools : [];
      state.tools = rawTools
        .filter(
          (
            item,
          ): item is {
            name: string;
            description?: string;
            inputSchema?: Record<string, unknown>;
          } => typeof item?.name === "string" && item.name.length > 0,
        )
        .map((item) => ({
          name: item.name,
          description: typeof item.description === "string" ? item.description : item.name,
          inputSchema:
            item.inputSchema && typeof item.inputSchema === "object"
              ? (item.inputSchema as Record<string, unknown>)
              : { type: "object", properties: {} },
        }));
      state.status = "ok";
      state.statusSummary = `连接正常，已同步 ${state.tools.length} 个工具`;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      state.status =
        error instanceof HttpError && error.code === "MOSHIRO_AUTH_FAILED" ? "auth" : "unavailable";
      state.statusSummary = message;
    }
    state.checkedAt = new Date().toISOString();
    this.store.settings.set(setting, state);
    return this.builtinView();
  }

  tools(): ToolCatalogEntry[] {
    const current = this.read();
    if (!current.enabled || !current.endpoint || !current.encryptedApiKey) return [];
    const timeoutMs = Math.min(60, Math.max(5, current.timeoutSeconds)) * 1000;
    return current.tools.map((tool) => {
      const fullName = `${toolPrefix}${tool.name}`;
      const isRead = readToolPattern.test(tool.name);
      const contract = {
        name: fullName,
        description: tool.description,
        capability: `moshiro.${tool.name}`,
        risk: isRead ? ("read" as const) : ("write" as const),
        requiredRole: isRead ? ("admin" as const) : ("owner" as const),
        sideEffects: !isRead,
        idempotent: isRead,
        scope: "conversation" as const,
        timeoutMs: timeoutMs + 5_000,
        category: "platform" as const,
        archiveResult: false,
      };
      return {
        contract,
        inputSchema: tool.inputSchema,
        assigned: true,
        bind: () => ({
          contract,
          inputSchema: tool.inputSchema,
          parseInput: (input: unknown) => inputSchemaObject.parse(input ?? {}),
          handler: async (input: Record<string, unknown>, context: { signal: AbortSignal }) => {
            const state = this.read();
            const key = this.apiKey(state);
            if (!state.enabled || !state.endpoint || !key) {
              throw new ToolPolicyError("Moshiro MCP 未启用或未配置地址/密钥");
            }
            let res: RpcResponse;
            try {
              res = await this.rpc(
                state.endpoint,
                key,
                state.timeoutSeconds * 1000,
                "tools/call",
                { name: tool.name, arguments: input },
                context.signal,
              );
            } catch (error) {
              if (context.signal.aborted) throw error;
              if (
                error instanceof HttpError &&
                (error.code === "MOSHIRO_RPC_ERROR" ||
                  error.code === "MOSHIRO_HTTP_ERROR" ||
                  error.code === "MOSHIRO_AUTH_FAILED")
              ) {
                return { isError: true, error: error.message };
              }
              throw error;
            }
            const texts = (res.result?.content ?? [])
              .map((entry) => (typeof entry?.text === "string" ? entry.text : ""))
              .filter(Boolean);
            const output = texts.join("\n") || JSON.stringify(res.result ?? {});
            if (res.result?.isError) {
              return { isError: true, error: output };
            }
            return output;
          },
        }),
      };
    });
  }
}
