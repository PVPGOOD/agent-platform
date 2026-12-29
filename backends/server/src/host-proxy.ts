import type {
  NetworkProxySettingsPatch,
  NetworkProxySettingsView,
} from "@agent-platform/api-contracts";
import type { PlatformStore } from "@agent-platform/store";
import { Agent, EnvHttpProxyAgent, setGlobalDispatcher } from "undici";
import { HttpError } from "./errors.js";

const SETTING_KEY = "system.networkProxy";
const LOOPBACK_BYPASS = ["127.0.0.1", "localhost", "[::1]"] as const;

interface StoredNetworkProxy {
  revision: number;
  proxyUrl: string;
  noProxy: string;
}

const BOOT_ENV_PROXY = (
  process.env.HTTPS_PROXY ||
  process.env.HTTP_PROXY ||
  process.env.https_proxy ||
  process.env.http_proxy ||
  ""
).trim();
const BOOT_ENV_NO_PROXY = (process.env.NO_PROXY || process.env.no_proxy || "").trim();

let dispatcherCustomized = false;
let activeDispatcher: EnvHttpProxyAgent | Agent | null = null;

function normalizeProxyUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new HttpError(
      400,
      "INVALID_PROXY_URL",
      "代理地址格式无效，请输入完整的 http:// 或 https:// 地址，例如 http://127.0.0.1:7897",
    );
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new HttpError(
      400,
      "INVALID_PROXY_URL",
      "仅支持 http:// 或 https:// 代理协议（例如 http://127.0.0.1:7897）",
    );
  }
  if (!parsed.hostname) {
    throw new HttpError(400, "INVALID_PROXY_URL", "代理地址缺少主机名");
  }
  return trimmed;
}

function maskProxyCredentials(raw: string): string {
  if (!raw) return "";
  try {
    const parsed = new URL(raw);
    if (parsed.username || parsed.password) {
      parsed.username = parsed.username ? "***" : "";
      parsed.password = parsed.password ? "***" : "";
      return parsed.href.replace(/\/$/, "");
    }
    return raw;
  } catch {
    return raw;
  }
}

function mergeNoProxy(raw: string): string {
  const parts = raw
    .split(/[,\s]+/)
    .map((item) => item.trim())
    .filter(Boolean);
  return [...new Set([...parts, ...LOOPBACK_BYPASS])].join(",");
}

function applyRuntimeProxy(proxyUrl: string, noProxy: string): void {
  const effectiveNoProxy = mergeNoProxy(noProxy);
  if (proxyUrl) {
    process.env.HTTP_PROXY = proxyUrl;
    process.env.HTTPS_PROXY = proxyUrl;
    process.env.http_proxy = proxyUrl;
    process.env.https_proxy = proxyUrl;
    process.env.NO_PROXY = effectiveNoProxy;
    process.env.no_proxy = effectiveNoProxy;
    process.env.NODE_USE_ENV_PROXY = "1";
    const prev = activeDispatcher;
    const next = new EnvHttpProxyAgent({
      httpProxy: proxyUrl,
      httpsProxy: proxyUrl,
      noProxy: effectiveNoProxy,
    });
    activeDispatcher = next;
    setGlobalDispatcher(next);
    if (prev) void prev.close().catch(() => {});
    dispatcherCustomized = true;
    return;
  }
  delete process.env.HTTP_PROXY;
  delete process.env.HTTPS_PROXY;
  delete process.env.http_proxy;
  delete process.env.https_proxy;
  if (BOOT_ENV_NO_PROXY) {
    process.env.NO_PROXY = effectiveNoProxy;
    process.env.no_proxy = effectiveNoProxy;
  } else {
    delete process.env.NO_PROXY;
    delete process.env.no_proxy;
  }
  if (dispatcherCustomized) {
    const prev = activeDispatcher;
    const next = new Agent();
    activeDispatcher = next;
    setGlobalDispatcher(next);
    if (prev) void prev.close().catch(() => {});
    dispatcherCustomized = false;
  }
}

/**
 * Unified host-level outbound proxy manager.
 * Persists proxy settings in SQLite and hot-swaps Node's global fetch dispatcher
 * (`undici.EnvHttpProxyAgent`) plus `HTTP_PROXY`/`HTTPS_PROXY`/`NO_PROXY` env vars
 * for model adapters, extension plugins, headless browser, update downloads, and sandbox.
 */
export class HostProxyService {
  constructor(private readonly store: PlatformStore) {}

  private read(): StoredNetworkProxy {
    const saved = this.store.settings.get<StoredNetworkProxy>(SETTING_KEY);
    return {
      revision: saved?.revision && saved.revision > 0 ? saved.revision : 1,
      proxyUrl: typeof saved?.proxyUrl === "string" ? saved.proxyUrl.trim() : "",
      noProxy: typeof saved?.noProxy === "string" ? saved.noProxy.trim() : "",
    };
  }

  effectiveProxyUrl(): string | undefined {
    const state = this.read();
    const effective = state.proxyUrl || BOOT_ENV_PROXY;
    return effective || undefined;
  }

  view(): NetworkProxySettingsView {
    const state = this.read();
    const effectiveSource: NetworkProxySettingsView["effectiveSource"] = state.proxyUrl
      ? "settings"
      : BOOT_ENV_PROXY
        ? "env"
        : "none";
    const effectiveRaw = state.proxyUrl || BOOT_ENV_PROXY;
    return {
      revision: state.revision,
      proxyUrl: maskProxyCredentials(state.proxyUrl),
      noProxy: state.noProxy,
      effectiveProxyUrl: effectiveRaw ? maskProxyCredentials(effectiveRaw) : null,
      effectiveSource,
      envProxyUrl: BOOT_ENV_PROXY ? maskProxyCredentials(BOOT_ENV_PROXY) : null,
    };
  }

  apply(): void {
    const state = this.read();
    // Only replace Node's built-in dispatcher when an explicit setting is stored or was
    // previously customized, so processes booted with NODE_USE_ENV_PROXY=1 keep native behavior.
    if (!state.proxyUrl && !dispatcherCustomized) return;
    const effectiveProxy = state.proxyUrl || BOOT_ENV_PROXY;
    const effectiveNoProxy = state.noProxy || BOOT_ENV_NO_PROXY;
    applyRuntimeProxy(effectiveProxy, effectiveNoProxy);
  }

  async close(): Promise<void> {
    if (!activeDispatcher) return;
    const current = activeDispatcher;
    activeDispatcher = null;
    dispatcherCustomized = false;
    await current.close().catch(() => {});
  }

  update(input: NetworkProxySettingsPatch): NetworkProxySettingsView {
    const current = this.read();
    if (input.revision !== current.revision) {
      throw new HttpError(409, "REVISION_CONFLICT", "网络代理配置已变更，请刷新后重试");
    }
    // Preserve existing secret credentials if user submitted back the masked URL unchanged.
    const normalizedProxy =
      current.proxyUrl && input.proxyUrl.trim() === maskProxyCredentials(current.proxyUrl)
        ? current.proxyUrl
        : normalizeProxyUrl(input.proxyUrl);
    const normalizedNoProxy = (input.noProxy ?? "").trim();
    const next: StoredNetworkProxy = {
      revision: current.revision + 1,
      proxyUrl: normalizedProxy,
      noProxy: normalizedNoProxy,
    };
    this.store.settings.set(SETTING_KEY, next);
    this.apply();
    this.store.settings.audit("system.network_proxy.updated", {
      revision: next.revision,
      enabled: Boolean(next.proxyUrl),
      proxyUrl: maskProxyCredentials(next.proxyUrl) || null,
      noProxy: next.noProxy || null,
    });
    return this.view();
  }
}
